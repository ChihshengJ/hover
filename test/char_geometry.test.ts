/**
 * Text selection geometry (src/viewer/selection/char_geometry.ts), on
 * hand-built pages.
 */

import { describe, expect, test } from "bun:test";

import {
  buildPageGeometry,
  caretAt,
  clipboardText,
  isOverText,
  lineRange,
  rangeRects,
  rangeText,
  wordRange,
} from "../src/viewer/selection/char_geometry.js";

interface LineSpec {
  text: string;
  x: number;
  /** Top of the line's band. */
  y: number;
  /** Advance per char. */
  w?: number;
  /** Band height. */
  h?: number;
}

/**
 * A page laid out as PDFium reports one: boxed chars, a generated "\r\n"
 * (no box) after each line but the last.
 */
function page(specs: LineSpec[]): PageCharLayout {
  const chars: string[] = [];
  const boxes: number[] = [];
  specs.forEach((spec, k) => {
    const w = spec.w ?? 5;
    const h = spec.h ?? 10;
    [...spec.text].forEach((c, i) => {
      chars.push(c);
      boxes.push(spec.x + i * w, spec.y, spec.x + (i + 1) * w, spec.y + h);
    });
    if (k < specs.length - 1) {
      chars.push("\r", "\n");
      boxes.push(NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN);
    }
  });
  return { chars, boxes: new Float32Array(boxes), width: 600, height: 800 };
}

describe("buildPageGeometry", () => {
  test("lines tile the page, a generated break ending its line", () => {
    const g = buildPageGeometry(
      page([
        { text: "first line", x: 50, y: 100 },
        { text: "second", x: 50, y: 112 },
      ]),
    );
    expect(g.lines.map((l) => [l.start, l.end])).toEqual([
      [0, 12],
      [12, 18],
    ]);
    expect(g.lines[0].lastBoxed).toBe(9);
    expect(g.lineOf[11]).toBe(0);
  });

  test("a raised superscript stays on its line", () => {
    const layout = page([{ text: "mass", x: 50, y: 100 }]);
    const chars = [...layout.chars, "2"];
    const boxes = new Float32Array([...layout.boxes, 70, 96, 74, 103]);
    const g = buildPageGeometry({ ...layout, chars, boxes });
    expect(g.lines).toHaveLength(1);
  });

  test("two columns at the same height are two lines", () => {
    const layout = page([{ text: "left", x: 50, y: 100 }]);
    // Right column, same band, 200 pt away, with no break between.
    const right = page([{ text: "right", x: 300, y: 100 }]);
    const g = buildPageGeometry({
      ...layout,
      chars: [...layout.chars, ...right.chars],
      boxes: new Float32Array([...layout.boxes, ...right.boxes]),
    });
    expect(g.lines).toHaveLength(2);
  });

  test("box-less chars before the first box join the first line", () => {
    const layout = page([{ text: "abc", x: 50, y: 100 }]);
    const g = buildPageGeometry({
      ...layout,
      chars: [" ", ...layout.chars],
      boxes: new Float32Array([NaN, NaN, NaN, NaN, ...layout.boxes]),
    });
    expect(g.lines.map((l) => [l.start, l.end, l.firstBoxed])).toEqual([
      [0, 4, 1],
    ]);
  });
});

