import type {
  DocumentTextIndex,
  PageTextData,
  TextLine,
} from "./text_index.js";
import type { OutlineItem } from "./outline_builder.js";

/** One entry in the reference list, and where it sits on the page. */
export interface ReferenceAnchor {
  id: string;
  /**
   * Entry label: a number for the numbered formats, the key string for
   * `numbered-abbr` ("Min+15"), null when the format has no label at all.
   */
  index: RefIndex | null;
  /** 1-based. */
  pageNumber: number;
  startCoord: Point;
  endCoord: Point;
  formatHint: string;
  cachedText: string;
  /** Lowercased author text, for substring matching against a citation. */
  authorSearchText: string | null;
  hasMultipleAuthors: boolean;
  year: string | null;
  pageRanges: Array<{ pageNumber: number; rects: Rect[] }>;
}

export interface ReferenceSectionEdge {
  /** 1-based. */
  pageNumber: number;
  lineIndex: number;
  y: number;
}

/**
 * What `buildReferenceIndex()` returns. One flat section for the whole
 * document; see docs/architecture_plan.md Phase 4 for the multi-section shape.
 */
export interface ReferenceIndex {
  anchors: ReferenceAnchor[];
  format: string;
  sectionStart: ReferenceSectionEdge | null;
  sectionEnd: ReferenceSectionEdge | null;
}

/**
 * A line inside the reference section, carrying the page it came from — the
 * section spans pages, so a bare `TextLine` is not enough to place it.
 */
export interface SectionLine extends TextLine {
  /** 1-based. */
  pageNumber: number;
  lineIndex: number;
  /** Only set by `collectSectionLines`; the probe tier does not carry them. */
  pageWidth?: number;
  pageHeight?: number;
}

/**
 * A section edge while it is still being located, before it is narrowed to the
 * three fields that reach `ReferenceIndex`.
 */
interface EdgeCandidate extends ReferenceSectionEdge {
  originalY?: number;
  line?: TextLine;
}

/** A detected reference section, before its anchors are extracted. */
interface DetectedSection {
  startPage: number;
  endPage: number;
  startLineIndex: number;
  endLineIndex: number;
  startY: number;
  endY: number;
  lines: SectionLine[];
  /** Which detection tier found it — logged, not branched on. */
  method: string;
}

/** Body-text metrics, as `DocumentTextIndex.getDocumentMetrics()` reports them. */
type DocumentMetrics = ReturnType<DocumentTextIndex["getDocumentMetrics"]>;

import { FontStyle } from "./text_index.js";
import {
  REFERENCE_SECTION_PATTERN,
  REFERENCE_FORMAT_PATTERNS,
  AUTHOR_YEAR_START_PATTERN,
  YEAR_PATTERN,
  SECTION_NUMBER_STRIP,
  POST_REFERENCE_SECTION_PATTERN,
  AUTHOR_YEAR_BLOCKS,
  foldFullWidth,
  normalizeHeadingText,
} from "./lexicon.js";

const EMPTY_RESULT: ReferenceIndex = {
  anchors: [],
  format: "unknown",
  sectionStart: null,
  sectionEnd: null,
};

const OUTLINE_REFERENCE_PATTERN =
  /^(?:\d+\.?\s+)?(?:references?|bibliography|works\s+cited|citations?|literature\s+cited|cited\s+literature|bibliographical\s+references|参考文献|參考文獻)$/i;

const NUMERIC_ENTRY_PATTERNS = [
  { name: "numbered-bracket", pattern: /^\s*\[(\d{0,3})\]\s*/ },
  { name: "numbered-paren", pattern: /^\s*\((\d{0,3})\)\s*/ },
  { name: "numbered-dot", pattern: /^\s*(\d{0,3})\.\s+/ },
  {
    name: "numbered-abbr",
    pattern: /^\s*\[([A-Z][a-zA-Z]+(?:\+)?\d{2}[a-z]?)\]/,
  },
];

/** What the backward numeric probe reports when it finds a numbered run. */
interface ProbeResult {
  format: string;
  lastConfirmedIdx: number;
  /** Average lines between consecutive entries, for adaptive tolerance. */
  entryGap: number;
}

const MIN_PROBE_CONFIRMATIONS = 3;
const BACKWARD_SCAN_RATIO = 0.4;

// ============================================
// Main Entry Point
// ============================================

/**
 */
