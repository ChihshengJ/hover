/**
 * SPIKE (docs/plan_mime_handler.md, step 5b): a visually hidden region in
 * hover's own frame that tells Gemini in Chrome what the reader is doing:
 * the page and section in view, the section headings, the last citation
 * popup opened, and the reader's annotations. No text of the paper beyond
 * what the reader highlighted, and no metadata. Delete with the spike.
 *
 * Off unless switched on from the service worker console:
 *   chrome.storage.local.set({ probeStatus: "hidden" })   // the real thing
 *   chrome.storage.local.set({ probeStatus: "visible" })  // to see it
 *   chrome.storage.local.remove("probeStatus")
 * and then reload the tab. Each rewrite logs under "[Hover probe]".
 */
import { DocEvent, ANNOTATION_EVENTS } from "../model/doc_events.js";
import { onReferenceShown } from "./controls/citation_popup.js";

import type { PDFDocumentModel } from "../model/doc.js";
import type { SplitWindowManager } from "../viewer/window_manager.js";
import type { OutlineItem } from "../analysis/outline_builder.js";
import type { Annotation } from "../model/annotation_data.js";

const VISUALLY_HIDDEN =
  "position:absolute;width:1px;height:1px;padding:0;margin:-1px;" +
  "overflow:hidden;clip:rect(0,0,0,0);clip-path:inset(50%);" +
  "white-space:nowrap;border:0;";
const VISIBLE =
  "position:fixed;left:12px;bottom:12px;z-index:2147483647;max-width:420px;" +
  "max-height:60vh;overflow:auto;padding:12px 16px;background:#fff;" +
  "color:#111;font:12px/1.45 system-ui,sans-serif;border:1px solid #ccc;" +
  "border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.2);";
const STYLES: Record<string, string> = {
  hidden: VISUALLY_HIDDEN,
  visible: VISIBLE,
};

/** How often to look at the page in view. Cheap: it rewrites only on change. */
const POLL_MS = 1000;
/** Headings deeper than this are left out, so a book's outline stays short. */
const MAX_HEADING_DEPTH = 2;
const MAX_HEADINGS = 80;
const MAX_ANNOTATIONS = 50;
const MAX_HIGHLIGHT_CHARS = 300;
const MAX_REFERENCE_CHARS = 600;

interface LastCitation {
  marker: string;
  page: number | null;
  reference: string;
}

interface FlatHeading {
  item: OutlineItem;
  depth: number;
  /** Titles from the top level down to this one. */
  path: string[];
}

export async function startReaderStatus(
  doc: PDFDocumentModel,
  wm: SplitWindowManager,
): Promise<void> {
  if (__TARGET__ !== "chrome") return;
  if (typeof chrome === "undefined" || !chrome.storage?.local) return;
  const { probeStatus } = await chrome.storage.local.get("probeStatus");
  if (typeof probeStatus !== "string") return;
  const style = STYLES[probeStatus];
  if (!style) {
    console.warn("[Hover probe] unknown probeStatus:", probeStatus);
    return;
  }

  const region = document.createElement("section");
  region.id = "hover-reader-status";
  region.lang = "en";
  region.setAttribute("aria-label", "Reader status");
  region.setAttribute("style", style);
  document.body.appendChild(region);

  let lastCitation: LastCitation | null = null;
  let lastPage = 0;
  let lastText = "";

  const update = () => {
    const page = wm.activePane?.getCurrentPage() ?? 0;
    lastPage = page;
    const next = buildRegion(doc, page, lastCitation);
    // innerText would force a layout; textContent is enough to spot a change.
    const text = next.textContent ?? "";
    if (text === lastText) return;
    lastText = text;
    region.replaceChildren(...next.childNodes);
    console.log(
      `[Hover probe] status region rewritten (${text.length} chars):\n` +
        region.innerText,
    );
  };

  onReferenceShown((citation, reference) => {
    lastCitation = {
      marker: clean(citation?.text ?? "") || "(a reference)",
      page: citation?.pageNumber ?? null,
      // Author lists come first and can run long; the title and venue are
      // at the end, so keep the end.
      reference: truncateStart(clean(reference), MAX_REFERENCE_CHARS),
    };
    update();
  });

  doc.subscribe({
    onDocumentChange(event) {
      if (event === DocEvent.INDEX_READY || ANNOTATION_EVENTS.has(event)) {
        update();
      }
    },
  });

  setInterval(() => {
    if ((wm.activePane?.getCurrentPage() ?? 0) !== lastPage) update();
  }, POLL_MS);

  update();
}

// ============================================
// Building the region
// ============================================

