import {
  COMMON_SECTION_NAMES,
  REFERENCE_SECTION_PATTERN,
  SECTION_NUMBER_STRIP,
} from "./lexicon.js";
import { normalizeHeadingText } from "./lexicon_i18n.js";
import { FontStyle } from "./text_index.js";
import type { DocumentTextIndex, TextLine } from "./text_index.js";

/** A node in the document outline tree. */
export interface OutlineItem {
  id: string;
  title: string;
  /** 0-based. */
  pageIndex: number;
  left: number;
  top: number;
  children: OutlineItem[];
}

/** What the metadata detector finds on the opening pages. */
export interface DocumentMetadata {
  title: string | null;
  lines: MetadataLine[] | null;
  abstractInfo: { pageIndex: number; top: number; left: number } | null;
}

/** A text line carrying the page it came from, as the metadata scan collects it. */
export interface MetadataLine extends TextLine {
  pageNum: number;
  pageHeight: number;
}

/** A line that might be a heading, plus everything needed to rank it. */
export interface HeadingCandidate {
  text: string;
  title: string;
  /** 1-based. */
  pageNumber: number;
  /** 0-based. */
  pageIndex: number;
  x: number;
  y: number;
  top: number;
  fontSize: number;
  lineHeight: number;
  fontStyle: number;
  numberPrefix: string | null;
  numberDepth: number;
  isNumbered: boolean;
}

/** A bookmark destination, once resolved to a page and a position. */
interface ResolvedDest {
  pageIndex: number;
  left: number;
  top: number;
}

const NUMBERED_SECTION_PATTERN =
  /^(\d+(?:\.\d+)*\.?|[A-Z](\.\d)?\.?|[IVXLCDM]+\.?)\s+\S/;
export const SECTION_NUMBER_EXTRACT =
  /^(\d+(?:\.\d+)*\.?|[A-Z](\.\d)?\.?|[IVXLCDM]+\.?)\s+/;

/**
 * Build document outline from the document's own bookmarks, falling back to
 * heuristic analysis of the text index.
 *
 * Bookmarks arrive already fetched: pulling them is the one PDFium call this
 * module used to make, and the model needs the same tree for its named
 * destinations, so it fetches once and hands the result down.
 *
 */
export function buildOutline({
  bookmarks,
  textIndex,
  allNamedDests,
  metadata,
}: {
  bookmarks: any[];
  textIndex: DocumentTextIndex;
  allNamedDests: Map<string, any>;
  metadata: DocumentMetadata;
}): OutlineItem[] {
  const nativeOutline = outlineFromBookmarks(bookmarks, allNamedDests);

  if (nativeOutline && nativeOutline.length > 0) {
    let result: OutlineItem[];
    if (nativeOutline.length === 1 && nativeOutline[0].children.length > 1) {
      console.log("[Outline]Use Embeded Outline's root");
      result = nativeOutline[0].children;
    } else if (
      nativeOutline.length === 1 &&
      nativeOutline[0].children.length <= 1
    ) {
      return buildHeuristicOutline(textIndex, metadata);
    } else {
      console.log("[Outline]Use Embeded Outlines");
      result = nativeOutline;
    }

    resolveCoords(result, textIndex);
    return result;
  }

  return buildHeuristicOutline(textIndex, metadata);
}

function outlineFromBookmarks(
  bookmarks: any[],
  allNamedDests: Map<string, any>,
): OutlineItem[] {
  if (!bookmarks?.length) return [];

  try {
    if (bookmarks.length === 1 && bookmarks[0].children) {
      return processBookmarks(bookmarks[0].children, allNamedDests);
    }

    return processBookmarks(bookmarks, allNamedDests);
  } catch (error) {
    console.warn("[Outline] Error processing PDF bookmarks:", error);
    return [];
  }
}

function processBookmarks(
  bookmarks: any[],
  allNamedDests: Map<string, any>,
): OutlineItem[] {
  const result: OutlineItem[] = [];

  for (const bookmark of bookmarks) {
    const dest = resolveBookmarkDestination(bookmark, allNamedDests);

    result.push({
      id: crypto.randomUUID(),
      title: bookmark.title || "Untitled",
      pageIndex: dest?.pageIndex ?? 0,
      left: dest?.left ?? 0,
      top: dest?.top ?? 0,
      children: bookmark.children?.length
        ? processBookmarks(bookmark.children, allNamedDests)
        : [],
    });
  }

  return result;
}

