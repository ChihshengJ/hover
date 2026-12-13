/**
 * The text rules the reference and citation finders depend on: full-width
 * forms folded to ASCII, heading lines normalised for the section patterns,
 * glyphs set sideways kept apart from upright text, and numeric citation
 * ranges read the same whichever dash joins them.
 */

import { describe, expect, test } from "bun:test";

import {
  INLINE_CITATION_PATTERNS,
  NAME_WORD,
  POST_REFERENCE_SECTION_PATTERN,
  REFERENCE_FORMAT_PATTERNS,
  REFERENCE_SECTION_PATTERN,
  cloneRegex,
  expandRange,
  parseNumericCitationContent,
} from "../src/analysis/lexicon.js";
import {
  foldFullWidth,
  normalizeHeadingText,
} from "../src/analysis/lexicon_i18n.js";
import {
  type CharRecord,
  groupCharsIntoRuns,
  isRotatedAngle,
} from "../src/analysis/layout_heuristics.js";

describe("foldFullWidth", () => {
  test("turns full-width brackets, digits and Latin into ASCII, one for one", () => {
    const text = "［１］ Ｌｉｕ Ｊ Ｔ， ２０２２　３－７";
    const folded = foldFullWidth(text);
    expect(folded).toBe("[1] Liu J T, 2022 3-7");
    expect(folded.length).toBe(text.length);
  });

  test("leaves CJK and plain text alone", () => {
    expect(foldFullWidth("参考文献 References [1]")).toBe("参考文献 References [1]");
  });
});

describe("reference headings", () => {
  const isHeading = (line: string) =>
    REFERENCE_SECTION_PATTERN.test(
      normalizeHeadingText(foldFullWidth(line).trim()).toLowerCase(),
    );

  test("CJK headings, letter-spaced or with a colon", () => {
    expect(isHeading("参 考 文 献\r")).toBe(true);
    expect(isHeading("参考文献：\r")).toBe(true);
    expect(isHeading("參考文獻")).toBe(true);
  });

  test("English headings, with or without a colon", () => {
    expect(isHeading("References")).toBe(true);
    expect(isHeading("References:")).toBe(true);
    expect(isHeading("Works Cited")).toBe(true);
    expect(isHeading("References to prior work")).toBe(false);
  });

  test("headings in other languages, with or without their accents", () => {
    expect(isHeading("Literatur\r")).toBe(true);
    expect(isHeading("Références")).toBe(true);
    expect(isHeading("Bibliographie")).toBe(true);
    expect(isHeading("REFERENCIAS BIBLIOGRAFICAS")).toBe(true);
    expect(isHeading("Referencias bibliográficas")).toBe(true);
    expect(isHeading("REFERÊNCIAS")).toBe(true);
    expect(isHeading("참 고 문 헌")).toBe(true);
  });

  test("names that also head body sections are not reference headings", () => {
    expect(isHeading("Sources")).toBe(false);
    expect(isHeading("Literatura")).toBe(false);
    expect(isHeading("Literaturübersicht")).toBe(false);
    expect(isHeading("СПИСОК ЛИТЕРАТУРЫ | REFERENCES")).toBe(false);
  });

  test("the headings that end a reference list", () => {
    const ends = (line: string) =>
      POST_REFERENCE_SECTION_PATTERN.test(
        normalizeHeadingText(line.replace(/\s+/g, " ").trim()).toLowerCase(),
      );
    expect(ends("Supporting Information")).toBe(true);
    expect(ends("Appendix A")).toBe(true);
    expect(ends("Appendix 2:")).toBe(true);
    expect(ends("Supplementary Materials")).toBe(true);
    expect(ends("Appendix A: Average Results for Each Condition")).toBe(false);
    expect(ends("Anhang 2")).toBe(true);
    expect(ends("ANNEXE B.")).toBe(true);
    expect(ends("Apêndice")).toBe(true);
    expect(ends("Agradecimientos")).toBe(true);
    expect(ends("ПРИЛОЖЕНИЕ")).toBe(true);
  });
});