/** A detached container whose children become the region's. */
function buildRegion(
  doc: PDFDocumentModel,
  page: number,
  lastCitation: LastCitation | null,
): HTMLElement {
  const root = document.createElement("div");
  const add = <K extends keyof HTMLElementTagNameMap>(
    parent: HTMLElement,
    tag: K,
    text?: string,
  ): HTMLElementTagNameMap[K] => {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    parent.appendChild(el);
    return el;
  };

  add(root, "h2", "Reader status (hover PDF viewer)");
  add(
    root,
    "p",
    "What the reader is doing in this PDF, kept up to date as they read.",
  );

  // Where the reader is.
  const headings = flattenOutline(doc.outline);
  const indexed = doc.indexingState === "complete";
  const where = [`Page in view: ${page || "unknown"} of ${doc.numPages}.`];
  const current = page ? sectionAt(headings, page) : null;
  if (current) {
    where.push(`Section: ${current.path.join(" > ")}.`);
  } else if (indexed && headings.length > 0 && page) {
    where.push("Before the first section heading.");
  }
  add(root, "p", where.join(" "));

  // Sections.
  add(root, "h3", "Sections");
  const shown = headings.filter((h) => h.depth <= MAX_HEADING_DEPTH);
  if (!indexed) {
    add(root, "p", "Not read yet.");
  } else if (shown.length === 0) {
    add(root, "p", "No section headings found.");
  } else {
    const list = add(root, "ul");
    for (const h of shown.slice(0, MAX_HEADINGS)) {
      const indent = h.depth > 1 ? "- " : "";
      add(list, "li", `${indent}${clean(h.item.title)} (page ${h.item.pageIndex + 1})`);
    }
    if (shown.length > MAX_HEADINGS) {
      add(root, "p", `And ${shown.length - MAX_HEADINGS} more headings.`);
    }
  }

  // The last citation popup.
  add(root, "h3", "Last citation opened");
  if (lastCitation) {
    const on = lastCitation.page ? `, on page ${lastCitation.page}` : "";
    add(root, "p", `${lastCitation.marker}${on}. Reference: ${lastCitation.reference}`);
  } else {
    add(root, "p", "None yet.");
  }

  // Annotations.
  const annotations = sortAnnotations(doc.annotationStore.getAllAnnotations());
  add(root, "h3", `Reader's annotations (${annotations.length})`);
  if (annotations.length === 0) {
    add(root, "p", "None.");
  } else {
    const list = add(root, "ul");
    for (const a of annotations.slice(0, MAX_ANNOTATIONS)) {
      add(list, "li", describeAnnotation(a));
    }
    if (annotations.length > MAX_ANNOTATIONS) {
      add(root, "p", `And ${annotations.length - MAX_ANNOTATIONS} more.`);
    }
  }

  return root;
}

function flattenOutline(
  items: OutlineItem[],
  depth = 1,
  parents: string[] = [],
  out: FlatHeading[] = [],
): FlatHeading[] {
  for (const item of items) {
    const path = [...parents, clean(item.title)];
    out.push({ item, depth, path });
    flattenOutline(item.children, depth + 1, path, out);
  }
  return out;
}

/**
 * The last heading that starts on or before `page` (1-based). By page only:
 * a section that starts lower down the page in view counts as current.
 */
function sectionAt(headings: FlatHeading[], page: number): FlatHeading | null {
  let found: FlatHeading | null = null;
  for (const h of headings) {
    if (h.item.pageIndex + 1 <= page) {
      if (!found || h.item.pageIndex >= found.item.pageIndex) found = h;
    }
  }
  return found;
}

function sortAnnotations(annotations: Annotation[]): Annotation[] {
  const firstPage = (a: Annotation) =>
    Math.min(...a.pageRanges.map((r) => r.pageNumber), Infinity);
  return [...annotations].sort(
    (a, b) =>
      firstPage(a) - firstPage(b) || a.createdAt.localeCompare(b.createdAt),
  );
}

function describeAnnotation(a: Annotation): string {
  const kind =
    a.type === "highlight"
      ? "Highlight"
      : a.type === "underline"
        ? "Underline"
        : "Drawing";
  const pages = [...new Set(a.pageRanges.map((r) => r.pageNumber))];
  const where = pages.length
    ? `page${pages.length > 1 ? "s" : ""} ${pages.join(", ")}`
    : "no page";
  let line = `${kind}, ${a.color}, ${where}`;
  const text = truncate(
    clean(a.pageRanges.map((r) => r.text).join(" ")),
    MAX_HIGHLIGHT_CHARS,
  );
  if (text) line += `: "${text}"`;
  if (a.comment && clean(a.comment)) line += `. Note: "${clean(a.comment)}"`;
  return line + ".";
}

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Like `truncate`, but drops the start and keeps the last `max` characters. */
function truncateStart(text: string, max: number): string {
  return text.length > max ? `…${text.slice(text.length - (max - 1))}` : text;
}