/** A named destination, resolved to a page and a position on it. */
export interface NamedDestination {
  pageIndex: number;
  left: number;
  top: number;
  zoom: number | null;
}

/**
 * Index every bookmark destination in the tree by name, for the bookmarks whose
 * own target is a string rather than an inline destination.
 *
 * Titles are the names — that is what PDF writers put in the name tree — with a
 * positional fallback for the untitled ones so two of them cannot collide.
 *
 * A bookmark whose action carries no view array is skipped rather than throwing,
 * which is the one behavioural difference from the model code this replaced:
 * that version abandoned the rest of the tree on the first malformed entry.
 */
export function collectNamedDestinations(
  bookmarks: any[],
): Map<string, NamedDestination> {
  const dests = new Map<string, NamedDestination>();

  const walk = (items: any[], prefix: string) => {
    if (!items || !Array.isArray(items)) return;

    for (let i = 0; i < items.length; i++) {
      const bookmark = items[i];

      const destination = bookmark.target?.action?.destination;
      if (bookmark.target?.type === "action" && destination?.view) {
        dests.set(bookmark.title || `${prefix}bookmark_${i}`, {
          pageIndex: destination.pageIndex ?? 0,
          left: destination.view[0] ?? 0,
          top: destination.view[1] ?? 0,
          zoom: destination.zoom?.mode ?? null,
        });
      }

      if (bookmark.children?.length > 0) {
        walk(bookmark.children, `${prefix}${i}_`);
      }
    }
  };

  walk(bookmarks, "");
  return dests;
}

function resolveBookmarkDestination(
  bookmark: any,
  allNamedDests: Map<string, any>,
): ResolvedDest | null {
  let dest = null;
  if (bookmark.target?.type === "action") {
    dest = bookmark.target.action.destination;
  } else if (bookmark.target?.type === "destination") {
    dest = bookmark.target.destination;
  }
  if (!dest) return null;

  if (dest && typeof dest === "object") {
    return {
      pageIndex: dest.pageIndex ?? 0,
      left: dest.view[0] ?? 0,
      top: dest.view[1] ?? 0,
    };
  }

  if (typeof dest === "string" && allNamedDests) {
    const resolved = allNamedDests.get(bookmark.dest);
    if (resolved) {
      return {
        pageIndex: resolved.pageIndex ?? 0,
        left: resolved.left ?? 0,
        top: resolved.top ?? 0,
      };
    }
  }

  return null;
}

// ============================================
// Bookmark Coordinate Resolution
// ============================================

function resolveCoords(outline: OutlineItem[], textIndex: DocumentTextIndex) {
  if (!textIndex) return;

  const { lineHeight: bodyLineHeight } = textIndex.getDocumentData();

  const unresolved: OutlineItem[] = [];
  const walk = (items: OutlineItem[]) => {
    for (const item of items) {
      if (item.left === 0 && item.top === 0) {
        unresolved.push(item);
      }
      if (item.children?.length) walk(item.children);
    }
  };
  walk(outline);

  if (unresolved.length === 0) return;
  console.log(
    `[Outline] Resolving ${unresolved.length} bookmark(s) with empty coordinates`,
  );

  const entries = unresolved.map((item) => ({
    item,
    textKey: normalizeForMatch(item.title),
    words: normalizeForMatch(item.title).split(" ").filter(Boolean),
    appLetter: extractAppendixLetter(item.title),
    resolved: false,
  }));

  const allLines: Array<{ line: TextLine; pageNum: number }> = [];
  const numPages = textIndex.getPageCount();
  for (let p = 1; p <= numPages; p++) {
    const pageData = textIndex.getPageData(p);
    if (!pageData?.lines) continue;
    for (const line of pageData.lines) {
      if (!line.text || line.text.length < 2) continue;
      allLines.push({ line, pageNum: p });
    }
  }

  let scanStart = 0;

  for (const entry of entries) {
    for (let i = scanStart; i < allLines.length; i++) {
      const { line, pageNum } = allLines[i];
      const lineText = line.text.trim();
      const lineKey = normalizeForMatch(lineText);
      const lineWords = lineKey.split(" ").filter(Boolean);

      const matchResult = matchEntry(
        entry,
        lineText,
        lineKey,
        lineWords,
        line,
        bodyLineHeight,
      );

      if (matchResult.matched) {
        entry.item.pageIndex = pageNum - 1;
        entry.item.left = line.x || 0;
        entry.item.top = line.y || 0;
        entry.resolved = true;
        scanStart = i; // next entry starts from this line onward
        // console.log(
        //   `[Outline] Resolved "${entry.item.title}" → page ${pageNum}, y=${line.y}` +
        //   (matchResult.fuzzy ? " (fuzzy)" : "") +
        //   (matchResult.headingLike ? " [heading-like]" : ""),
        // );
        break;
      }
    }
  }

  const remaining = entries.filter((e) => !e.resolved);
  if (remaining.length > 0) {
    console.warn(
      `[Outline] Could not resolve ${remaining.length} bookmark(s):`,
      remaining.map((e) => e.item.title),
    );
  }
}

