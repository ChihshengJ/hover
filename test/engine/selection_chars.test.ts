/**
 * The characters and loose boxes text selection reads off each page
 * (`PdfiumPageReader.readSelectionChars`).
 */

import { describe, expect, test } from "bun:test";

import { PdfiumDocument } from "../../src/pdf/document.js";
import { fixturePdfs, loadPdfium } from "../support/pdfium.js";

const UNOPENABLE = new Set([
  "encrypted-user-password",
  "truncated",
  "not-a-pdf",
]);

const fixtures = fixturePdfs().filter(
  (f) => f.group !== "marketing" && !UNOPENABLE.has(f.slug),
);

describe("readSelectionChars", () => {
  for (const fixture of fixtures) {
    test(fixture.slug, async () => {
      const { bindings } = await loadPdfium();
      const document = PdfiumDocument.open(bindings, fixture.bytes);
      try {
        const pageCount = Math.min(document.pageCount, 3);
        for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
          const layout = document.extractSelectionChars(pageIndex);
          const { fullText } = document.extractPageText(pageIndex);

          // Index-aligned with PDFium: one entry per char, and the same text,
          // but for the line-break hyphen GetText writes as U+FFFE.
          expect(layout.boxes.length).toBe(layout.chars.length * 4);
          if (layout.chars.every((c) => c.length === 1)) {
            expect(layout.chars.join("")).toBe(
              fullText.replaceAll("\uFFFE", "\u00AD"),
            );
          }

          let boxed = 0;
          for (let i = 0; i < layout.chars.length; i++) {
            const [l, t, r, b] = layout.boxes.subarray(i * 4, i * 4 + 4);
            if (Number.isNaN(l)) {
              expect([t, r, b].every(Number.isNaN)).toBe(true);
              continue;
            }
            boxed++;
            expect(r).toBeGreaterThan(l);
            expect(b).toBeGreaterThan(t);
            // Displayed-page points: inside the page, give or take a glyph
            // that overhangs the crop box.
            expect(l).toBeGreaterThan(-0.25 * layout.width);
            expect(r).toBeLessThan(1.25 * layout.width);
            expect(t).toBeGreaterThan(-0.25 * layout.height);
            expect(b).toBeLessThan(1.25 * layout.height);
          }
          if (fullText.trim()) expect(boxed).toBeGreaterThan(0);
        }
      } finally {
        document.close();
      }
    });
  }
});