export function buildReferenceIndex(
  textIndex: DocumentTextIndex,
  outline?: OutlineItem[],
): ReferenceIndex {
  if (!textIndex) return EMPTY_RESULT;

  try {
    const section =
      findReferenceSectionFromOutline(textIndex, outline) ||
      findReferenceSectionByHeading(textIndex) ||
      findReferenceSectionByBackwardProbe(textIndex);

    if (!section) {
      console.log("[Reference] No reference section found (all tiers failed)");
      return EMPTY_RESULT;
    }

    console.log(
      `[Reference] Section: pages ${section.startPage}-${section.endPage}, ` +
      `${section.lines.length} lines (via ${section.method})`,
    );

    const format = detectReferenceFormat(section.lines);
    console.log(`[Reference] Format: ${format}`);

    const anchors = extractReferenceAnchors(section.lines, format, textIndex);
    console.log(`[Reference] Extracted ${anchors.length} anchors`);

    return {
      anchors,
      format,
      sectionStart: {
        pageNumber: section.startPage,
        lineIndex: section.startLineIndex,
        y: section.startY,
      },
      sectionEnd: {
        pageNumber: section.endPage,
        lineIndex: section.endLineIndex,
        y: section.endY,
      },
    };
  } catch (error) {
    console.error("[Reference] Error building index:", error);
    return EMPTY_RESULT;
  }
}

// ============================================
// Tier 1: Outline-Based Detection
// ============================================

function findReferenceSectionFromOutline(
  textIndex: DocumentTextIndex,
  outline: OutlineItem[] | undefined,
): DetectedSection | null {
  if (!outline?.length) return null;

  const match = findOutlineReferenceEntry(outline);
  if (!match) return null;

  const docInfo = textIndex.getDocumentData();
  if (!docInfo?.pageData) return null;

  const pageNum = match.pageIndex + 1;
  const { pageData } = docInfo;
  const pageEntry = pageData.get(pageNum);
  if (!pageEntry) return null;
  if (match.top >= pageEntry.pageHeight || match.top <= 0) return null;
  if (match.left === 0) return null;

  const closestIdx = findClosestLineIndex(
    pageEntry.lines,
    match.top,
    match.left,
  );
  if (closestIdx < 0) return null;

  console.log(
    `[Reference] Outline match: "${match.title}" to page ${pageNum}, line ${closestIdx}`,
  );

  const referenceStart = {
    pageNumber: pageNum,
    lineIndex: closestIdx,
    y: pageEntry.lines[closestIdx].y,
    originalY: pageEntry.lines[closestIdx].originalY,
    line: pageEntry.lines[closestIdx],
  };

  const docMetrics = textIndex.getDocumentMetrics();
  const referenceEnd = findReferenceSectionEnd(
    pageData,
    referenceStart,
    docMetrics.lineHeight,
    docMetrics.marginBottom,
    docMetrics.headerHeight,
    docMetrics.footerHeight,
  );
  const lines = collectSectionLines(
    pageData,
    referenceStart,
    referenceEnd,
    docMetrics,
  );

  if (lines.length < 3) return null;

  return {
    startPage: referenceStart.pageNumber,
    endPage: referenceEnd.pageNumber,
    startLineIndex: referenceStart.lineIndex,
    endLineIndex: referenceEnd.lineIndex,
    startY: referenceStart.y,
    endY: referenceEnd.y,
    lines,
    method: "outline",
  };
}

function findOutlineReferenceEntry(items: OutlineItem[]): OutlineItem | null {
  for (const item of items) {
    if (item.top === 0) continue;
    const stripped = normalizeHeadingText(foldFullWidth(item.title || "").trim())
      .replace(SECTION_NUMBER_STRIP, "")
      .trim();

    if (OUTLINE_REFERENCE_PATTERN.test(stripped)) return item;

    if (item.children?.length) {
      const child = findOutlineReferenceEntry(item.children);
      if (child) return child;
    }
  }
  return null;
}

function findClosestLineIndex(
  lines: TextLine[],
  targetY: number,
  targetX: number,
): number {
  let best = -1;
  let bestDist = Infinity;

  for (let i = 0; i < lines.length; i++) {
    const d = Math.abs(lines[i].y - targetY) + Math.abs(lines[i].x - targetX);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }

  return best;
}

// ============================================
// Tier 2: Heading-Based Detection
// ============================================

function findReferenceSectionByHeading(
  textIndex: DocumentTextIndex,
): DetectedSection | null {
  const docInfo = textIndex.getDocumentData();
  if (!docInfo?.pageData) return null;

  const { pageData } = docInfo;
  let referenceStart = null;

  outerLoop: for (const [pageNum, data] of pageData) {
    if (pageNum <= 2) continue;

    const { lines, pageHeight } = data;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const strippedText = normalizeHeadingText(line.text.trim())
        .replace(SECTION_NUMBER_STRIP, "")
        .trim()
        .toLowerCase();

      if (REFERENCE_SECTION_PATTERN.test(strippedText)) {
        const isWeirdPosition =
          line.y >= pageHeight * 0.95 || line.y <= pageHeight * 0.05;
        const isBold =
          line.fontStyle === FontStyle.BOLD ||
          line.fontStyle === FontStyle.BOLD_ITALIC;
        const isAllCapital = line.text === line.text.toUpperCase();
        const isDirectMatch = strippedText === "references";

        if (!isWeirdPosition && (isBold || isAllCapital || isDirectMatch)) {
          referenceStart = {
            pageNumber: pageNum,
            lineIndex: i,
            y: line.y,
            originalY: line.originalY,
            line,
          };
          // Currently only supports one reference section
          break outerLoop;
        }
      }
    }
  }

  if (!referenceStart) return null;

  const docMetrics = textIndex.getDocumentMetrics();
  const referenceEnd = findReferenceSectionEnd(
    pageData,
    referenceStart,
    docMetrics.lineHeight,
    docMetrics.marginBottom,
    docMetrics.headerHeight,
    docMetrics.footerHeight,
  );

  const lines = collectSectionLines(
    pageData,
    referenceStart,
    referenceEnd,
    docMetrics,
  );

  return {
    startPage: referenceStart.pageNumber,
    endPage: referenceEnd.pageNumber,
    startLineIndex: referenceStart.lineIndex,
    endLineIndex: referenceEnd.lineIndex,
    startY: referenceStart.y,
    endY: referenceEnd.y,
    lines,
    method: "heading",
  };
}