describe("reference entry numbers", () => {
  test("a plain number starts an entry before a CJK name as well as a capital", () => {
    const plain = REFERENCE_FORMAT_PATTERNS["numbered-plain"];
    expect("1 张三, 李四, 王五. 柔性器件研究".match(plain)?.[1]).toBe("1");
    expect("12 山田太郎. 高分子の研究".match(plain)?.[1]).toBe("12");
    expect("3 김철수. 고분자 연구".match(plain)?.[1]).toBe("3");
    expect("2 Smith, J.; Lee, K.".match(plain)?.[1]).toBe("2");
    expect(plain.test("2021, 12(3), 45–67.")).toBe(false);
    expect(plain.test("20年来的研究进展")).toBe(false);
  });
});

describe("names before affiliation marks", () => {
  test("a capitalised word, or a short CJK word, is a name", () => {
    for (const word of ["SILVA", "Novak", "Silva-Novak", "O\u2019Brien", "张三", "五", "王小明", "김철수", "やまだ"]) {
      expect(NAME_WORD.test(word)).toBe(true);
    }
  });

  test("lower-case words, formulas and a run of CJK body text are not", () => {
    for (const word of ["and", "al.", "C3N4", "近年来的研究进展"]) {
      expect(NAME_WORD.test(word)).toBe(false);
    }
  });
});

describe("sideways glyphs", () => {
  test("a quarter turn either way is sideways; upright, upside down and unknown are not", () => {
    expect(isRotatedAngle(Math.PI / 2)).toBe(true);
    expect(isRotatedAngle((3 * Math.PI) / 2)).toBe(true);
    expect(isRotatedAngle(0)).toBe(false);
    expect(isRotatedAngle(Math.PI)).toBe(false);
    expect(isRotatedAngle(-1)).toBe(false);
    expect(isRotatedAngle(undefined)).toBe(false);
  });

  test("upright and sideways glyphs never share a run", () => {
    const glyph = (ch: string, left: number, angle: number): CharRecord => ({
      charCode: ch.codePointAt(0)!,
      box: { left, right: left + 4, bottom: 100, top: 106, width: 4, height: 6 },
      angle,
    });
    const runs = groupCharsIntoRuns([
      glyph("a", 10, 0),
      glyph("b", 14, 0),
      glyph("1", 18, Math.PI / 2),
      glyph("2", 22, Math.PI / 2),
    ]);
    expect(runs.map((r) => [r.content, r.rotated ?? false])).toEqual([
      ["ab", false],
      ["12", true],
    ]);
  });
});

describe("numeric citation ranges", () => {
  const bracket = (text: string) =>
    [...text.matchAll(cloneRegex(INLINE_CITATION_PATTERNS.numericBracket))].map(
      (m) => m[1],
    );

  test("every range dash is found, in brackets, between brackets and in superscripts", () => {
    for (const dash of ["-", "\u2013", "\u2014", "~", "\u301c"]) {
      expect(bracket(`text [10${dash}12], more`)).toEqual([`10${dash}12`]);
      const between = [
        ...`[17]${dash}[19]`.matchAll(
          cloneRegex(INLINE_CITATION_PATTERNS.interBracketRange),
        ),
      ];
      expect(between.map((m) => [m[1], m[2]])).toEqual([["17", "19"]]);
      expect(INLINE_CITATION_PATTERNS.superscriptCitation.test(`1,6${dash}8`)).toBe(true);
    }
  });

  test("a tilde range is split into its two ends", () => {
    expect(parseNumericCitationContent("10~12")).toEqual({
      indices: [10, 11, 12],
      ranges: [{ start: 10, end: 12 }],
    });
    expect(parseNumericCitationContent("1, 6\u301c8; 15")).toEqual({
      indices: [1, 6, 7, 8, 15],
      ranges: [{ start: 6, end: 8 }],
    });
  });

  test("reversed, empty and over-wide ranges expand to nothing", () => {
    expect(expandRange(3, 5)).toEqual([3, 4, 5]);
    expect(expandRange(5, 3)).toBeNull();
    expect(expandRange(5, 5)).toBeNull();
    expect(expandRange(1, 40)).toBeNull();
    expect(parseNumericCitationContent("12-10, 4")).toEqual({
      indices: [4],
      ranges: [],
    });
  });
});
