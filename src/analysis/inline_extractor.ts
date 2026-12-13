/**
 * InlineExtractor - Single-pass page scanner for citations and cross-references
 *
 * This module scans all document pages once and extracts:
 * - Numeric citations: [1], [1,2,3], [1-8]
 * - Abbreviated citations: [YYZS+23], [Min+15, Dua+16b, SL06]
 * - Author-year citations: Smith (2020), (Smith et al., 2020), (A; B; C)
 * - Superscript citations: detected via font metrics
 * - Cross-references: Figure 1, Table 2, §3, Eq. 4, etc.
 *
 * The extracted data is then used by:
 * - citation_builder.js for merging with native citation links
 * - cross_reference_builder.js for merging with native cross-ref links
 *
 */

import type { DocumentTextIndex, TextItem } from "./text_index.js";
import type { ReferenceAnchor, ReferenceIndex } from "./reference_builder.js";
import type { RefKey } from "./citation_builder.js";

/** One citation as the scanner found it, before merging with native links. */
export interface RawCitation {
  /** 'numeric' | 'abbreviated' | 'author-year' | 'superscript' */
  type: string;
  /** The matched text. */
  text: string;
  /** 1-based. */
  pageNumber: number;
  /** Character index in full page text. */
  charIndex: number;
  charCount: number;
  rects: Rect[];
  /** Expanded reference indices. */
  refIndices: RefIndex[];
  /** Original range notation. */
  refRanges: Array<{ start: number; end: number }>;
  /** For author-year citations. */
  refKeys: RefKey[] | null;
  /** 0-1 confidence score. */
  confidence: number;
  /** CitationFlags bitmask. */
  flags?: number;
  /** Per-number rects, for a citation naming several references. */
  subCitations?: Array<{ refIndex: RefIndex; rects: Rect[] }> | null;
}

/** One "Figure 1"-style reference as the scanner found it. */
export interface RawCrossRef {
  /** 'figure' | 'table' | 'section' | 'equation' | … */
  type: string;
  /** The matched text. */
  text: string;
  /** The identifier (e.g. "1", "1a", "A.2"). */
  targetId: string;
  /** 1-based. */
  pageNumber: number;
  /** Character index in full page text. */
  charIndex: number;
  charCount: number;
  rects: Rect[];
  isDefinition?: boolean;
}

export interface DetectedCitationFormat {
  /** Entry-pattern name, or 'unknown'. */
  type: string;
  /** 0-1, share of section lines matching `type`. */
  confidence: number;
  isAuthorYear: boolean;
}

export interface ExtractionResult {
  citations: RawCitation[];
  crossRefs: RawCrossRef[];
  detectedFormat: DetectedCitationFormat;
}

/**
 * Untouched page text, indexed exactly as the producer reports it: index i of
 * `fullText` is char i, so a match offset feeds straight back into
 * `getRectsForCharRange`. `InlineTextAdapter` layers marker-stripping on top
 * and maps indices back before calling through.
 *
 * PDFium implements this in `src/pdf/page_source.js`. Nothing here knows that.
 */
export interface RawPageTextSource {
  getPageFullText(pageIndex: number): {
    fullText: string;
    charCount: number;
    pageWidth: number;
    pageHeight: number;
  };
  getRectsForCharRange(
    pageIndex: number,
    startCharIndex: number,
    charCount: number,
  ): Rect[];
}

import {
  INLINE_CITATION_PATTERNS,
  AUTHOR_YEAR_PATTERNS,
  PARENTHETICAL_CITATION_BLOCK,
  CROSS_REFERENCE_PATTERNS,
  CitationFlags,
  parseNumericCitationContent,
  expandRange,
  parseAbbreviatedCitationContent,
  REFERENCE_FORMAT_PATTERNS,
  NAME_WORD,
  parseCitationChunk,
  cloneRegex,
  AUTHOR_YEAR_BLOCKS,
} from "./lexicon.js";
import { foldFullWidth } from "./lexicon_i18n.js";

function escapeForRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Zero-width markers PDFium leaves in the text layer that must not reach
 * matching — the same set @embedpdf/models strips in stripPdfUnwantedMarkers,
 * which upstream applies to text slices but never to extracted page text.
 *
 * U+FFFE marks a soft hyphen at a rendered line break, so removing it rejoins
 * the split word; since 2.6.1 PDFium also reports genuine unrendered U+00AD,
 * which has to go the same way or a hyphenated word never matches.
 */
const TEXT_MARKERS = new Set([
  0x00ad, // SOFT HYPHEN
  0x200b, // ZERO WIDTH SPACE
  0x2060, // WORD JOINER
  0xfeff, // ZERO WIDTH NO-BREAK SPACE / BOM
  0xfffe, // PDFium's rendered-hyphenation marker
  0xffff, // non-character
]);

export class InlineTextAdapter implements RawPageTextSource {
  #source: RawPageTextSource = null;

  /**
   * Sparse removal maps per page — stores original indices of stripped chars.
   * Only populated for pages that actually contain a TEXT_MARKERS codepoint.
   */
  #pageRemovals = new Map<number, number[]>();

  constructor(source: RawPageTextSource) {
    this.#source = source;
  }

  /** @param pageIndex 0-based */
  getPageFullText(pageIndex: number) {
    const raw = this.#source.getPageFullText(pageIndex);
    if (!raw.fullText) return raw;

    // Full-width forms as ASCII, one char for one, so offsets are unchanged.
    const result = { ...raw, fullText: foldFullWidth(raw.fullText) };
    const text = result.fullText;

    // Scan for zero-width markers (and any line-break a continuation hyphen
    // carries with it)
    const removals: number[] = [];
    for (let i = 0; i < text.length; i++) {
      if (TEXT_MARKERS.has(text.charCodeAt(i))) {
        removals.push(i);
        // Also strip the line-break that follows the continuation hyphen
        if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
          removals.push(++i);
        }
      }
    }