// ============================================
// Tier 3: Backward Numeric Probe
// ============================================

function findReferenceSectionByBackwardProbe(
  textIndex: DocumentTextIndex,
): DetectedSection | null {
  const docInfo = textIndex.getDocumentData();
  if (!docInfo?.pageData) return null;

  const { pageData } = docInfo;
  const pageNumbers = Array.from(pageData.keys()).sort(
    (a: number, b: number) => a - b,
  );
  if (pageNumbers.length === 0) return null;

  const totalPages = pageNumbers[pageNumbers.length - 1];
  const scanStartPage = Math.max(
    pageNumbers[0],
    Math.ceil(totalPages * (1 - BACKWARD_SCAN_RATIO)),
  );

  const scanPages = pageNumbers
    .filter((p: number) => p >= scanStartPage)
    .sort((a: number, b: number) => b - a);

  const allLines: SectionLine[] = [];
  for (const pageNum of scanPages) {
    const { lines, pageHeight, pageWidth, marginLeft, marginBottom } =
      pageData.get(pageNum);

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line.text.trim().length <= 3) continue;
      if (line.y >= pageHeight * 0.97 || line.y <= pageHeight * 0.03) continue;
      if (
        line.x + line.lineWidth <= marginLeft ||
        line.x >= pageWidth - marginLeft
      )
        continue;

      allLines.push({ ...line, pageNumber: pageNum, lineIndex: i });
    }
  }

  if (allLines.length < MIN_PROBE_CONFIRMATIONS) return null;

  const probeResult = probeForNumericSequence(allLines);
  if (!probeResult) return null;

  const { format, lastConfirmedIdx, entryGap } = probeResult;

  const sectionStart = findSectionStartByProbe(
    allLines,
    lastConfirmedIdx,
    format,
    entryGap,
  );

  const startLine = allLines[sectionStart];
  const endLine = allLines[0];

  const referenceStart = {
    pageNumber: startLine.pageNumber,
    lineIndex: Math.max(0, startLine.lineIndex - 1),
    y: startLine.y,
    originalY: startLine.originalY,
    line: startLine,
  };

  const docMetrics = textIndex.getDocumentMetrics();
  const referenceEnd = findReferenceSectionEnd(
    pageData,
    referenceStart,
    docMetrics.lineHeight,
    docMetrics.marginBottom,
    docMetrics.headerHeight,
    docMetrics.footerHeight,
  );

  const lines = collectSectionLines(
    pageData,
    referenceStart,
    referenceEnd,
    docMetrics,
  );
  if (lines.length < 3) return null;

  console.log(
    `[Reference] Backward probe: found ${format} entries, ` +
    `section pages ${referenceStart.pageNumber}-${referenceEnd.pageNumber}`,
  );

  return {
    startPage: referenceStart.pageNumber,
    endPage: referenceEnd.pageNumber,
    startLineIndex: referenceStart.lineIndex,
    endLineIndex: referenceEnd.lineIndex,
    startY: referenceStart.y,
    endY: referenceEnd.y,
    lines,
    method: "backward-probe",
  };
}

/**
 * Scan backward-ordered lines for 3 consecutively numbered entries.
 * Returns the detected format, the index of the last confirmed line,
 * and the estimated gap between entries (for adaptive tolerance).
 */
function probeForNumericSequence(lines: SectionLine[]): ProbeResult | null {
  for (const { name, pattern } of NUMERIC_ENTRY_PATTERNS) {
    const result = probeFormat(lines, name, pattern);
    if (result) return result;
  }
  return null;
}

