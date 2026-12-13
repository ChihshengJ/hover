/**
 * Text selection geometry for one page: lines, hit-testing, word and line
 * ranges, highlight rects and copy text, all from `PageCharLayout`.
 *
 * Pure, with no DOM: everything is in points of the displayed page with a
 * top-left origin, and every position is a PDFium char index. A *caret* is a
 * boundary between characters, 0..n; a range is [start, end) in carets.
 *
 * See docs/text_selection.md.
 */

/** A run of characters on one visual line. Lines tile the page: [0, n). */
export interface SelectionLine {
  /** First char index, inclusive. */
  start: number;
  /** Last char index, exclusive; includes trailing generated spaces and breaks. */
  end: number;
  /** First and last char in [start, end) with a box; -1 when there is none. */
  firstBoxed: number;
  lastBoxed: number;
  /** Union of the boxes, in points. */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PageGeometry {
  layout: PageCharLayout;
  lines: SelectionLine[];
  /** Char index → index into `lines`. */
  lineOf: Int32Array;
}

/** Where a point lands: the caret it puts down, and the char it is over. */
export interface CaretHit {
  caret: number;
  char: number;
}

/**
 * How far past a line's right edge, in multiples of the char's height, a char
 * may start and still join it. Word spaces in justified text stay well
 * inside; a column gutter or a table's next cell is past it.
 */
const MAX_JOIN_GAP = 3;

/**
 * How much of the smaller band a char must share with a line to join it. Low
 * enough for a superscript's raised band; adjacent lines' loose boxes overlap
 * far less, if at all.
 */
const MIN_BAND_OVERLAP = 0.3;

const geometryCache = new WeakMap<PageCharLayout, PageGeometry>();

/** Lines and the char → line map for a layout, built once per layout. */
export function pageGeometry(layout: PageCharLayout): PageGeometry {
  let geometry = geometryCache.get(layout);
  if (!geometry) {
    geometry = buildPageGeometry(layout);
    geometryCache.set(layout, geometry);
  }
  return geometry;
}

function hasBox(boxes: Float32Array, i: number): boolean {
  return !Number.isNaN(boxes[i * 4]);
}

/**
 * Group chars into lines, in PDFium's order.
 *
 * A boxed char joins the open line when it shares enough of the line's band
 * (MIN_BAND_OVERLAP) and sits within MAX_JOIN_GAP of it horizontally; otherwise it opens a new
 * line. A char with no box (a generated space or break) joins whatever line
 * is open, and a generated "\n" closes it.
 */
export function buildPageGeometry(layout: PageCharLayout): PageGeometry {
  const { chars, boxes } = layout;
  const n = chars.length;
  const lines: SelectionLine[] = [];
  const lineOf = new Int32Array(n);
  let open: SelectionLine | null = null;
  let last: SelectionLine | null = null;

  for (let i = 0; i < n; i++) {
    if (!hasBox(boxes, i)) {
      if (last) {
        last.end = i + 1;
      } else {
        // Before the first boxed char: the first line will start at 0.
        last = {
          start: 0,
          end: i + 1,
          firstBoxed: -1,
          lastBoxed: -1,
          left: Infinity,
          top: Infinity,
          right: -Infinity,
          bottom: -Infinity,
        };
        lines.push(last);
        open = last;
      }
      if (chars[i] === "\n") open = null;
      continue;
    }

    const l = boxes[i * 4];
    const t = boxes[i * 4 + 1];
    const r = boxes[i * 4 + 2];
    const b = boxes[i * 4 + 3];

    // An open line with no box yet is the leading box-less run, and
    // joinsLine takes any char into it.
    if (!open || !joinsLine(open, l, t, r, b)) {
      open = {
        start: last ? last.end : 0,
        end: i,
        firstBoxed: -1,
        lastBoxed: -1,
        left: Infinity,
        top: Infinity,
        right: -Infinity,
        bottom: -Infinity,
      };
      lines.push(open);
    }
    if (open.firstBoxed === -1) open.firstBoxed = i;
    open.lastBoxed = i;
    open.end = i + 1;
    open.left = Math.min(open.left, l);
    open.top = Math.min(open.top, t);
    open.right = Math.max(open.right, r);
    open.bottom = Math.max(open.bottom, b);
    last = open;
  }

  for (let k = 0; k < lines.length; k++) {
    for (let i = lines[k].start; i < lines[k].end; i++) lineOf[i] = k;
  }
  return { layout, lines, lineOf };
}

function joinsLine(
  line: SelectionLine,
  l: number,
  t: number,
  r: number,
  b: number,
): boolean {
  if (line.firstBoxed === -1) return true;
  const height = b - t;
  const overlap = Math.min(line.bottom, b) - Math.max(line.top, t);
  if (overlap < MIN_BAND_OVERLAP * Math.min(height, line.bottom - line.top)) {
    return false;
  }
  const gap = Math.max(0, l - line.right, line.left - r);
  return gap <= MAX_JOIN_GAP * height;
}

/** How far `v` lies outside [lo, hi]; 0 inside. */
function outside(v: number, lo: number, hi: number): number {
  return Math.max(0, lo - v, v - hi);
}

/**
 * The line a point belongs to.
 *
 * A point inside some line's band takes the horizontally nearest of those
 * lines: past the end of a short line it stays on that line, and in a column
 * gutter it goes to the nearer column. A point in no band (between lines, in
 * a margin) takes the nearest line, vertical distance counting double.
 */
export function lineAt(
  geometry: PageGeometry,
  x: number,
  y: number,
): number {
  let best = -1;
  let bestDx = Infinity;
  for (let k = 0; k < geometry.lines.length; k++) {
    const line = geometry.lines[k];
    if (line.firstBoxed === -1) continue;
    if (y < line.top || y > line.bottom) continue;
    const dx = outside(x, line.left, line.right);
    if (dx < bestDx) {
      bestDx = dx;
      best = k;
    }
  }
  if (best !== -1) return best;

  let bestScore = Infinity;
  for (let k = 0; k < geometry.lines.length; k++) {
    const line = geometry.lines[k];
    if (line.firstBoxed === -1) continue;
    const dx = outside(x, line.left, line.right);
    const dy = outside(y, line.top, line.bottom);
    const score = dx * dx + 4 * dy * dy;
    if (score < bestScore) {
      bestScore = score;
      best = k;
    }
  }
  return best;
}

/** Whether a point is over a line of text: inside its band and its extent. */
export function isOverText(
  geometry: PageGeometry,
  x: number,
  y: number,
): boolean {
  for (const line of geometry.lines) {
    if (line.firstBoxed === -1) continue;
    if (y >= line.top && y <= line.bottom && x >= line.left && x <= line.right) {
      return true;
    }
  }
  return false;
}

/**
 * The caret a point puts down, and the char under it (or nearest to it on
 * its line). Null for a page with no boxed text.
 *
 * Within a line, the char whose box holds x (else the nearest one) decides:
 * left of its middle is the caret before it, right of it the caret after.
 * Before a line's first char is the line's start; past its last, the caret
 * after that char, which keeps the line break out of the selection.
 */
export function caretAt(
  geometry: PageGeometry,
  x: number,
  y: number,
): CaretHit | null {
  const k = lineAt(geometry, x, y);
  if (k === -1) return null;
  const line = geometry.lines[k];
  const { boxes } = geometry.layout;

  let char = -1;
  let bestDx = Infinity;
  for (let i = line.firstBoxed; i <= line.lastBoxed; i++) {
    if (!hasBox(boxes, i)) continue;
    const dx = outside(x, boxes[i * 4], boxes[i * 4 + 2]);
    if (dx < bestDx) {
      bestDx = dx;
      char = i;
      if (dx === 0) break;
    }
  }

  const middle = (boxes[char * 4] + boxes[char * 4 + 2]) / 2;
  return { caret: x < middle ? char : char + 1, char };
}

const segmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null;

/**
 * The word holding `char`, as a range: a word-like segment of its line, or
 * the run of spaces or punctuation it sits in. Uses Intl.Segmenter, so CJK
 * text splits into words too.
 */
export function wordRange(
  geometry: PageGeometry,
  char: number,
): [number, number] {
  const { chars } = geometry.layout;
  const line = geometry.lines[geometry.lineOf[char]];
  if (!segmenter) return [char, char + 1];

  // UTF-16 offset of each char in the line text, for mapping segments back.
  const offsets: number[] = [];
  let text = "";
  for (let i = line.start; i < line.end; i++) {
    offsets.push(text.length);
    text += chars[i];
  }
  const target = offsets[char - line.start];
  for (const segment of segmenter.segment(text)) {
    const segEnd = segment.index + segment.segment.length;
    if (target < segment.index || target >= segEnd) continue;
    let start = char;
    while (start > line.start && offsets[start - 1 - line.start] >= segment.index) {
      start--;
    }
    let end = char + 1;
    while (end < line.end && offsets[end - line.start] < segEnd) end++;
    return [start, end];
  }
  return [char, char + 1];
}

/** The line holding `char`, without its trailing break. */
export function lineRange(
  geometry: PageGeometry,
  char: number,
): [number, number] {
  const line = geometry.lines[geometry.lineOf[char]];
  const end = line.lastBoxed === -1 ? line.end : line.lastBoxed + 1;
  return [line.start, end];
}

/**
 * Highlight rects for [start, end), in points: one per line the range
 * touches, from its first to its last selected box, over the line's band.
 */
export function rangeRects(
  geometry: PageGeometry,
  start: number,
  end: number,
): Rect[] {
  const { boxes, chars } = geometry.layout;
  const rects: Rect[] = [];
  const from = Math.max(0, start);
  const to = Math.min(chars.length, end);
  if (from >= to) return rects;

  for (let k = geometry.lineOf[from]; k < geometry.lines.length; k++) {
    const line = geometry.lines[k];
    if (line.start >= to) break;
    let left = Infinity;
    let right = -Infinity;
    const lo = Math.max(from, line.start);
    const hi = Math.min(to, line.end);
    for (let i = lo; i < hi; i++) {
      if (!hasBox(boxes, i)) continue;
      left = Math.min(left, boxes[i * 4]);
      right = Math.max(right, boxes[i * 4 + 2]);
    }
    if (left < right) {
      rects.push({
        x: left,
        y: line.top,
        width: right - left,
        height: line.bottom - line.top,
      });
    }
  }
  return rects;
}

/** The raw text of [start, end), PDFium's generated spaces and breaks included. */
export function rangeText(
  layout: PageCharLayout,
  start: number,
  end: number,
): string {
  return layout.chars
    .slice(Math.max(0, start), Math.min(layout.chars.length, end))
    .join("");
}

/**
 * Raw selection text as it should reach the clipboard: a word broken by a
 * line-break hyphen is joined back up, other line breaks become a space, and
 * the result is NFC.
 */
export function clipboardText(raw: string): string {
  return raw
    .replace(/\u0000/g, "")
    .replace(/­[ \t]*(\r\n|\r|\n)?[ \t]*/g, "")
    .replace(/-[ \t]*(\r\n|\r|\n)[ \t]*/g, "-")
    .replace(/[ \t]*(\r\n|\r|\n)+[ \t]*/g, " ")
    .normalize("NFC");
}