function matchEntry(
  entry: {
    item: OutlineItem;
    textKey: string;
    words: string[];
    appLetter: string | null;
    resolved: boolean;
  },
  lineText: string,
  lineKey: string,
  lineWords: string[],
  line: TextLine,
  bodyLineHeight: number,
): { matched: boolean; fuzzy: boolean; headingLike: boolean } {
  const result = { matched: false, fuzzy: false, headingLike: false };
  const lineHeight = line.lineHeight || 0;
  const fontStyle = line.items?.[0]?.fontStyle ?? FontStyle.REGULAR;
  const isHeadingLike =
    lineHeight > bodyLineHeight * 1.2 ||
    fontStyle === FontStyle.BOLD ||
    fontStyle === FontStyle.BOLD_ITALIC;
  result.headingLike = isHeadingLike;

  if (entry.appLetter) {
    const letterRe = new RegExp(`^${entry.appLetter}\\.\\s`, "i");
    const appendixRe = new RegExp(`\\bappendix\\s+${entry.appLetter}\\b`, "i");
    if (letterRe.test(lineText) || appendixRe.test(lineText)) {
      result.matched = true;
      return result;
    }
  }

  if (entry.textKey && lineKey && entry.textKey === lineKey) {
    result.matched = true;
    return result;
  }

  if (
    entry.textKey.length > 25 &&
    entry.words.length >= 3 &&
    lineWords.length >= 2
  ) {
    const overlap = countWordOverlap(entry.words, lineWords);
    const overlapRatio =
      overlap / Math.max(entry.words.length, lineWords.length);

    if (overlapRatio >= 0.4) {
      if (isHeadingLike) {
        result.matched = true;
        result.fuzzy = true;
        return result;
      }
      if (overlapRatio >= 0.85) {
        result.matched = true;
        result.fuzzy = true;
        return result;
      }
    }
  }

  return result;
}

/**
 * Count the number of shared words between two word arrays.
 * Uses a Set for O(n+m) comparison.
 */
function countWordOverlap(wordsA: string[], wordsB: string[]): number {
  const setB = new Set(wordsB);
  let count = 0;
  for (const word of wordsA) {
    if (setB.has(word)) count++;
  }
  return count;
}

/**
 * Normalize title text for matching: strip section numbers,
 * "appendix" prefix, punctuation, and lowercase.
 */