function probeFormat(
  lines: SectionLine[],
  formatName: string,
  pattern: RegExp,
): ProbeResult | null {
  let confirmations = 0;
  let lastNumber: number | null = null;
  let lastMatchIdx = -1;
  let firstMatchIdx = -1;
  let gapSum = 0;
  let gapCount = 0;
  let linesSinceMatch = 0;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].text.match(pattern);

    if (match) {
      const num = parseInt(match[1], 10);

      if (lastNumber === null) {
        lastNumber = num;
        lastMatchIdx = i;
        firstMatchIdx = i;
        confirmations = 1;
        linesSinceMatch = 0;
        continue;
      }

      if (num === lastNumber - 1) {
        confirmations++;
        if (gapCount === 0) {
          gapSum = i - firstMatchIdx;
          gapCount = 1;
        } else {
          gapSum += i - lastMatchIdx;
          gapCount++;
        }

        lastNumber = num;
        lastMatchIdx = i;
        linesSinceMatch = 0;

        if (confirmations >= MIN_PROBE_CONFIRMATIONS) {
          const avgGap = gapCount > 0 ? gapSum / gapCount : 5;
          return {
            format: formatName,
            lastConfirmedIdx: lastMatchIdx,
            entryGap: avgGap,
          };
        }
      } else {
        lastNumber = num;
        lastMatchIdx = i;
        firstMatchIdx = i;
        confirmations = 1;
        linesSinceMatch = 0;
      }
    } else {
      linesSinceMatch++;
      const tolerance = gapCount > 0 ? (gapSum / gapCount) * 3 : 10;
      if (linesSinceMatch > tolerance && confirmations > 0) {
        lastNumber = null;
        confirmations = 0;
        gapSum = 0;
        gapCount = 0;
      }
    }
  }

  return null;
}

function hasYearLikeContent(text: string): boolean {
  return YEAR_PATTERN.test(text);
}

function findSectionStartByProbe(
  lines: SectionLine[],
  lastConfirmedIdx: number,
  formatName: string,
  entryGap: number,
): number {
  const patternDef = NUMERIC_ENTRY_PATTERNS.find((p) => p.name === formatName);
  if (!patternDef) return lastConfirmedIdx;

  const { pattern } = patternDef;
  const jumpSize = Math.max(1, Math.floor(entryGap));
  const maxGapLines = Math.ceil(entryGap * 2.5);
  let bestStart = lastConfirmedIdx;
  let linesSinceMatch = 0;

  for (let i = lastConfirmedIdx; i < lines.length; i++) {
    const match = lines[i].text.match(pattern);
    if (match) {
      bestStart = i;
      linesSinceMatch = 0;
    } else {
      linesSinceMatch++;
      if (linesSinceMatch > maxGapLines) break;
    }
  }

  return bestStart;
}

// ============================================
// Section End Detection (shared)
// ============================================

function findReferenceSectionEnd(
  pageData: Map<number, PageTextData>,
  start: EdgeCandidate,
  bodyFontSize: number,
  bodyMarginBottom: number,
  headerHeight: number,
  footerHeight: number,
): ReferenceSectionEdge {
  let lastValidLine: EdgeCandidate | null = null;
  const pageNumbers = Array.from(pageData.keys()).sort((a, b) => a - b);

  for (const pageNum of pageNumbers) {
    if (pageNum < start.pageNumber) continue;

    const { lines, pageWidth, pageHeight, marginLeft, marginBottom } =
      pageData.get(pageNum);
    const startIdx = pageNum === start.pageNumber ? start.lineIndex + 1 : 0;

    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      const text = line.text.trim();

      if (text.length <= 3) continue;
      // Before any line has been accepted, the heading's page is the one the
      // section is on, not a new page: its lines are not running headers
      // however far they are indented (a list in the right-hand column).
      const isPageBreak =
        (lastValidLine?.pageNumber ?? start.pageNumber) !== pageNum;
      const isHeaderFooter =
        line.y >= pageHeight - headerHeight ||
        line.y <= footerHeight ||
        (isPageBreak && line.x > marginLeft + 20);
      if (isHeaderFooter) continue;
      const isOnMargin =
        line.x + line.lineWidth <= marginLeft ||
        line.x >= pageWidth - marginLeft;
      if (isOnMargin) continue;
      const isPageNumber =
        new RegExp(`page\\s+${pageNum}`, "i").test(text) && text.length < 10;
      if (isPageNumber) continue;

      // Tried with spaces collapsed, for the multi-word indicators
      // ("Supporting Information", "Author contributions"), and with them
      // removed, for a letter-spaced heading ("A PPEN DI X").
      const strippedText = normalizeHeadingText(
        text.replace(SECTION_NUMBER_STRIP, "").replace(/\s+/g, " ").trim(),
      ).toLowerCase();
      const unspacedText = strippedText.replace(/\s+/g, "");

      const isBoldAndLarge =
        line.fontSize > bodyFontSize * 1.5 && line.fontStyle === FontStyle.BOLD;
      const isAllCapital =
        text === text.toUpperCase() &&
        // FIXME(reference-detection): this should be `line.text`. As written the
        // regex stringifies the line object to "[object Object]", so the
        // conjunct is always false and `isAllCapital` never contributes to the
        // section-end decision. Fixing it moves where sections end, so it waits
        // for the Phase 3 snapshots.
        /\d+/.test(line as unknown as string) &&
        line.text.length > 3;
      const isDirectIndicator =
        POST_REFERENCE_SECTION_PATTERN.test(strippedText) ||
        POST_REFERENCE_SECTION_PATTERN.test(unspacedText);
      const isBigJump =
        line.y === marginBottom &&
        marginBottom > bodyMarginBottom + 0.4 * pageHeight &&
        i === lines.length - 1;

      if (isDirectIndicator || isAllCapital || isBoldAndLarge || isBigJump) {
        return {
          pageNumber: pageNum,
          lineIndex: i - 1,
          y: lastValidLine?.y || line.y,
        };
      }

      if (text.length > 0) {
        lastValidLine = { pageNumber: pageNum, lineIndex: i, y: line.y };
      }
    }
  }

  return (
    lastValidLine || {
      pageNumber: start.pageNumber,
      lineIndex: start.lineIndex + 1,
      y: start.y,
    }
  );
}