    if (removals.length === 0) return result;

    // Build clean text by slicing around removed positions
    this.#pageRemovals.set(pageIndex, removals);
    const parts: string[] = [];
    let prev = 0;
    for (const r of removals) {
      if (r > prev) parts.push(text.slice(prev, r));
      prev = r + 1;
    }
    if (prev < text.length) parts.push(text.slice(prev));
    const clean = parts.join("");

    return {
      fullText: clean,
      charCount: clean.length,
      pageWidth: result.pageWidth,
      pageHeight: result.pageHeight,
    };
  }

  getRectsForCharRange(
    pageIndex: number,
    startCharIndex: number,
    charCount: number,
  ): Rect[] {
    const removals = this.#pageRemovals.get(pageIndex);
    if (removals) {
      const origStart = this.#toOriginal(startCharIndex, removals);
      const origEnd = this.#toOriginal(
        startCharIndex + charCount - 1,
        removals,
      );
      return this.#source.getRectsForCharRange(
        pageIndex,
        origStart,
        origEnd - origStart + 1,
      );
    }
    return this.#source.getRectsForCharRange(
      pageIndex,
      startCharIndex,
      charCount,
    );
  }

  /**
   * Convert a clean-text index back to the original PDFium char index.
   *
   * Linear scan over the sorted removal list, stopping at the first entry past
   * the target. Fine while removals are sparse; a heavily hyphenated page makes
   * the list long enough that a binary search would be worth it.
   *
   * @param removals sorted original indices of stripped chars
   */
  #toOriginal(cleanIdx: number, removals: number[]): number {
    let offset = 0;
    for (const r of removals) {
      if (r <= cleanIdx + offset) offset++;
      else break;
    }
    return cleanIdx + offset;
  }

  /** Free all cached removal maps */
  destroy() {
    this.#pageRemovals.clear();
  }
}

/**
 * Main inline element extractor
 */
export class InlineExtractor {
  #textExtractor: InlineTextAdapter = null;
  #textIndex: DocumentTextIndex = null;
  #referenceIndex: ReferenceIndex | null = null;

  /** Reference anchors, used to validate that a match points at something. */
  #signatures: ReferenceAnchor[] = [];

  /** Detected citation format from the reference section. */
  #detectedFormat: DetectedCitationFormat = null;

  /** pageNumber -> set of "start:end" strings, to avoid double-matching. */
  #matchedRanges = new Map<number, Set<string>>();

  /** Abbreviated key -> anchor index lookup, built lazily from signatures. */
  #abbrKeyIndex: Map<string, RefIndex> | null = null;

  constructor(
    textExtractor: InlineTextAdapter,
    textIndex: DocumentTextIndex,
    referenceIndex: ReferenceIndex,
  ) {
    this.#textExtractor = textExtractor;
    this.#textIndex = textIndex;
    this.#referenceIndex = referenceIndex;
  }

  /**
   * Extract all citations and cross-references from the document
   * Single-pass through all pages
   *
   * @returns {ExtractionResult}
   */
  extract() {
    // Build reference signatures for citation validation
    this.#signatures = this.#referenceIndex?.anchors || [];

    // Build abbreviated key index for fast lookup
    this.#abbrKeyIndex = this.#buildAbbrKeyIndex();

    // Detect citation format from reference section
    this.#detectedFormat = this.#detectCitationFormat();
    console.log(
      `[InlineExtractor] Detected format: ${this.#detectedFormat.type}`,
    );

    const allCitations = [];
    const allCrossRefs = [];

    const bodyLineHeight = this.#textIndex?.getBodyLineHeight() || 10;
    const refSectionStart =
      this.#referenceIndex?.sectionStart?.pageNumber || Infinity;
    const refSectionEnd = this.#referenceIndex?.sectionEnd?.pageNumber || -1;

    const numPages = this.#textIndex.getPageCount();
    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      this.#matchedRanges.set(pageNum, new Set());

      const isInRefSection =
        pageNum > refSectionStart && pageNum < refSectionEnd;

      const { citations, crossRefs } = this.#scanPage(
        pageNum,
        bodyLineHeight,
        isInRefSection,
      );

      // Superscript numbers are only looked for in body text: not in an
      // author-year paper (its entries are numbered here only by position, so
      // any small number "matches" one), and not after the reference list
      // (appendix tables, author notes).
      const isAfterRefSection = refSectionEnd > 0 && pageNum > refSectionEnd;
      if (
        !isInRefSection &&
        !isAfterRefSection &&
        !this.#detectedFormat.isAuthorYear &&
        citations.length < 5
      ) {
        citations.push(
          ...this.#scanPageForSuperscripts(pageNum, bodyLineHeight, false),
        );
      }

      allCitations.push(...this.#dropInsideReferences(citations, pageNum));
      allCrossRefs.push(...crossRefs);
    }

    console.log(
      `[InlineExtractor] Found ${allCitations.length} citations, ${allCrossRefs.length} cross-references`,
    );

    this.#textExtractor.destroy?.();