function normalizeForMatch(text: string): string {
  return text
    .replace(SECTION_NUMBER_STRIP, "")
    .replace(/^appendix\s*/i, "")
    .replace(/[^a-z0-9\s]/gi, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * Extract appendix letter from a title if it is an appendix heading.
 * Returns uppercase letter or null.
 */
function extractAppendixLetter(title: string): string | null {
  // Explicit: "Appendix A", "Appendix A: Proofs"
  const explicit = title.match(/appendix\s+([A-Z])/i);
  if (explicit) return explicit[1].toUpperCase();

  // Implicit: title prefix is a single letter ("A.", "B.")
  const prefixMatch = title.match(SECTION_NUMBER_EXTRACT);
  if (prefixMatch) {
    const raw = prefixMatch[1].replace(/\.$/, "").trim();
    if (/^[A-Z]$/i.test(raw)) return raw.toUpperCase();
  }

  return null;
}

// ============================================
// Heuristic Outline Building
// ============================================

function buildHeuristicOutline(
  textIndex: DocumentTextIndex,
  titleInfo: DocumentMetadata,
): OutlineItem[] {
  if (!textIndex) return [];

  const candidates = collectHeadingCandidates(textIndex, titleInfo);
  if (candidates.length === 0) return [];

  const leveledCandidates = assignHeadingLevels(candidates);
  const outline = buildOutlineTree(leveledCandidates);

  console.log("[Outline] Built heuristically Parsed Tree");
  return purgeReferenceChildren(outline);
}

function collectHeadingCandidates(
  textIndex: DocumentTextIndex,
  titleInfo: DocumentMetadata,
): HeadingCandidate[] {
  const candidates: HeadingCandidate[] = [];
  const {
    fontSize: bodyFontSize,
    fontStyle: bodyFontStyle,
    lineHeight: bodyLineHeight,
    lineWidth: bodyLineWidth,
    headerHeight: headerHeight,
    footerHeight: footerHeight,
    pageData,
  } = textIndex.getDocumentData();

  let abstractLine = titleInfo.abstractInfo?.top || null;
  let startPage = titleInfo.abstractInfo?.pageIndex + 1 || 1;
  const titleLast = titleInfo.lines?.at(-1);

  const titleLine = titleLast
    ? Math.floor(titleLast.y) - 3 * titleLast.lineHeight
    : 0;
  const titlePage = titleLast ? titleLast.pageNum : 1;

  for (const [pageNum, data] of pageData) {
    if (pageNum < startPage) continue;
    const { lines, pageHeight, pageWidth } = data;
    const pageData = { pageHeight, pageWidth };
    const headerThreshold = pageHeight - headerHeight;

    const skipThresholdY =
      titleLine != 0
        ? titleLine
        : abstractLine
          ? abstractLine
          : headerThreshold;
    startPage = titlePage ? titlePage : startPage;

    for (const line of lines) {
      if (pageNum <= startPage && line.y > skipThresholdY) continue;
      if (
        pageNum > startPage &&
        (line.y > headerThreshold || line.y < footerHeight)
      )
        continue;

      const candidate = analyzeLineAsHeading(
        line,
        pageNum,
        bodyFontSize,
        bodyLineHeight,
        bodyLineWidth,
        pageHeight - headerHeight,
        footerHeight,
      );
      if (candidate) candidates.push(candidate);
    }
  }

  return candidates;
}

function isCommonSectionName(text: string): boolean {
  if (!text || text.length < 2 || !/^[A-Z]/.test(text)) return false;

  const stripped = text.replace(SECTION_NUMBER_STRIP, "").trim().toLowerCase();
  if (stripped.length < 2) return false;
  if (COMMON_SECTION_NAMES.has(stripped)) return true;

  return false;
}

function analyzeLineAsHeading(
  line: TextLine,
  pageNum: number,
  bodyFontSize: number,
  bodyLineHeight: number,
  bodyLineWidth: number,
  headerHeight: number,
  footerHeight: number,
): HeadingCandidate | null {
  const text = line.text?.trim();
  if (!text || text.length < 5 || text.length > 100) return null;
  if (line.lineHeight > 40) return null;

  const isNumbered = NUMBERED_SECTION_PATTERN.test(text);
  let numberPrefix: string | null = null;
  let numberDepth = 0;

  const weirdPosition = line.y < footerHeight || line.y > headerHeight;
  const isTabFig = /^(tab|fig|sec|keywords)/.test(text.toLowerCase());
  if (weirdPosition || isTabFig) return null;

  if (isNumbered) {
    const match = text.match(SECTION_NUMBER_EXTRACT);
    if (match) {
      numberPrefix = match[1].replace(/\s+$/, "");
      numberDepth = calculateNumberDepth(numberPrefix);
    }
  }
  const lineHeight = line.lineHeight || 0;
  const fontSize = line.items[0].fontSize ?? 0;
  const fontStyle = line.items[0].fontStyle ?? FontStyle.REGULAR;

  const isSmallerFont =
    // This is used for ruling out footnotes so we add a 0.5 offset here.
    Math.floor(lineHeight * 100) + 50 < Math.floor(bodyLineHeight * 100);
  const isLargerFont = lineHeight > bodyLineHeight * 1.4;
  const isStyled =
    fontStyle === FontStyle.BOLD || fontStyle === FontStyle.BOLD_ITALIC;

  const isShortLine = line.lineWidth < bodyLineWidth;
  const isAllCapital = line.text === line.text.toUpperCase();

  if (isNumbered) {
    const strippedText = text
      .replace(SECTION_NUMBER_STRIP, "")
      .replace(/\s+/g, "")
      .trim();
    if (!/[A-Z]/.test(strippedText[0])) return null;
    // if (!isShortLine) return null;
    if (!isStyled && !isAllCapital) return null;
    if (isSmallerFont) return null;
  }

  const isNonNumberedHeading =
    !isNumbered && isLargerFont && isStyled && isShortLine && text.length < 80;
  const isTitleCaseHeading =
    !isNumbered &&
    !isSmallerFont &&
    isShortLine &&
    isStyled &&
    isTitleCase(line.items[0]?.str || text);
  const isCommonSectionHeading = isShortLine && isCommonSectionName(text);

  if (
    !isNumbered &&
    !isNonNumberedHeading &&
    !isTitleCaseHeading &&
    !isCommonSectionHeading
  ) {
    return null;
  }

  let title = "";
  if (!isNumbered && isTitleCaseHeading) {
    title = line.items[0]?.str || text;
  } else if (isNumbered) {
    title = text.replace(SECTION_NUMBER_EXTRACT, "").trim() || text;
  } else {
    title = text;
  }

  if (title.length < 2) return null;

  return {
    text,
    title: numberPrefix ? `${numberPrefix} ${title}` : title,
    pageNumber: pageNum,
    pageIndex: pageNum - 1,
    x: line.x || 0,
    y: line.y || 0,
    top: line.originalY + lineHeight || line.y || 0,
    fontSize: line.fontSize,
    lineHeight: lineHeight,
    fontStyle,
    numberPrefix,
    numberDepth,
    isNumbered,
  };
}

function calculateNumberDepth(prefix: string | null): number {
  if (!prefix) return 0;
  const dotCount = (prefix.match(/\./g) || []).length;
  if (dotCount === 0) return 1;
  return prefix.replace(/\.$/, "").split(".").length;
}

function isTitleCase(text: string): boolean {
  if (!text || text.length < 5) return false;
  const words = text.split(/[\s .]+/);
  if (words.length < 2) return false;
  const upperWords = words.filter((w) => w.length > 0 && /^[A-Z]/.test(w));
  return upperWords.length >= words.length * 0.6;
}

function assignHeadingLevels(
  candidates: HeadingCandidate[],
): Array<HeadingCandidate & { level: number }> {
  if (candidates.length === 0) return [];

  // Phase 1: Collect all line heights and cluster into tiers
  const allSizes = candidates.map((c) => Math.round(c.fontSize * 10) / 10);
  const uniqueHeights = [...new Set(allSizes)].sort((a, b) => b - a);
  const tiers = clusterSizes(uniqueHeights);

  // Phase 2: For each tier, compute depth offsets for numbered candidates
  /** tierIndex -> minimum numberDepth in that tier. */
  const tierMinDepths = new Map<number, number>();
  for (const c of candidates) {
    if (!c.isNumbered || !c.numberDepth) continue;
    const h = Math.round(c.fontSize * 10) / 10;
    const tier = tiers.get(h) ?? 1;
    const current = tierMinDepths.get(tier);
    if (current === undefined || c.numberDepth < current) {
      tierMinDepths.set(tier, c.numberDepth);
    }
  }

  // Phase 3: Compute max possible offset across all tiers so we can
  // space tiers apart enough to avoid collisions
  const tierMaxOffsets = new Map(); // tierIndex -> max offset within tier
  for (const c of candidates) {
    if (!c.isNumbered || !c.numberDepth) continue;
    const h = Math.round(c.fontSize * 10) / 10;
    const tier = tiers.get(h) ?? 1;
    const minDepth = tierMinDepths.get(tier) ?? 1;
    const offset = c.numberDepth - minDepth;
    const current = tierMaxOffsets.get(tier) ?? 0;
    if (offset > current) tierMaxOffsets.set(tier, offset);
  }

  // Build a map from raw tier index to spaced-out base level
  // Each tier needs enough room for its depth offsets before the next tier starts
  const tierBaseLevels = new Map(); // tierIndex -> actual base level
  const tierCount = Math.max(...tiers.values(), 0);
  let currentLevel = 1;
  for (let t = 1; t <= tierCount; t++) {
    tierBaseLevels.set(t, currentLevel);
    const maxOffset = tierMaxOffsets.get(t) ?? 0;
    currentLevel += 1 + maxOffset; // reserve space for sub-levels
  }

  // Phase 4: Assign final level to each candidate
  return candidates.map((c) => {
    const h = Math.round(c.fontSize * 10) / 10;
    const tier = tiers.get(h) ?? 1;
    const baseLevel = tierBaseLevels.get(tier) ?? 1;

    let level = baseLevel;
    if (c.isNumbered && c.numberDepth > 0) {
      const minDepth = tierMinDepths.get(tier) ?? 1;
      level = baseLevel + (c.numberDepth - minDepth);
    }

    return { ...c, level };
  });
}

/**
 * Cluster nearby font sizes into tiers.
 *
 * @param sortedSizes unique sizes sorted descending
 * @returns map from rounded size to tier index (1-based)
 */
function clusterSizes(sortedSizes: number[]): Map<number, number> {
  if (sortedSizes.length === 0) return new Map();

  const RELATIVE_THRESHOLD = 0.1;
  const sizeToTier = new Map<number, number>();
  let tierIndex = 1;
  let clusterAnchor = sortedSizes[0];

  sizeToTier.set(sortedSizes[0], tierIndex);

  for (let i = 1; i < sortedSizes.length; i++) {
    const size = sortedSizes[i];
    // Compare relative to the cluster anchor (the largest size in current cluster)
    const relativeDiff =
      clusterAnchor > 0 ? (clusterAnchor - size) / clusterAnchor : 1;

    if (relativeDiff > RELATIVE_THRESHOLD) {
      tierIndex++;
      clusterAnchor = size;
    }
    sizeToTier.set(size, tierIndex);
  }

  return sizeToTier;
}

export const ROMAN_NUMERAL_MAP = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
  XI: 11,
  XII: 12,
  XIII: 13,
  XIV: 14,
  XV: 15,
  XVI: 16,
  XVII: 17,
  XVIII: 18,
  XIX: 19,
  XX: 20,
  XXI: 21,
  XXII: 22,
  XXIII: 23,
  XXIV: 24,
  XXV: 25,
};

export function parseRomanNumeral(str: string): number | null {
  const upper = str.toUpperCase() as keyof typeof ROMAN_NUMERAL_MAP;
  if (ROMAN_NUMERAL_MAP[upper] !== undefined) {
    return ROMAN_NUMERAL_MAP[upper];
  }
  return null;
}

function parseLetter(str: string): number | null {
  if (/^[A-Z]$/i.test(str)) {
    return str.toUpperCase().charCodeAt(0) - 64;
  }
  return null;
}

function parsePrefix(prefix: string | null): number[] {
  if (!prefix) return [];

  const cleaned = prefix.replace(/\.$/, "").trim();
  if (!cleaned) return [];

  const parts = cleaned.split(".");
  const components: number[] = [];

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    const asNumber = parseInt(trimmed, 10);
    if (!isNaN(asNumber)) {
      components.push(asNumber);
      continue;
    }

    const asRoman = parseRomanNumeral(trimmed);
    if (asRoman !== null) {
      components.push(asRoman);
      continue;
    }

    const asLetter = parseLetter(trimmed);
    if (asLetter !== null) {
      components.push(asLetter);
      continue;
    }

    components.push(0);
  }

  return components;
}