// ============================================
// Section Line Collection (shared)
// ============================================

function collectSectionLines(
  pageData: Map<number, PageTextData>,
  start: EdgeCandidate,
  end: EdgeCandidate,
  metrics: DocumentMetrics,
): SectionLine[] {
  const lines: SectionLine[] = [];
  const pageNumbers = Array.from(pageData.keys()).sort((a, b) => a - b);

  for (const pageNum of pageNumbers) {
    if (pageNum < start.pageNumber || pageNum > end.pageNumber) continue;

    const data = pageData.get(pageNum);
    const {
      lines: pageLines,
      pageWidth,
      pageHeight,
      marginBottom,
      marginLeft,
    } = data;

    let startIdx = 0;
    let endIdx = pageLines.length - 1;

    if (pageNum === start.pageNumber) startIdx = start.lineIndex + 1;
    if (pageNum === end.pageNumber) endIdx = end.lineIndex;

    for (let i = startIdx; i <= endIdx && i < pageLines.length; i++) {
      const isHeaderFooter =
        pageLines[i].y >= pageHeight - metrics.headerHeight ||
        pageLines[i].y <= metrics.footerHeight;
      if (isHeaderFooter) continue;
      if (pageLines[i].text.length <= 3) continue;
      if (
        pageLines[i].x + pageLines[i].lineWidth <= marginLeft ||
        pageLines[i].x >= pageWidth - marginLeft
      )
        continue;
      if (
        isHeaderFooter &&
        pageLines[i].x >= marginLeft + 20 &&
        pageLines[i].x + pageLines[i].lineWidth <= pageWidth - marginLeft - 20
      )
        continue;
      const isPageNumber =
        new RegExp(`page\\s+${pageNum}`, "i").test(pageLines[i].text) &&
        pageLines[i].text.length < 10;
      if (isPageNumber) continue;
      lines.push({
        ...pageLines[i],
        pageNumber: pageNum,
        lineIndex: i,
        pageWidth,
        pageHeight,
      });
    }
  }

  return lines;
}

// ============================================
// Format Detection
// ============================================

function detectReferenceFormat(lines: SectionLine[]): string {
  if (lines.length === 0) return "unknown";

  const sampleLines = lines
    .filter((l) => l.text.trim().length > 10)
    .slice(0, 50);
  if (sampleLines.length === 0) return "unknown";

  const formatCounts: Record<string, number> = {};
  for (const [name, pattern] of Object.entries(REFERENCE_FORMAT_PATTERNS)) {
    formatCounts[name] = sampleLines.filter((l) => pattern.test(l.text)).length;
  }

  const bestNumbered = Object.entries(formatCounts).sort(
    (a, b) => b[1] - a[1],
  )[0];

  // Be careful there is a threshold for minimal lines to match the pattern
  if (bestNumbered && bestNumbered[1] >= sampleLines.length * 0.1) {
    return bestNumbered[0];
  }

  const authorYearCount = sampleLines.filter((l) =>
    AUTHOR_YEAR_START_PATTERN.test(l.text),
  ).length;
  if (authorYearCount >= sampleLines.length * 0.15) return "author-year";

  if (detectHangingIndent(sampleLines)) return "hanging-indent";

  return "unknown";
}

function detectHangingIndent(lines: SectionLine[]): boolean {
  if (lines.length < 6) return false;

  let hangingPatterns = 0;
  let prevLineX: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (prevLineX !== null && line.x > prevLineX + line.fontSize * 0.5) {
      hangingPatterns++;
    }
    prevLineX = line.x;
  }

  return hangingPatterns >= 3;
}

// ============================================
// Structural Reference Extraction
// ============================================

function extractReferenceAnchors(
  lines: SectionLine[],
  format: string,
  textIndex: DocumentTextIndex,
): ReferenceAnchor[] {
  if (lines.length === 0) return [];
  if (format.startsWith("numbered-")) {
    return extractNumberedReferences(lines, format);
  }
  const metrics = textIndex.getDocumentMetrics();
  return extractStructuralReferences(lines, format, metrics);
}

