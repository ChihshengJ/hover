/**
 * Night mode's raster conversion (src/viewer/night_tone.ts).
 */

import { readFileSync } from "node:fs";
import { describe, test, expect } from "bun:test";

import { NIGHT_PAPER, applyNightTone } from "../src/viewer/night_tone.js";

/**
 * Colors and what Chromium painted for them under the filter night mode
 * used to put on the canvases, `invert(1) hue-rotate(75deg) brightness(1.1)
 * contrast(0.9)`, read from a headless screenshot.
 */
const CHROMIUM: [number[], number[]][] = [
  [
    [255, 255, 255],
    [13, 13, 13],
  ],
  [
    [0, 0, 0],
    [242, 242, 242],
  ],
  [
    [128, 128, 128],
    [138, 138, 138],
  ],
  [
    [255, 0, 0],
    [212, 190, 242],
  ],
  [
    [0, 255, 0],
    [242, 32, 13],
  ],
  [
    [0, 0, 255],
    [25, 242, 169],
  ],
  [
    [255, 255, 0],
    [242, 13, 109],
  ],
  [
    [51, 102, 204],
    [79, 201, 95],
  ],
  [
    [238, 221, 170],
    [91, 30, 76],
  ],
];

function convert(rgb: number[]) {
  const px = new Uint8ClampedArray([...rgb, 255]);
  applyNightTone(px);
  return [...px];
}

describe("applyNightTone", () => {
  test("matches Chromium's filter to within rounding", () => {
    for (const [day, night] of CHROMIUM) {
      const out = convert(day);
      for (let c = 0; c < 3; c++) {
        expect(Math.abs(out[c] - night[c])).toBeLessThanOrEqual(1);
      }
    }
  });

  test("leaves alpha alone", () => {
    expect(convert([10, 200, 30])[3]).toBe(255);
  });

  test("a gray's fast path agrees with the matrix path", () => {
    // The gray table takes a shortcut past the hue matrix; a hair off gray
    // goes the long way and must land within a step of it.
    for (let v = 0; v < 256; v += 5) {
      const gray = convert([v, v, v]);
      const near = convert([v, v, v === 255 ? 254 : v + 1]);
      for (let c = 0; c < 3; c++) {
        expect(Math.abs(gray[c] - near[c])).toBeLessThanOrEqual(1);
      }
    }
  });

  test("viewer.css paints unrendered pages white paper's night color", () => {
    const css = readFileSync("styles/viewer.css", "utf8");
    const hex = `#${NIGHT_PAPER.toString(16).padStart(2, "0").repeat(3)}`;
    expect(css).toContain(
      `.night-mode .page-wrapper canvas {\n  background: ${hex};`,
    );
  });
});
