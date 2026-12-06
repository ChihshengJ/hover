/**
 * Run hover's analysis on one PDF and print what it found as a cite-drill prediction
 * (`cite-drill/prediction@0.2`, see the cite-drill repo's schema/prediction.schema.json).
 *
 *   bun scripts/extract.ts <paper.pdf> [--id <paper id>] [--raw]
 *
 * This is the same path `scripts/build_fixtures.ts` drives: PDFium in bun, the real
 * `DocumentTextIndex` and `analyzeDocument()`. Nothing here changes what hover detects;
 * it only translates the result:
 *
 * - coordinates → cite-drill's: 0-based page, PDF points, origin at the top left of the
 *   page, boxes as [x0, y0, x1, y1];
 * - reference anchors → `references` (regions from `pageRanges`, label from `index`);
 * - citations → `citations`, with `targets` (the anchors their jump locations point at)
 *   and `landing` (where a click jumps to);
 * - the outline tree → `outline`, with levels from the nesting depth;
 * - cross-references ("Figure 2", "Table 1", "Eq. 3", "Section 4") → `crossrefs`, with their
 *   kind and `landing`; a caption's own label (`isDefinition`) is not one.
 *
 * `--raw` prints the unconverted analysis instead, to check a conversion by eye.
 * The pipeline's own logging goes to stderr only with VERBOSE_ANALYSIS=1.
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import { PdfiumDocument } from "../src/pdf/document.js";
import { readPageAnnotations } from "../src/pdf/annotation_reader.js";
import { createPdfPageSource, createRawPageTextSource } from "../src/pdf/page_source.js";
import { collectNamedDestinations } from "../src/analysis/outline_builder.js";
import type { OutlineItem } from "../src/analysis/outline_builder.js";
import { DocumentTextIndex } from "../src/analysis/text_index.js";
import { analyzeDocument } from "../src/analysis/pipeline.js";
import type { ReferenceAnchor } from "../src/analysis/reference_builder.js";
import { loadPdfium } from "../test/support/pdfium.js";

const VERSION = "0.2";

type Box = [number, number, number, number];
type Region = { page: number; box: Box };

const r2 = (v: number) => Math.round(v * 100) / 100;

function args() {
  const argv = process.argv.slice(2);
  const opt = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const pdf = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--id");
  if (!pdf) {
    console.error("usage: bun scripts/extract.ts <paper.pdf> [--id <paper id>] [--raw]");
    process.exit(2);
  }
  return { pdf, id: opt("--id") ?? basename(pdf, ".pdf"), raw: argv.includes("--raw") };
}

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  if (process.env.VERBOSE_ANALYSIS) {
    const { log } = console;
    console.log = (...a: unknown[]) => console.error(...a);
    try {
      return await fn();
    } finally {
      console.log = log;
    }
  }
  const { log, warn, info, debug } = console;
  console.log = console.warn = console.info = console.debug = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, warn, info, debug });
  }
}

/**
 * hover mixes two conventions (checked against cite-drill gold):
 * - reference `pageRanges` rects, anchor `startCoord`s, outline `top`s and citation target
 *   locations are PDF user space, origin bottom-left (`y` is the rect's bottom edge);
 * - citation `rects` are already top-left (`y` is the rect's top edge).
 */
function fromBottomLeft(rect: Rect, pageHeight: number): Box {
  return [r2(rect.x), r2(pageHeight - rect.y - rect.height), r2(rect.x + rect.width), r2(pageHeight - rect.y)];
}
function fromTopLeft(rect: Rect): Box {
  return [r2(rect.x), r2(rect.y), r2(rect.x + rect.width), r2(rect.y + rect.height)];
}