describe("caretAt", () => {
  const g = buildPageGeometry(
    page([
      { text: "a full first line", x: 50, y: 100 },
      { text: "end.", x: 50, y: 112 },
      { text: "next paragraph line", x: 50, y: 124 },
    ]),
  );

  test("the middle of a char splits before from after", () => {
    // Char 2 spans x 60–65.
    expect(caretAt(g, 61, 105)).toEqual({ caret: 2, char: 2 });
    expect(caretAt(g, 64, 105)).toEqual({ caret: 3, char: 2 });
  });

  test("past a short line's end stays on that line", () => {
    // "end." is chars 19–22; well right of it, inside its band.
    expect(caretAt(g, 400, 116)).toEqual({ caret: 23, char: 22 });
  });

  test("left of a line is its start", () => {
    expect(caretAt(g, 10, 128)?.caret).toBe(25);
  });

  test("between bands goes to the nearer line", () => {
    const layout = page([
      { text: "upper", x: 50, y: 100 },
      { text: "lower", x: 50, y: 120 },
    ]);
    const spaced = buildPageGeometry(layout);
    expect(caretAt(spaced, 52, 111)?.char).toBe(0);
    expect(caretAt(spaced, 52, 118)?.char).toBe(7);
  });

  test("a gutter goes to the nearer column", () => {
    const left = page([{ text: "left", x: 50, y: 100 }]);
    const right = page([{ text: "right", x: 300, y: 100 }]);
    const cols = buildPageGeometry({
      ...left,
      chars: [...left.chars, ...right.chars],
      boxes: new Float32Array([...left.boxes, ...right.boxes]),
    });
    expect(caretAt(cols, 100, 105)?.caret).toBe(4);
    expect(caretAt(cols, 280, 105)?.caret).toBe(4);
    expect(caretAt(cols, 290, 105)?.char).toBe(4);
  });

  test("a gap between lines stays in its column", () => {
    // Two columns whose lines sit at different heights: the right column's
    // band at y 105–115 holds the gap between the left column's lines.
    const left = page([
      { text: "left one", x: 50, y: 100 },
      { text: "left two", x: 50, y: 112 },
    ]);
    const right = page([
      { text: "right one", x: 300, y: 105 },
      { text: "right two", x: 300, y: 117 },
    ]);
    const cols = buildPageGeometry({
      ...left,
      chars: [...left.chars, "\r", "\n", ...right.chars],
      boxes: new Float32Array([
        ...left.boxes,
        NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN,
        ...right.boxes,
      ]),
    });
    const leftEnd = left.chars.length;
    for (const y of [110.5, 111, 111.5]) {
      expect(caretAt(cols, 62, y)!.char).toBeLessThan(leftEnd);
    }
    expect(caretAt(cols, 62, 110.5)!.char).toBe(2);
    expect(caretAt(cols, 62, 111.5)!.char).toBe(12);
  });

  test("a rotated banner in the margin doesn't take the body's gaps", () => {
    // One char per line, stacked down the margin, first in reading order.
    const banner: number[] = [];
    const bannerChars: string[] = [];
    for (let k = 0; k < 10; k++) {
      bannerChars.push("x", "\r", "\n");
      banner.push(10, 80 + 6 * k, 20, 86 + 6 * k);
      banner.push(NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN);
    }
    const body = page([
      { text: "body one", x: 50, y: 100 },
      { text: "body two", x: 50, y: 112 },
    ]);
    const g = buildPageGeometry({
      ...body,
      chars: [...bannerChars, ...body.chars],
      boxes: new Float32Array([...banner, ...body.boxes]),
    });
    expect(caretAt(g, 62, 111)!.char).toBeGreaterThanOrEqual(bannerChars.length);
  });

  test("past a short last line, its half of the gap stays on it", () => {
    const g = buildPageGeometry(
      page([
        { text: "a full paragraph line", x: 50, y: 100 },
        { text: "end.", x: 50, y: 112 },
        { text: "a new paragraph line", x: 50, y: 126 },
      ]),
    );
    // "end." is chars 23–26; the gap is 122–126.
    expect(caretAt(g, 150, 123)?.caret).toBe(27);
    expect(caretAt(g, 150, 125)?.char).toBeGreaterThan(28);
  });

  test("a rotated banner doesn't take the space between paragraphs", () => {
    const banner: number[] = [];
    const bannerChars: string[] = [];
    for (let k = 0; k < 20; k++) {
      bannerChars.push("x", "\r", "\n");
      banner.push(10, 80 + 6 * k, 20, 86 + 6 * k);
      banner.push(NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN);
    }
    // Two paragraphs 30 pt apart, too far to be stacked; the banner, last in
    // reading order, runs past both.
    const body = page([
      { text: "first paragraph", x: 50, y: 100 },
      { text: "second paragraph", x: 50, y: 140 },
    ]);
    const g = buildPageGeometry({
      ...body,
      chars: [...body.chars, "\r", "\n", ...bannerChars],
      boxes: new Float32Array([
        ...body.boxes,
        NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN,
        ...banner,
      ]),
    });
    for (let y = 110; y <= 140; y += 2) {
      expect(caretAt(g, 80, y)!.char).toBeLessThan(body.chars.length);
    }
  });

  test("a page without boxes has no caret", () => {
    const empty = buildPageGeometry({
      chars: [" "],
      boxes: new Float32Array([NaN, NaN, NaN, NaN]),
      width: 600,
      height: 800,
    });
    expect(caretAt(empty, 10, 10)).toBeNull();
  });
});

describe("isOverText", () => {
  const g = buildPageGeometry(page([{ text: "short", x: 50, y: 100 }]));

  test("inside a line's band and extent only", () => {
    expect(isOverText(g, 60, 105)).toBe(true);
    expect(isOverText(g, 90, 105)).toBe(false);
    expect(isOverText(g, 60, 115)).toBe(false);
  });
});

describe("word and line ranges", () => {
  const layout = page([
    { text: "alpha beta, gamma", x: 50, y: 100 },
    { text: "我们在数据集上评估模型", x: 50, y: 112, w: 10 },
  ]);
  const g = buildPageGeometry(layout);

  test("a word, and the punctuation next to it", () => {
    expect(rangeText(layout, ...wordRange(g, 7))).toBe("beta");
    expect(rangeText(layout, ...wordRange(g, 10))).toBe(",");
  });

  test("CJK text splits into words, not whole lines", () => {
    const [start, end] = wordRange(g, 22);
    expect(start).toBeLessThanOrEqual(22);
    expect(end).toBeGreaterThan(22);
    expect(end - start).toBeLessThan(11);
  });

  test("a line leaves its break out", () => {
    expect(rangeText(layout, ...lineRange(g, 3))).toBe("alpha beta, gamma");
  });
});

describe("rangeRects", () => {
  test("one rect per line, from the first selected box to the last", () => {
    const g = buildPageGeometry(
      page([
        { text: "abcdef", x: 50, y: 100 },
        { text: "ghij", x: 50, y: 112 },
      ]),
    );
    // "cdef\r\ngh"
    expect(rangeRects(g, 2, 10)).toEqual([
      { x: 60, y: 100, width: 20, height: 10 },
      { x: 50, y: 112, width: 10, height: 10 },
    ]);
    expect(rangeRects(g, 3, 3)).toEqual([]);
  });
});

describe("clipboardText", () => {
  test("joins a word split by a line-break hyphen", () => {
    expect(clipboardText("inter­\r\nnational trade")).toBe(
      "international trade",
    );
  });

  test("keeps a real hyphen at a line end, without a space", () => {
    expect(clipboardText("a state-of-the-\r\nart model")).toBe(
      "a state-of-the-art model",
    );
  });

  test("turns other breaks into one space", () => {
    expect(clipboardText("one line \r\nanother\r\n\r\nthird")).toBe(
      "one line another third",
    );
  });
});