function extractNumberedReferences(
  lines: SectionLine[],
  format: string,
): ReferenceAnchor[] {
  const pattern =
    REFERENCE_FORMAT_PATTERNS[format as keyof typeof REFERENCE_FORMAT_PATTERNS];
  if (!pattern) return [];

  const anchors: ReferenceAnchor[] = [];
  let currentLines: SectionLine[] = [];
  let currentIndex: RefIndex | null = null;
  let refCount = 0;

  for (const line of lines) {
    const match = line.text.match(pattern);

    if (match) {
      if (currentLines.length > 0) {
        anchors.push(createAnchor(currentLines, currentIndex, format));
        refCount++;
      }
      if (format === "numbered-abbr") {
        currentIndex = match[1];
      } else {
        currentIndex = parseInt(match[1], 10);
      }
      currentLines = [line];
    } else if (currentLines.length > 0) {
      currentLines.push(line);
    }
  }

  if (currentLines.length > 0) {
    anchors.push(createAnchor(currentLines, currentIndex, format));
  }

  return anchors;
}

function extractStructuralReferences(
  lines: SectionLine[],
  format: string,
  metrics: DocumentMetrics,
): ReferenceAnchor[] {
  if (lines.length === 0) return [];

  const baselineLineGap = computeSectionLineGap(lines);
  const typicalLineWidth = metrics.lineWidth;
  const layout = analyzeLayout(lines, typicalLineWidth);

  const anchors: ReferenceAnchor[] = [];
  let currentRef: { firstLineX: number | null; lines: SectionLine[] } = {
    firstLineX: null,
    lines: [],
  };
  let prevLine: SectionLine | null = null;
  let prevYDirection: number | null = null;
  let refIndex = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.text.trim().length <= 2) continue;

    let isNewReference = false;

    if (currentRef.lines.length === 0) {
      isNewReference = true;
    } else {
      if (prevYDirection === null && prevLine) {
        prevYDirection = Math.sign(line.y - prevLine.y);
      }
      const nextLineX = i < lines.length - 1 ? lines[i + 1].x : lines[i].x;

      const result = detectBoundary(
        line,
        prevLine,
        nextLineX,
        currentRef,
        prevYDirection,
        baselineLineGap,
        typicalLineWidth,
        format,
        layout,
      );
      isNewReference = result.isNewReference;

      if (!result.isBoundaryJump && result.yDirection !== 0) {
        prevYDirection = result.yDirection;
      } else if (result.isBoundaryJump) {
        prevYDirection = null;
      }
    }

    if (isNewReference && currentRef.lines.length > 0) {
      refIndex++;
      anchors.push(createAnchor(currentRef.lines, refIndex, format));
      currentRef = { firstLineX: null, lines: [] };
    }

    if (currentRef.firstLineX === null) {
      currentRef.firstLineX = line.x;
    }
    currentRef.lines.push(line);
    prevLine = line;
  }

  if (currentRef.lines.length > 0) {
    refIndex++;
    anchors.push(createAnchor(currentRef.lines, refIndex, format));
  }

  return anchors;
}

function detectBoundary(
  line: SectionLine,
  prevLine: SectionLine,
  nextLineX: number | null,
  currentRef: { firstLineX: number | null; lines: SectionLine[] },
  prevYDirection: number | null,
  baselineLineGap: number,
  typicalLineWidth: number,
  format: string,
  layout: { isJustified: boolean; usesIndentation: boolean },
): { isNewReference: boolean; yDirection: number; isBoundaryJump: boolean } {
  const { isJustified } = layout;
  const yDelta = line.y - prevLine.y;
  const yDirection = Math.sign(yDelta);
  const absYDelta = Math.abs(yDelta);

  const lineHeight = line.lineHeight || 10;
  const tolerance = lineHeight;
  const prevLineWidth = calculateLineWidth(prevLine);
  const isAfterShortLine = prevLineWidth < typicalLineWidth - tolerance * 2;

  const isIndented = line.x > currentRef.firstLineX + tolerance;
  const isAtFirstX = line.x <= currentRef.firstLineX + tolerance;
  const wasIndented = prevLine.x >= currentRef.firstLineX + tolerance;

  const isColumnBreak =
    prevYDirection !== null &&
    yDirection !== 0 &&
    yDirection !== prevYDirection &&
    absYDelta > baselineLineGap;

  const isPageBreak = line.pageNumber !== prevLine.pageNumber;
  const isBoundaryJump = isColumnBreak || isPageBreak;

  const isLargeGap = !isBoundaryJump && absYDelta > baselineLineGap * 1.3;

  let isNewReference = false;

  // console.log(
  //   line,
  //   isLargeGap,
  //   isIndented,
  //   wasIndented,
  //   isAtFirstX,
  //   isAfterShortLine,
  //   isJustified
  // );

  if (isLargeGap) {
    isNewReference = true;
  } else if (isBoundaryJump) {
    if (isAfterShortLine || Math.floor(nextLineX) - Math.floor(line.x) > 2) {
      isNewReference = true;
    }
  } else if (isAtFirstX && wasIndented) {
    if (isAfterShortLine) {
      isNewReference = true;
    } else if (format === "author-year") {
      isNewReference = AUTHOR_YEAR_START_PATTERN.test(line.text);
    } else {
      isNewReference = looksLikeReferenceStart(line.text);
    }
  } else if (isAfterShortLine) {
    if (isJustified) {
      isNewReference = true;
    } else if (format === "author-year") {
      isNewReference = AUTHOR_YEAR_START_PATTERN.test(line.text);
    } else {
      isNewReference = looksLikeReferenceStart(line.text);
    }
  } else if (isAtFirstX && !wasIndented) {
    if (isJustified) {
      isNewReference = false;
    } else if (format === "author-year") {
      isNewReference = AUTHOR_YEAR_START_PATTERN.test(line.text);
    } else {
      isNewReference = looksLikeReferenceStart(line.text);
    }
  }

  return { isNewReference, yDirection, isBoundaryJump };
}