    return {
      citations: allCitations,
      crossRefs: allCrossRefs,
      detectedFormat: this.#detectedFormat,
    };
  }

  /**
   * Citations found inside a reference entry are the entry's own label or
   * numbers in it ("[12]", "2019;12:34"). Only the first and last pages of the
   * section are scanned at all, but there the entries share the page with body
   * text, so the test is by box: a citation whose centre lies in an entry's
   * line box is dropped.
   */
  #dropInsideReferences(
    citations: RawCitation[],
    pageNumber: number,
  ): RawCitation[] {
    if (citations.length === 0) return citations;
    const pageHeight = this.#textIndex.getPageDimensions(pageNumber)?.height;
    if (!pageHeight) return citations;

    // Entry line boxes are PDF space (y up, `y` the bottom edge); citation
    // rects are top-left. Flip the entries once.
    const boxes: Array<[number, number, number, number]> = [];
    for (const anchor of this.#signatures) {
      for (const range of anchor.pageRanges) {
        if (range.pageNumber !== pageNumber) continue;
        for (const r of range.rects) {
          const top = pageHeight - (r.y + r.height);
          boxes.push([r.x, top, r.x + r.width, top + r.height]);
        }
      }
    }
    if (boxes.length === 0) return citations;

    return citations.filter((c) => {
      const r = c.rects?.[0];
      if (!r) return true;
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      return !boxes.some(
        ([x0, y0, x1, y1]) =>
          cx >= x0 - 1 && cx <= x1 + 1 && cy >= y0 - 1 && cy <= y1 + 1,
      );
    });
  }

  /**
   * Check if a character range overlaps with already matched ranges
   */
  #isRangeMatched(pageNumber: number, start: number, end: number): boolean {
    const pageRanges = this.#matchedRanges.get(pageNumber);
    if (!pageRanges) return false;

    for (const rangeStr of pageRanges) {
      const [rStart, rEnd] = rangeStr.split(":").map(Number);
      // Check for overlap
      if (start < rEnd && end > rStart) {
        return true;
      }
    }
    return false;
  }

  /**
   * Mark a character range as matched
   */
  #markRangeMatched(pageNumber: number, start: number, end: number) {
    const pageRanges = this.#matchedRanges.get(pageNumber);
    if (pageRanges) {
      pageRanges.add(`${start}:${end}`);
    }
  }

  /**
   * Detect citation format from reference section
   */
  #detectCitationFormat(): DetectedCitationFormat {
    const anchors = this.#referenceIndex?.anchors || [];
    if (anchors.length === 0) {
      return { type: "unknown", confidence: 0, isAuthorYear: false };
    }

    const sampleTexts = anchors.slice(0, 25).map((a) => a.cachedText || "");

    let numberedBracket = 0;
    let numberedParen = 0;
    let numberedDot = 0;
    let numberedAbbr = 0;
    let authorYear = 0;

    const bracketPattern = /^\s*\[(\d+)\]\s*/;
    const parenPattern = /^\s*\((\d+)\)\s*/;
    const dotPattern = /^\s*(\d+)\.\s+/;
    const abbrPattern = REFERENCE_FORMAT_PATTERNS["numbered-abbr"];
    const authorYearPattern =
      /^[A-Z][a-z\u00C0-\u00FF]+(?:[,\s]+[A-Z]\.?\s*)+.*?\(?(19|20)\d{2}[a-z]?\)?/;

    for (const text of sampleTexts) {
      if (bracketPattern.test(text)) numberedBracket++;
      else if (abbrPattern.test(text)) numberedAbbr++;
      else if (parenPattern.test(text)) numberedParen++;
      else if (dotPattern.test(text)) numberedDot++;
      else if (authorYearPattern.test(text)) authorYear++;
    }

    const total = sampleTexts.length;
    const formats = [
      { type: "numbered-bracket", count: numberedBracket, isAuthorYear: false },
      { type: "numbered-paren", count: numberedParen, isAuthorYear: false },
      { type: "numbered-dot", count: numberedDot, isAuthorYear: false },
      { type: "numbered-abbr", count: numberedAbbr, isAuthorYear: false },
      { type: "author-year", count: authorYear, isAuthorYear: true },
    ];

    formats.sort((a, b) => b.count - a.count);
    const best = formats[0];

    return {
      type: best.type,
      confidence: total > 0 ? best.count / total : 0,
      isAuthorYear: best.isAuthorYear,
    };
  }

  /**
   * Scan a single page for citations and cross-references
   */
  #scanPage(
    pageNumber: number,
    bodyLineHeight: number,
    isInRefSection: boolean,
  ): { citations: RawCitation[]; crossRefs: RawCrossRef[] } {
    const pageIndex = pageNumber - 1;
    const { fullText, charCount } =
      this.#textExtractor.getPageFullText(pageIndex);

    const citations: RawCitation[] = [];
    const crossRefs: RawCrossRef[] = [];

    if (!fullText || charCount === 0) {
      return { citations, crossRefs };
    }

    if (!isInRefSection) {
      citations.push(
        ...this.#findNumericCitations(fullText, pageNumber, pageIndex),
      );

      // Find abbreviated bracket citations: [YYZS+23], [Min+15, Dua+16b]
      citations.push(
        ...this.#findAbbreviatedCitations(fullText, pageNumber, pageIndex),
      );

      // First find large parenthetical blocks and split into individual citations
      citations.push(
        ...this.#findParentheticalBlocks(fullText, pageNumber, pageIndex),
      );

      // Then find individual patterns (skip if overlapping with blocks)
      citations.push(
        ...this.#findAuthorYearCitations(fullText, pageNumber, pageIndex),
      );

      // Adjust confidence based on detected format
      this.#adjustConfidenceByFormat(citations);
    }

    // Extract cross-references (can be in any page including references)
    crossRefs.push(...this.#findCrossRefs(fullText, pageNumber, pageIndex));

    return { citations, crossRefs };
  }

  /**
   * Scan a single page for citations and cross-references
   */
  #scanPageForSuperscripts(
    pageNumber: number,
    bodyLineHeight: number,
    isInRefSection: boolean,
  ): RawCitation[] {
    const pageIndex = pageNumber - 1;
    const { fullText, charCount, pageHeight } =
      this.#textExtractor.getPageFullText(pageIndex);
    const citations: RawCitation[] = [];
    if (!fullText || charCount === 0) {
      return citations;
    }
    if (!isInRefSection) {
      citations.push(
        ...this.#findSuperscriptCitations(
          pageNumber,
          pageHeight,
          bodyLineHeight,
        ),
      );
      this.#adjustConfidenceByFormat(citations);
    }

    return citations;
  }

  /**
   * Find numeric bracket citations: [1], [1,2,3], [1-8], [17]-[19]
   */
  #findNumericCitations(
    fullText: string,
    pageNumber: number,
    pageIndex: number,
  ): RawCitation[] {
    const citations: RawCitation[] = [];

    // First, find inter-bracket ranges like [17]-[19]
    // These must be processed first to avoid partial matches with single brackets
    const interBracketPattern = cloneRegex(
      INLINE_CITATION_PATTERNS.interBracketRange,
    );
    let match;

    while ((match = interBracketPattern.exec(fullText)) !== null) {
      const startNum = parseInt(match[1], 10);
      const endNum = parseInt(match[2], 10);
      const indices = expandRange(startNum, endNum);
      if (!indices) continue;

      // Validate against known references
      const validIndices = indices.filter((idx) =>
        this.#signatures.some((anchor) => anchor.index === idx),
      );

      if (validIndices.length === 0) continue;

      const rects = this.#textExtractor.getRectsForCharRange(
        pageIndex,
        match.index,
        match[0].length,
      );

      if (rects.length === 0) continue;

      let flags = CitationFlags.RANGE_NOTATION;
      if (validIndices.length > 1) {
        flags |= CitationFlags.MULTI_REF;
      }

      let subCitations = null;
      if (validIndices.length > 1) {
        subCitations = this.#computeNumericSubRects(
          match[0],
          match.index,
          pageIndex,
          validIndices,
        );
      }

      citations.push({
        type: "numeric",
        text: match[0],
        pageNumber,
        charIndex: match.index,
        charCount: match[0].length,
        rects,
        refIndices: validIndices,
        refRanges: [{ start: startNum, end: endNum }],
        refKeys: null,
        confidence: validIndices.length / indices.length,
        flags,
        subCitations: subCitations?.length > 0 ? subCitations : null,
      });

      // Mark this range as matched
      this.#markRangeMatched(
        pageNumber,
        match.index,
        match.index + match[0].length,
      );
    }

    // Then, find standard bracket citations: [1], [1,2,3], [1-8]
    const pattern = cloneRegex(INLINE_CITATION_PATTERNS.numericBracket);

    while ((match = pattern.exec(fullText)) !== null) {
      // Skip if this range was already matched by inter-bracket pattern
      if (
        this.#isRangeMatched(
          pageNumber,
          match.index,
          match.index + match[0].length,
        )
      ) {
        continue;
      }

      const content = match[1];
      const { indices, ranges } = parseNumericCitationContent(content);

      // Validate against known references
      const validIndices = indices.filter((idx) =>
        this.#signatures.some((anchor) => anchor.index === idx),
      );

      if (validIndices.length === 0) continue;

      const rects = this.#textExtractor.getRectsForCharRange(
        pageIndex,
        match.index,
        match[0].length,
      );

      if (rects.length === 0) continue;

      // Determine flags
      let flags = CitationFlags.NONE;
      if (ranges.length > 0) {
        flags |= CitationFlags.RANGE_NOTATION;
      }
      if (validIndices.length > 1) {
        flags |= CitationFlags.MULTI_REF;
      }

      // Compute per-number sub-rects for multi-ref citations
      let subCitations = null;
      if (validIndices.length > 1) {
        subCitations = this.#computeNumericSubRects(
          match[0],
          match.index,
          pageIndex,
          validIndices,
        );
      }

      citations.push({
        type: "numeric",
        text: match[0],
        pageNumber,
        charIndex: match.index,
        charCount: match[0].length,
        rects,
        refIndices: validIndices,
        refRanges: ranges,
        refKeys: null,
        confidence: validIndices.length / indices.length,
        flags,
        subCitations: subCitations?.length > 0 ? subCitations : null,
      });

      // Mark this range as matched
      this.#markRangeMatched(
        pageNumber,
        match.index,
        match.index + match[0].length,
      );
    }

    return citations;
  }

  /**
   * Build a lookup map from abbreviated key -> anchor index.
   * Extracts the abbreviated key from each anchor's cachedText using the
   * reference format pattern (e.g., "[YYZS+23] ..." -> "YYZS+23").
   *
   * @returns {Map<string, number>} key (lowercase) -> anchor index
   */
  #buildAbbrKeyIndex(): Map<string, RefIndex> {
    const index = new Map<string, RefIndex>();
    const abbrPattern = REFERENCE_FORMAT_PATTERNS["numbered-abbr"];

    for (const anchor of this.#signatures) {
      if (!anchor.cachedText) continue;
      const m = anchor.cachedText.match(abbrPattern);
      if (m) {
        index.set(m[1].toLowerCase(), anchor.index);
      }
    }

    return index;
  }

  /**
   * Find abbreviated bracket citations: [YYZS+23], [Min+15, Dua+16b, SL06]
   */
  #findAbbreviatedCitations(
    fullText: string,
    pageNumber: number,
    pageIndex: number,
  ): RawCitation[] {
    const citations: RawCitation[] = [];

    if (!this.#abbrKeyIndex || this.#abbrKeyIndex.size === 0) {
      return citations;
    }

    const pattern = cloneRegex(INLINE_CITATION_PATTERNS.abbreviatedBracket);
    let match;

    while ((match = pattern.exec(fullText)) !== null) {
      const startIndex = match.index;
      const endIndex = startIndex + match[0].length;

      // Skip if this range was already matched (e.g. by numericBracket)
      if (this.#isRangeMatched(pageNumber, startIndex, endIndex)) {
        continue;
      }

      const content = match[1];
      const keys = parseAbbreviatedCitationContent(content);

      // Validate each key against the abbreviated key index
      const validIndices = [];
      const validKeys = [];

      for (const key of keys) {
        const refIndex = this.#abbrKeyIndex.get(key.toLowerCase());
        if (refIndex !== undefined) {
          validIndices.push(refIndex);
          validKeys.push(key);
        }
      }

      if (validIndices.length === 0) continue;

      const rects = this.#textExtractor.getRectsForCharRange(
        pageIndex,
        startIndex,
        match[0].length,
      );

      if (rects.length === 0) continue;

      // Determine flags
      let flags = CitationFlags.NONE;
      if (validIndices.length > 1) {
        flags |= CitationFlags.MULTI_REF;
      }

      // Compute per-key sub-rects for multi-ref citations
      let subCitations = null;
      if (validIndices.length > 1) {
        subCitations = this.#computeAbbrSubRects(
          content,
          // offset: +1 for the opening bracket
          startIndex + 1,
          pageIndex,
          validKeys,
          validIndices,
        );
      }

      citations.push({
        type: "abbreviated",
        text: match[0],
        pageNumber,
        charIndex: startIndex,
        charCount: match[0].length,
        rects,
        refIndices: validIndices,
        refRanges: [],
        refKeys: null,
        confidence: validIndices.length / keys.length,
        flags,
        subCitations: subCitations?.length > 0 ? subCitations : null,
      });

      this.#markRangeMatched(pageNumber, startIndex, endIndex);
    }

    return citations;
  }

  /**
   * Compute per-key rectangles for multi-ref abbreviated citations.
   * Scans the inner content for each abbreviated key, maps to its refIndex,
   // * and fetches character-level rects so each key can be an independent overlay.
   *
   * @param {string} innerText - Inner bracket content (e.g. "Min+15, Dua+16b, SL06")
   * @param innerStart Character index where innerText starts in page text
   * @param pageIndex 0-based page index
   * @param validKeys Validated abbreviated keys
   * @param validIndices Corresponding anchor indices
   */
  #computeAbbrSubRects(
    innerText: string,
    innerStart: number,
    pageIndex: number,
    validKeys: string[],
    validIndices: RefIndex[],
  ): Array<{ refIndex: RefIndex; rects: Rect[] }> {
    const subCitations: Array<{ refIndex: RefIndex; rects: Rect[] }> = [];

    for (let i = 0; i < validKeys.length; i++) {
      const key = validKeys[i];
      const refIndex = validIndices[i];
      const keyPos = innerText.indexOf(key);
      if (keyPos === -1) continue;

      const charIndex = innerStart + keyPos;
      const charCount = key.length;
      const rects = this.#textExtractor.getRectsForCharRange(
        pageIndex,
        charIndex,
        charCount,
      );

      if (rects.length > 0) {
        subCitations.push({ refIndex, rects });
      }
    }

    return subCitations;
  }

  #findSuperscriptCitations(
    pageNumber: number,
    pageHeight: number,
    bodyLineHeight: number,
  ): RawCitation[] {
    const citations: RawCitation[] = [];
    const lines = this.#textIndex?.getPageLines(pageNumber);

    if (!lines?.length) return citations;

    const heightThreshold = bodyLineHeight * 0.7;
    // How far a superscript's digits sit above the text before it: their
    // bottom edge clears that text's bottom edge (its baseline, or lower with
    // a descender) by at least this much. Subscripts (CO2, log10) sit lower,
    // and small digits in a table cell or on an axis sit on the baseline.
    const minRaise = bodyLineHeight * 0.2;

    for (const line of lines) {
      const groups: TextItem[][] = [];

      for (const item of line.items) {
        if (item.height >= heightThreshold) continue;
        // A rotated glyph's box is sideways: its "height" is its width, so a
        // landscape table or an axis label would read as small text.
        if (item.rotated) continue;

        if (groups.length > 0) {
          const lastGroup = groups[groups.length - 1];
          const lastItem = lastGroup[lastGroup.length - 1];
          const gap = item.x - (lastItem.x + lastItem.width);
          if (gap < bodyLineHeight * 0.5 && gap >= -1) {
            lastGroup.push(item);
            continue;
          }
        }
        groups.push([item]);
      }

      // --- Phase 2: Process each merged group ---
      for (const group of groups) {
        const combinedStr = group.map((g) => g.str).join("");

        const cleaned = combinedStr
          .replace(/^[^\d]+/, "")
          .replace(/[^\d]+$/, "")
          .replace(/\s+/g, "");

        if (!cleaned) continue;

        // Match against the multi-number superscript pattern
        if (!INLINE_CITATION_PATTERNS.superscriptCitation.test(cleaned)) {
          continue;
        }

        const { indices, ranges } = parseNumericCitationContent(cleaned);

        const validIndices = indices.filter((idx) =>
          this.#signatures.some((anchor) => anchor.index === idx),
        );

        if (validIndices.length === 0) continue;

        if (!this.#isRaised(line.items, group, minRaise, bodyLineHeight)) {
          continue;
        }
        // On the first page, a number raised after a name is an author's
        // affiliation ("Ana SILVA1,2", "Novak2", "张三 1,2"), not a citation.
        if (pageNumber === 1 && this.#followsName(line.items, group)) {
          continue;
        }

        // Determine flags
        let flags = CitationFlags.NONE;
        if (ranges.length > 0) {
          flags |= CitationFlags.RANGE_NOTATION;
        }
        if (validIndices.length > 1) {
          flags |= CitationFlags.MULTI_REF;
        }

        // Compute a merged bounding rect from all items in the group. An
        // item's `y` is its top edge in PDF space (y up), so it reaches down
        // to `y - height`; taking `y` as the bottom put every superscript
        // box one glyph height above its text, off its own link.
        const firstItem = group[0];
        const lastItem = group[group.length - 1];
        const mergedX = firstItem.x;
        const mergedBottom = Math.min(...group.map((g) => g.y - g.height));
        const mergedRight = lastItem.x + lastItem.width;
        const mergedTop = Math.max(...group.map((g) => g.y));

        citations.push({
          type: "superscript",
          text: cleaned,
          pageNumber,
          charIndex: 0,
          charCount: cleaned.length,
          rects: [
            {
              x: mergedX,
              y: pageHeight - mergedTop,
              width: mergedRight - mergedX,
              height: mergedTop - mergedBottom,
            },
          ],
          refIndices: validIndices,
          refRanges: ranges,
          refKeys: null,
          confidence: validIndices.length / indices.length,
          flags,
        });
      }
    }

    return citations;
  }

  /**
   * Whether a group of small items is set as a superscript: its digits' bottom
   * edge sits at least `minRaise` above the bottom of the upright item right
   * before the group, which is close by. A group that starts its line has no
   * such item and is not one; at the start of a line small digits are a
   * footnote's own number.
   */
  #isRaised(
    items: TextItem[],
    group: TextItem[],
    minRaise: number,
    bodyLineHeight: number,
  ): boolean {
    const at = items.indexOf(group[0]);
    const prev = at > 0 ? items[at - 1] : null;
    if (!prev || prev.rotated) return false;
    const gap = group[0].x - (prev.x + prev.width);
    if (gap > bodyLineHeight * 1.5) return false;

    const digits = group.filter((g) => /\d/.test(g.str));
    if (digits.length === 0) return false;
    // `y` is an item's top edge in PDF space (y up); its bottom is y - height.
    const digitBottom = Math.min(...digits.map((g) => g.y - g.height));
    const prevBottom = prev.y - prev.height;
    return digitBottom >= prevBottom + minRaise;
  }

  /**
   * Whether the word right before the group is a name (`NAME_WORD`). The
   * word runs back to a space or the line start across items, since a line
   * may come one glyph per item. Unspaced CJK body text gives a long run, so
   * a citation there is not taken for a name.
   */
  #followsName(items: TextItem[], group: TextItem[]): boolean {
    const at = items.indexOf(group[0]);
    if (at <= 0) return false;
    const before = items
      .slice(0, at)
      .map((item) => item.str)
      .join("")
      .trimEnd();
    return NAME_WORD.test(before.slice(before.search(/\S*$/)));
  }

  /**
   * Find large parenthetical citation blocks with multiple authors.
   * Each author-year pair in the block becomes a SEPARATE citation object.
   *
   * Examples: (Abutalebi et al., 2008, 2013; de Bruin et al., 2014; ...)
   * This would produce separate citations for each semicolon-separated chunk.
   */
  #findParentheticalBlocks(
    fullText: string,
    pageNumber: number,
    pageIndex: number,
  ): RawCitation[] {
    const citations = [];
    const pattern = cloneRegex(PARENTHETICAL_CITATION_BLOCK);

    let match;
    while ((match = pattern.exec(fullText)) !== null) {
      const blockText = match[0];
      const blockStartIndex = match.index;
      const blockEndIndex = blockStartIndex + blockText.length;

      // Skip if already matched
      if (this.#isRangeMatched(pageNumber, blockStartIndex, blockEndIndex)) {
        continue;
      }

      // Parse individual citation chunks from the block
      const chunkCitations = this.#parseBlockIntoChunks(
        blockText,
        blockStartIndex,
        pageNumber,
        pageIndex,
      );

      if (chunkCitations.length > 0) {
        citations.push(...chunkCitations);
        // Mark the entire block as matched to prevent individual patterns from re-matching
        this.#markRangeMatched(pageNumber, blockStartIndex, blockEndIndex);
      }
    }

    return citations;
  }

  /**
   * Parse a parenthetical block into individual citation chunks.
   * Each chunk (separated by semicolon) becomes its own citation object.
   *
   * @param blockText The full block text including parentheses
   * @param blockStartIndex Character index where block starts in page text
   * @param pageNumber 1-based page number
   * @param pageIndex 0-based page index
   */
  #parseBlockIntoChunks(
    blockText: string,
    blockStartIndex: number,
    pageNumber: number,
    pageIndex: number,
  ): RawCitation[] {
    const citations: RawCitation[] = [];

    // Remove outer parentheses for inner parsing
    let inner = blockText.trim();
    const hasOpenParen = inner.startsWith("(");
    const hasCloseParen = inner.endsWith(")");

    if (hasOpenParen) inner = inner.slice(1);
    if (hasCloseParen) inner = inner.slice(0, -1);

    // Remove and track prefix phrases
    const prefixPattern = new RegExp(
      `^${AUTHOR_YEAR_BLOCKS.prefixPhrases}`,
      "i",
    );
    const prefixMatch = inner.match(prefixPattern);
    const prefixLength = prefixMatch ? prefixMatch[0].length : 0;
    if (prefixMatch) {
      inner = inner.slice(prefixLength);
    }

    // Calculate offset: opening paren + prefix
    const innerOffset = (hasOpenParen ? 1 : 0) + prefixLength;

    // Split by semicolon and track positions
    const chunks = [];
    let currentPos = 0;
    const parts = inner.split(/\s*;\s*/);

    for (let i = 0; i < parts.length; i++) {
      const chunk = parts[i];
      // Find actual position in inner string (accounting for semicolon and spaces)
      const chunkStart = inner.indexOf(chunk, currentPos);
      if (chunkStart === -1) continue;

      chunks.push({
        text: chunk,
        startInInner: chunkStart,
        endInInner: chunkStart + chunk.length,
      });

      currentPos = chunkStart + chunk.length;
    }

    // Process each chunk
    for (const chunk of chunks) {
      const parsed = parseCitationChunk(chunk.text);
      if (!parsed) continue;

      // Validate each year against signatures
      const validRefIndices = [];
      const validRefKeys = [];
      let totalConfidence = 0;

      for (const yearInfo of parsed.years) {
        const matchResult = this.#matchAuthorYearToSignature(
          parsed.firstAuthor,
          yearInfo.year,
          parsed.secondAuthor,
        );

        if (matchResult) {
          validRefIndices.push(matchResult.index);
          validRefKeys.push({
            author: parsed.firstAuthor,
            secondAuthor: parsed.secondAuthor,
            year: yearInfo.year,
            isRange: yearInfo.isRange,
          });
          totalConfidence += matchResult.confidence;
        }
      }

      if (validRefIndices.length === 0) continue;

      // Calculate absolute character position for this chunk
      const chunkAbsStart = blockStartIndex + innerOffset + chunk.startInInner;
      const chunkAbsEnd = blockStartIndex + innerOffset + chunk.endInInner;

      // Get rects for just this chunk
      const rects = this.#textExtractor.getRectsForCharRange(
        pageIndex,
        chunkAbsStart,
        chunk.text.length,
      );

      if (rects.length === 0) continue;

      // Determine flags
      let flags = CitationFlags.NONE;
      if (validRefIndices.length > 1) {
        flags |= CitationFlags.MULTI_REF;
      }
      if (parsed.years.length > 1) {
        flags |= CitationFlags.MULTI_YEAR;
      }

      citations.push({
        type: "author-year",
        text: chunk.text,
        pageNumber,
        charIndex: chunkAbsStart,
        charCount: chunk.text.length,
        rects,
        refIndices: validRefIndices,
        refRanges: [],
        refKeys: validRefKeys,
        confidence: totalConfidence / validRefIndices.length,
        flags,
      });
    }

    return citations;
  }

  /**
   * Find individual author-year citations
   * Handles patterns not caught by parenthetical block detection
   */
  #findAuthorYearCitations(
    fullText: string,
    pageNumber: number,
    pageIndex: number,
  ): RawCitation[] {
    const citations = [];

    for (const [patternName, patternDef] of Object.entries(
      AUTHOR_YEAR_PATTERNS,
    )) {
      const regex = cloneRegex(patternDef.pattern);

      let match;
      while ((match = regex.exec(fullText)) !== null) {
        const startIndex = match.index;
        const endIndex = startIndex + match[0].length;

        // Skip if already matched by parenthetical block or previous pattern
        if (this.#isRangeMatched(pageNumber, startIndex, endIndex)) {
          continue;
        }

        const author = patternDef.extractAuthor(match);
        const secondAuthor = patternDef.isTwoAuthor
          ? patternDef.extractSecondAuthor(match)
          : null;
        const years = patternDef.extractYears(match);

        // Validate each year against signatures
        const validRefIndices = [];
        const validRefKeys = [];
        let totalConfidence = 0;

        for (const yearInfo of years) {
          const matchResult = this.#matchAuthorYearToSignature(
            author,
            yearInfo.year,
            secondAuthor,
          );

          if (matchResult) {
            validRefIndices.push(matchResult.index);
            validRefKeys.push({
              author,
              secondAuthor,
              year: yearInfo.year,
              isRange: yearInfo.isRange,
            });
            totalConfidence += matchResult.confidence;
          }
        }

        if (validRefIndices.length === 0) continue;

        const rects = this.#textExtractor.getRectsForCharRange(
          pageIndex,
          startIndex,
          match[0].length,
        );

        if (rects.length === 0) continue;

        let flags = CitationFlags.NONE;
        if (validRefIndices.length > 1) {
          flags |= CitationFlags.MULTI_REF;
        }
        if (years.length > 1) {
          flags |= CitationFlags.MULTI_YEAR;
        }

        citations.push({
          type: "author-year",
          text: match[0],
          pageNumber,
          charIndex: startIndex,
          charCount: match[0].length,
          rects,
          refIndices: validRefIndices,
          refRanges: [],
          refKeys: validRefKeys,
          confidence: totalConfidence / validRefIndices.length,
          flags,
        });

        // Mark this range as matched
        this.#markRangeMatched(pageNumber, startIndex, endIndex);
      }
    }

    return citations;
  }

  /**
   * Match author-year citation to reference signature
   *
   * @param author First author surname
   * @param year Year string (may include letter suffix)
   * @param secondAuthor Second author surname, for two-author citations
   */
  #matchAuthorYearToSignature(
    author: string,
    year: string,
    secondAuthor: string | null = null,
  ): { index: RefIndex; confidence: number } | null {
    if (!author || !year) return null;

    let yearToMatch = year;
    const rangeMatch = year.match(/^(\d{4}[a-z]?)\s*[-–—]\s*\d{4}$/);
    if (rangeMatch) {
      yearToMatch = rangeMatch[1];
    }

    const authorClean = author
      .replace(/\s*et\s+al\.?\s*/gi, "")
      .trim()
      .toLowerCase();

    if (authorClean.length < 2) return null;

    // Find anchors with exact year match
    const yearMatches = this.#signatures.filter((a) => a.year === yearToMatch);
    if (yearMatches.length === 0) return null;

    const escaped = escapeForRegex(authorClean);
    const authorRe = new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`);
    const authorStartRe = new RegExp(`^${escaped}(?:[^\\p{L}]|$)`, "u");
    const secondClean = secondAuthor?.trim().toLowerCase() || null;
    const secondRe = secondClean
      ? new RegExp(`(?:^|\\b)${escapeForRegex(secondClean)}(?:\\b|$)`)
      : null;

    // Pass 1: first author at START, then refine with second author if available
    for (const anchor of yearMatches) {
      if (!anchor.authorSearchText) continue;
      if (!authorStartRe.test(anchor.authorSearchText)) continue;
      if (secondRe && !secondRe.test(anchor.authorSearchText)) continue;
      return { index: anchor.index, confidence: 1.0 };
    }

    // Pass 2: first author ANYWHERE (fallback for non-standard formats)
    for (const anchor of yearMatches) {
      if (!anchor.authorSearchText) continue;
      if (!authorRe.test(anchor.authorSearchText)) continue;
      if (secondRe && !secondRe.test(anchor.authorSearchText)) continue;
      return { index: anchor.index, confidence: 0.7 };
    }

    if (yearMatches.length === 1) {
      return { index: yearMatches[0].index, confidence: 0.5 };
    }

    return null;
  }

  /**
   * Compute per-number rectangles for multi-ref numeric citations.
   * Scans the matched text for digit tokens, maps each to its refIndex,
   * and fetches character-level rects so each number can be an independent overlay.
   *
   * @param matchText Full matched text (e.g. "[12, 15, 16, 24, 48]")
   * @param matchStart Character index where matchText starts in page text
   * @param pageIndex 0-based page index
   * @param validIndices Validated reference indices
   */
  #computeNumericSubRects(
    matchText: string,
    matchStart: number,
    pageIndex: number,
    validIndices: number[],
  ): Array<{ refIndex: number; rects: Rect[] }> {
    const subCitations: Array<{ refIndex: number; rects: Rect[] }> = [];
    const numberPattern = /\d+/g;
    let numMatch;

    while ((numMatch = numberPattern.exec(matchText)) !== null) {
      const num = parseInt(numMatch[0], 10);
      if (!validIndices.includes(num)) continue;

      if (subCitations.some((s) => s.refIndex === num)) continue;

      const charIndex = matchStart + numMatch.index;
      const charCount = numMatch[0].length;
      const rects = this.#textExtractor.getRectsForCharRange(
        pageIndex,
        charIndex,
        charCount,
      );

      if (rects.length > 0) {
        subCitations.push({ refIndex: num, rects });
      }
    }

    return subCitations;
  }

  /**
   * Find cross-references (Figure, Table, Section, etc.)
   */
  #findCrossRefs(
    fullText: string,
    pageNumber: number,
    pageIndex: number,
  ): RawCrossRef[] {
    const crossRefs = [];

    for (const [type, pattern] of Object.entries(CROSS_REFERENCE_PATTERNS)) {
      const regex = cloneRegex(pattern);

      let match;
      while ((match = regex.exec(fullText)) !== null) {
        const rects = this.#textExtractor.getRectsForCharRange(
          pageIndex,
          match.index,
          match[0].length,
        );
        if (rects.length === 0) continue;

        let targetId;
        if (type === "theorem") {
          targetId = match[2];
        } else {
          targetId = match[1];
        }

        crossRefs.push({
          type,
          isDefinition: false,
          text: match[0],
          targetId,
          pageNumber,
          charIndex: match.index,
          charCount: match[0].length,
          rects,
        });
      }
    }

    return crossRefs;
  }

  /**
   * Adjust citation confidence based on dominant format
   */
  #adjustConfidenceByFormat(citations: RawCitation[]) {
    const isAbbr = this.#detectedFormat.type === "numbered-abbr";
    for (const cit of citations) {
      if (this.#detectedFormat.isAuthorYear && cit.type === "numeric") {
        cit.confidence *= 0.6;
      } else if (
        !this.#detectedFormat.isAuthorYear &&
        cit.type === "author-year"
      ) {
        cit.confidence *= 0.6;
      }
      // Boost abbreviated citations when format is abbreviated, penalize otherwise
      if (cit.type === "abbreviated") {
        if (!isAbbr) {
          cit.confidence *= 0.6;
        }
      } else if (cit.type === "numeric" && isAbbr) {
        // Penalize numeric citations when document uses abbreviated format
        cit.confidence *= 0.6;
      }
    }
  }
}

/**
 * Build an extractor over a raw page-text source.
 *
 */
export function createInlineExtractor({
  pageTextSource,
  textIndex,
  referenceIndex,
}: {
  pageTextSource: RawPageTextSource;
  textIndex: DocumentTextIndex;
  referenceIndex: ReferenceIndex;
}): InlineExtractor {
  return new InlineExtractor(
    new InlineTextAdapter(pageTextSource),
    textIndex,
    referenceIndex,
  );
}