function isPrefixCompatible(
  parentComponents: number[],
  childComponents: number[],
): boolean {
  if (childComponents.length <= parentComponents.length) {
    return false;
  }

  for (let i = 0; i < parentComponents.length; i++) {
    if (childComponents[i] !== parentComponents[i]) {
      return false;
    }
  }

  return true;
}

/** Build tree structure from flat leveled candidates. */
function buildOutlineTree(
  candidates: Array<HeadingCandidate & { level: number }>,
): OutlineItem[] {
  if (candidates.length === 0) return [];

  const filtered = candidates.filter((c) => {
    if (!c.numberPrefix) return true;
    const components = parsePrefix(c.numberPrefix);
    // A leading component this large is a year or an equation number that got
    // mistaken for a section prefix, not a real section.
    if (components.length > 0 && components[0] >= 500) return false;
    return true;
  });

  // Same-page candidates keep the reading order collectHeadingCandidates gave
  // them, so the tie case must be 0 — returning a truthy non-zero here made the
  // comparator inconsistent and let same-page headings reorder arbitrarily.
  const sorted = [...filtered].sort((a, b) =>
    a.pageIndex !== b.pageIndex ? a.pageIndex - b.pageIndex : 0,
  );

  const root: { children: OutlineItem[] } = { children: [] };
  const stack: Array<{
    node: { children: OutlineItem[] };
    level: number;
    components: number[];
  }> = [{ node: root, level: 0, components: [] }];
  const seenTopLevel = new Set<number>();

  for (const candidate of sorted) {
    const childComponents = parsePrefix(candidate.numberPrefix);

    const item: OutlineItem = {
      id: crypto.randomUUID(),
      title: candidate.title,
      pageIndex: candidate.pageIndex,
      left: candidate.x,
      top: candidate.y,
      children: [],
    };

    while (stack.length > 1) {
      const parent = stack[stack.length - 1];

      if (parent.level >= candidate.level) {
        stack.pop();
        continue;
      }

      if (childComponents.length > 0 && parent.components.length > 0) {
        if (!isPrefixCompatible(parent.components, childComponents)) {
          stack.pop();
          continue;
        }
      }

      break;
    }

    if (childComponents.length > 1 && stack.length === 1) {
      continue;
    }

    if (childComponents.length === 1 && stack.length === 1) {
      const topNum = childComponents[0];
      if (seenTopLevel.size > 0) {
        const maxSeen = Math.max(...seenTopLevel);
        if (topNum > maxSeen + 5) {
          continue;
        }
      }
      seenTopLevel.add(topNum);
    }

    stack[stack.length - 1].node.children.push(item);
    stack.push({
      node: item,
      level: candidate.level,
      components: childComponents,
    });
  }

  return root.children;
}