function looksLikeReferenceStart(text: string): boolean {
  const trimmed = text.trim();
  if (/^\s*[\[\(]?\d+[\]\)\.]/.test(trimmed)) return true;
  if (/^\s*[\[\(]?[A-Z]*\+?\d+[\]\)\.]/.test(trimmed)) return true;
  if (/^[A-Z][a-zÀ-ÿ]+[,\.]/.test(trimmed)) return true;
  if (AUTHOR_YEAR_START_PATTERN.test(trimmed)) return true;

  return false;
}

function computeSectionLineGap(lines: SectionLine[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].pageNumber === lines[i - 1].pageNumber) {
      const gap = Math.abs(lines[i].y - lines[i - 1].y);
      const fontSize = lines[i].lineHeight;
      if (gap > 0 && gap < fontSize * 4) {
        gaps.push(gap);
      }
    }
  }
  const baselineLineGap = median(gaps);

  return baselineLineGap;
}

function analyzeLayout(
  lines: SectionLine[],
  typicalLineWidth: number,
): { isJustified: boolean; usesIndentation: boolean } {
  if (lines.length < 5) {
    return { isJustified: false, usesIndentation: false };
  }

  const substantialLines = lines.filter((l) => l.text.trim().length > 10);
  if (substantialLines.length < 5) {
    return { isJustified: false, usesIndentation: false };
  }

  // Justification detection
  const lineWidths = substantialLines.map((l) => calculateLineWidth(l));
  const columnWidth = percentile(lineWidths, 90);
  const medianHeight = median(substantialLines.map((l) => l.lineHeight || 10));
  const tolerance = medianHeight * 3;

  let nearFullCount = 0;
  let measuredCount = 0;
  for (const w of lineWidths) {
    if (w < columnWidth * 0.5) continue;
    measuredCount++;
    if (Math.abs(w - columnWidth) < tolerance) {
      nearFullCount++;
    }
  }
  const isJustified = measuredCount > 0 && nearFullCount / measuredCount >= 0.7;

  // Indentation detection
  const xPositions = substantialLines.map((l) => Math.round(l.x / 2) * 2);
  const xCounts: Record<number, number> = {};
  for (const x of xPositions) {
    xCounts[x] = (xCounts[x] || 0) + 1;
  }
  const modeX = Number(
    Object.entries(xCounts).sort((a, b) => b[1] - a[1])[0][0],
  );
  const indentedCount = substantialLines.filter(
    (l) => l.x > modeX + medianHeight,
  ).length;
  const usesIndentation =
    indentedCount >= 3 && indentedCount >= substantialLines.length * 0.1;

  return { isJustified, usesIndentation };
}

function calculateLineWidth(line: TextLine): number {
  if (line.items?.length > 0) {
    const minX = Math.min(...line.items.map((i) => i.x));
    const maxX = Math.max(...line.items.map((i) => i.x + i.width));
    return maxX - minX;
  }
  return line.text.length * (line.fontSize || 10) * 0.5;
}

function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

// ============================================
// Anchor Creation
// ============================================

function createAnchor(
  lines: SectionLine[],
  index: ReferenceAnchor["index"],
  format: string,
): ReferenceAnchor {
  const firstLine = lines[0];
  const firstLineHeight = firstLine.lineHeight / 2;
  const lastLine = lines[lines.length - 1];
  const lastLineHeight = lastLine.lineHeight / 2;
  const text = lines
    .map((l) => l.text)
    .join(" ")
    .trim();

  const lastItem = lastLine.items?.[lastLine.items.length - 1];
  const endX = lastItem ? lastItem.x + lastItem.width : lastLine.x + 200;

  const parsed = parseAuthorYear(text);

  return {
    id: `ref-${index}`,
    index,
    pageNumber: firstLine.pageNumber,
    startCoord: { x: firstLine.x, y: firstLine.y - firstLineHeight },
    endCoord: { x: endX, y: lastLine.y - lastLineHeight },
    formatHint: format,
    cachedText: text,
    year: parsed.year,
    authorSearchText: parsed.authorSearchText,
    hasMultipleAuthors: parsed.hasMultipleAuthors,
    pageRanges: buildPageRanges(lines),
  };
}