async function main() {
  const { pdf, id, raw } = args();
  const { bindings } = await loadPdfium();
  const document = PdfiumDocument.open(bindings, new Uint8Array(await readFile(pdf)));
  try {
    const numPages = document.pageCount;
    const bookmarks = document.bookmarks();
    const annotationsByPage = new Map<number, any[]>();
    for (let p = 1; p <= numPages; p++) annotationsByPage.set(p, readPageAnnotations(document, p - 1).links);
    const pageSource = createPdfPageSource({ document });
    const heights: number[] = [];
    for (let p = 1; p <= numPages; p++) heights.push(pageSource.getPageSize(p)?.height ?? 0);

    const analysis = await quietly(async () => {
      const textIndex = new DocumentTextIndex(pageSource);
      await textIndex.build();
      return analyzeDocument({
        textIndex,
        nativeAnnotationsByPage: annotationsByPage,
        bookmarks,
        allNamedDests: collectNamedDestinations(bookmarks),
        pageTextSource: createRawPageTextSource(document),
      });
    });

    const anchors: ReferenceAnchor[] = analysis.references?.anchors ?? [];
    const details = [...analysis.citationDetails.values()];
    if (raw) {
      console.log(JSON.stringify({ heights, anchors: anchors.slice(0, 3), citations: details.slice(0, 3),
                                   outline: analysis.outline.slice(0, 3) }, null, 1));
      return;
    }

    // ---- references
    const references = anchors.map((a) => {
      const regions: Region[] = [];
      for (const pr of a.pageRanges) {
        for (const rect of pr.rects) regions.push({ page: pr.pageNumber - 1, box: fromBottomLeft(rect, heights[pr.pageNumber - 1]) });
      }
      const ref: Record<string, unknown> = { id: a.id, text: a.cachedText.replace(/\s+/g, " ").trim(), regions };
      if (a.index != null) ref.label = String(a.index);
      if (a.year) ref.fields = { year: a.year };
      return ref;
    });

    // a target → the anchor it points at. Targets hover built itself carry the anchor's own
    // startCoord; targets taken from a native link carry the link's destination, which sits on
    // or a little above the entry (y up), so the first anchor starting at or below the point
    // wins, not the nearest one: with short entries the destination of entry 6 can be closer
    // to the start of entry 5 above it. Failing a location, a numeric refIndex names the
    // anchor by its label.
    const byIndex = new Map(anchors.filter((a) => a.index != null).map((a) => [String(a.index), a.id]));
    const anchorFor = (t: { refIndex: RefIndex | null; location: PageLocation | null }): string | null => {
      const loc = t.location;
      if (loc) {
        let best: [number, string] | null = null;
        for (const a of anchors) {
          if (a.pageNumber !== loc.pageIndex + 1) continue;
          const below = loc.y - a.startCoord.y; // how far the anchor starts below the point
          const dx = Math.abs(a.startCoord.x - loc.x);
          if (below < -1 || below > 20 || dx > 60) continue;
          const d = below + dx / 10;
          if (!best || d < best[0]) best = [d, a.id];
        }
        if (best) return best[1];
      }
      return t.refIndex != null ? (byIndex.get(String(t.refIndex)) ?? null) : null;
    };
    // hover reads a destination without a left edge (/FitH, /XYZ null y) as x = 0.
    const toLanding = (loc: PageLocation) => ({
      page: loc.pageIndex,
      x: loc.x === 0 ? null : r2(loc.x),
      y: r2(heights[loc.pageIndex] - loc.y),
    });

    // ---- citations
    const citations = details.map((c, i) => {
      const targets = [...new Set(c.allTargets.map(anchorFor).filter((t): t is string => !!t))];
      const out: Record<string, unknown> = {
        id: `c${i + 1}`,
        text: c.text,
        style: c.type,
        regions: c.rects.map((rect) => ({ page: c.pageNumber - 1, box: fromTopLeft(rect) })),
        targets,
      };
      if (c.targetLocation) out.landing = toLanding(c.targetLocation);
      return out;
    });

    // ---- outline
    const outline: Record<string, unknown>[] = [];
    const walk = (items: OutlineItem[], level: number) => {
      for (const it of items) {
        outline.push({ title: it.title, level, page: it.pageIndex, y: r2(heights[it.pageIndex] - it.top) });
        walk(it.children ?? [], level + 1);
      }
    };
    walk(analysis.outline, 1);

    // ---- cross-references
    const KIND: Record<string, string> = { figure: "fig", table: "table", equation: "disp-formula",
                                           section: "sec", appendix: "app" };
    const crossrefs: Record<string, unknown>[] = [];
    for (const [, refs] of [...analysis.crossRefsByPage].sort((a, b) => a[0] - b[0])) {
      for (const x of refs) {
        if (x.isDefinition) continue;
        const out: Record<string, unknown> = {
          id: `x${crossrefs.length + 1}`,
          text: x.text,
          kind: KIND[x.type] ?? "other",
          regions: x.rects.map((rect) => ({ page: x.pageNumber - 1, box: fromTopLeft(rect) })),
        };
        if (x.targetLocation) out.landing = toLanding(x.targetLocation);
        crossrefs.push(out);
      }
    }

    console.log(JSON.stringify({
      schema: "cite-drill/prediction@0.2",
      id,
      adapter: { name: "hover", version: VERSION, config: { source: analysis.source, format: analysis.references?.format ?? null } },
      references,
      citations,
      outline,
      crossrefs,
    }));
  } finally {
    document.close();
  }
}

await main();