function purgeReferenceChildren(outline: OutlineItem[]): OutlineItem[] {
  function processNode(node: OutlineItem) {
    const titleToCheck = normalizeHeadingText(
      node.title.replace(SECTION_NUMBER_STRIP, "").trim(),
    ).toLowerCase();
    if (REFERENCE_SECTION_PATTERN.test(titleToCheck)) {
      node.children = [];
      return;
    }
    for (const child of node.children) {
      processNode(child);
    }
  }

  for (const item of outline) {
    processNode(item);
  }

  return outline;
}

/**
 * Detect document title and abstract from first pages
 *
 */
export function detectDocumentMetadata(
  textIndex: DocumentTextIndex,
): DocumentMetadata {
  if (!textIndex) return { title: null, lines: null, abstractInfo: null };

  const result: DocumentMetadata = {
    title: null,
    lines: null,
    abstractInfo: null,
  };
  const pagesToScan = Math.min(3, textIndex.getPageCount?.() || 2);
  const allLines: MetadataLine[] = [];
  const allFontSizes: number[] = [];

  for (let pageNum = 1; pageNum <= pagesToScan; pageNum++) {
    const data = textIndex.getPageData?.(pageNum);
    if (!data) continue;

    for (const line of data.lines) {
      if (!line.text || line.text.trim().length < 2) continue;
      if (line.text.startsWith("arXiv:")) continue;

      allLines.push({ ...line, pageNum, pageHeight: data.pageHeight });
      if (line.fontSize > 0) allFontSizes.push(line.fontSize);
    }
  }

  if (allLines.length === 0) return result;

  const bodyFontSize = findMostCommonFontSize(allFontSizes);
  Object.assign(result, detectTitle(allLines, bodyFontSize));
  result.abstractInfo = detectAbstract(allLines, bodyFontSize);

  return result;
}