function buildPageRanges(
  lines: SectionLine[],
): ReferenceAnchor["pageRanges"] {
  const pageRanges = new Map<
    number,
    { pageNumber: number; rects: Rect[] }
  >();

  for (const line of lines) {
    if (!pageRanges.has(line.pageNumber)) {
      pageRanges.set(line.pageNumber, {
        pageNumber: line.pageNumber,
        rects: [],
      });
    }

    // PDF space, y up. An item's (and a line's) `y` is its top edge, so the
    // bottom is `y - height`.
    if (line.items?.length > 0) {
      const minX = Math.min(...line.items.map((i) => i.x));
      const maxX = Math.max(...line.items.map((i) => i.x + i.width));
      const minY = Math.min(...line.items.map((i) => i.y - i.height));
      const maxY = Math.max(...line.items.map((i) => i.y));

      pageRanges.get(line.pageNumber).rects.push({
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      });
    } else {
      const height = line.fontSize || 12;
      pageRanges.get(line.pageNumber).rects.push({
        x: line.x,
        y: line.y - height,
        width: 200,
        height,
      });
    }
  }

  return Array.from(pageRanges.values());
}

// ============================================
// Author/Year Parsing
// ============================================

function parseAuthorYear(text: string): {
  year: string | null;
  authorSearchText: string | null;
  hasMultipleAuthors: boolean;
} {
  if (!text) {
    return {
      year: null,
      authorSearchText: "",
      hasMultipleAuthors: false,
    };
  }

  const yearMatch = text.match(/\b((?:19|20)\d{2}[a-z]?)\b/);
  const year = yearMatch ? yearMatch[1] : null;

  const stripped = text
    .replace(/^[\[\(]?\d+[\]\)\.\s]*/, "")
    .slice(0, 40)
    .toLowerCase();

  const hasMultipleAuthors = /\bet\s+al\b|,.*,|\band\b|&/i.test(
    text.slice(0, 100),
  );

  return {
    year,
    authorSearchText: stripped,
    hasMultipleAuthors,
  };
}

// ============================================
// Anchor Lookup
// ============================================

export function findBoundingAnchors(
  anchors: ReferenceAnchor[],
  pageNumber: number,
  x: number,
  y: number,
): { current: ReferenceAnchor | null; next: ReferenceAnchor | null } {
  if (anchors.length === 0) return { current: null, next: null };
  let closest: ReferenceAnchor | null = null;
  let closestDist = Infinity;
  let closestIdx = -1;
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    if (anchor.pageNumber !== pageNumber) continue;
    const dist =
      Math.abs(anchor.startCoord.y - y) + Math.abs(anchor.startCoord.x - x);
    if (dist < closestDist) {
      closestDist = dist;
      closest = anchor;
      closestIdx = i;
    }
  }
  if (!closest) {
    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      const hasPageRange = anchor.pageRanges.some(
        (pr) => pr.pageNumber === pageNumber,
      );
      if (!hasPageRange) continue;
      const dist =
        Math.abs(anchor.startCoord.y - y) + Math.abs(anchor.startCoord.x - x);
      if (dist < closestDist) {
        closestDist = dist;
        closest = anchor;
        closestIdx = i;
      }
    }
  }

  return {
    current: closest,
    next: closestIdx >= 0 ? anchors[closestIdx + 1] || null : null,
  };
}

export function findReferenceByIndex(
  anchors: ReferenceAnchor[],
  index: RefIndex,
): ReferenceAnchor | null {
  return anchors.find((a) => a.index === index) || null;
}

// ============================================
// Citation Matching
// ============================================

export function matchCitationToReference(
  citationAuthor: string | null,
  citationYear: string | null,
  anchors: ReferenceAnchor[],
): ReferenceAnchor | null {
  if (!citationYear) return null;

  const yearMatches = anchors.filter((a) => a.year === citationYear);
  if (yearMatches.length === 0) return null;
  if (yearMatches.length === 1) return yearMatches[0];

  if (citationAuthor) {
    const authorClean = citationAuthor
      .replace(/\s*et\s+al\.?\s*/gi, "")
      .trim()
      .toLowerCase();

    if (authorClean.length > 1) {
      const authorMatch = yearMatches.find((a) =>
        a.authorSearchText.includes(authorClean),
      );
      if (authorMatch) return authorMatch;
    }
  }

  return yearMatches[0];
}