function findMostCommonFontSize(fontSizes: number[]): number {
  const rounded = fontSizes.map((s) => Math.round(s * 10) / 10);
  const counts = new Map<number, number>();
  for (const size of rounded) {
    counts.set(size, (counts.get(size) || 0) + 1);
  }
  let maxCount = 0;
  let mostCommon = 10;
  for (const [size, count] of counts) {
    if (count > maxCount) {
      maxCount = count;
      mostCommon = size;
    }
  }
  return mostCommon;
}

function detectTitle(
  allLines: MetadataLine[],
  bodyFontSize: number,
): { title: string | null; lines: MetadataLine[] } | null {
  const page1Lines = allLines.filter((line) => line.pageNum === 1);
  if (page1Lines.length === 0) return null;

  const pageHeight = page1Lines[0]?.pageHeight || 792;
  const topThreshold = pageHeight * 0.3;
  const titleCandidates = page1Lines.filter(
    (line) => line.originalY < topThreshold,
  );
  if (titleCandidates.length === 0) return null;

  const largeFontThreshold = bodyFontSize * 1.1;
  const largeFontLines = titleCandidates.filter(
    (line) => line.fontSize >= largeFontThreshold,
  );

  if (largeFontLines.length === 0) {
    const sortedBySize = [...titleCandidates].sort(
      (a, b) => (b.fontSize || 0) - (a.fontSize || 0),
    );
    if (sortedBySize.length > 0 && sortedBySize[0].fontSize > bodyFontSize) {
      // Must be the same shape as every other return: `detectDocumentMetadata`
      // Object.assign()s this, and a bare string would spread as character
      // indices and leave `title` null.
      return {
        title: cleanTitleText(sortedBySize[0].text),
        lines: [sortedBySize[0]],
      };
    }
    return null;
  }

  largeFontLines.sort((a, b) => {
    const posDiff = a.originalY - b.originalY;
    if (Math.abs(posDiff) > 5) return posDiff;
    return (b.lineHeight || 0) - (a.lineHeight || 0);
  });

  const maxFontSize = Math.max(...largeFontLines.map((l) => l.lineHeight || 0));
  const titleLines: MetadataLine[] = [];
  let foundTitleBlock = false;

  for (const line of largeFontLines) {
    const isMaxFont = Math.abs(line.lineHeight - maxFontSize) < 0.5;
    if (isMaxFont) {
      if (/^\d+\.?\s*$/.test(line.text.trim())) continue;
      const lowerText = line.text.toLowerCase().trim();
      if (
        lowerText === "abstract" ||
        lowerText === "introduction" ||
        lowerText.startsWith("chapter ")
      ) {
        continue;
      }
      titleLines.push(line);
      foundTitleBlock = true;
    } else if (foundTitleBlock) {
      break;
    }
  }

  if (titleLines.length === 0) return null;
  titleLines.sort((a, b) => a.originalY - b.originalY);

  let title = "";
  for (let i = 0; i < titleLines.length; i++) {
    const text = titleLines[i].text.trim();
    if (i === 0) {
      title = text;
    } else if (title.endsWith("-")) {
      title = title.slice(0, -1) + text;
    } else {
      title += " " + text;
    }
  }

  return { title: cleanTitleText(title), lines: titleLines };
}

function cleanTitleText(text: string): string | null {
  if (!text) return null;
  let cleaned = text
    .trim()
    .replace(/\*+$/, "")
    .trim()
    .replace(/^(title:\s*)/i, "")
    .trim();
  if (cleaned.length < 5 || !/[a-zA-Z]{3,}/.test(cleaned)) return null;
  return cleaned;
}

function detectAbstract(
  allLines: MetadataLine[],
  bodyFontSize: number,
): DocumentMetadata["abstractInfo"] {
  for (const line of allLines) {
    const text = line.text?.trim() || "";
    const stripped = text.replace(SECTION_NUMBER_STRIP, "").trim();
    const lowerStripped = stripped.toLowerCase();

    if (
      lowerStripped === "abstract" ||
      lowerStripped === "abstract:" ||
      lowerStripped === "abstract." ||
      /^abstract\s*[-–]\s*/i.test(stripped)
    ) {
      for (const item of line.items) {
        const isLarger = item.fontSize > bodyFontSize * 1.05;
        const isStyled = item.fontStyle !== FontStyle.REGULAR;

        if (isLarger || isStyled || lowerStripped === "abstract") {
          return {
            pageIndex: line.pageNum - 1,
            top: line.y || 0,
            left: line.x || 0,
          };
        }
      }
    }
  }
  return null;
}
