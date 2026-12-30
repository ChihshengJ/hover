/**
 * The CSS readers behind the glass ball's backdrop copy
 * (src/ui/controls/floating_toolbar/liquid_glass/backdrop_capture.ts and
 * overlay_paint.ts).
 */

import { describe, test, expect } from "bun:test";

import {
  parseLinearGradient,
  parseShadow,
} from "../src/ui/controls/floating_toolbar/liquid_glass/backdrop_capture.js";
import { parseShadows } from "../src/ui/controls/floating_toolbar/liquid_glass/overlay_paint.js";

/** The gradient line's ends, to float precision. */
function expectLine(
  g: { x0: number; y0: number; x1: number; y1: number },
  want: number[],
) {
  [g.x0, g.y0, g.x1, g.y1].forEach((v, i) => expect(v).toBeCloseTo(want[i], 9));
}

describe("parseLinearGradient", () => {
  // The day background, as getComputedStyle reports --bg-body.
  const DAY =
    "linear-gradient(210deg, rgb(210, 210, 210) 13%, rgb(179, 179, 179) 48%, rgb(150, 150, 150) 90%)";

  test("reads angle and stops", () => {
    const g = parseLinearGradient(DAY, 1000, 800)!;
    expect(g.stops).toEqual([
      { offset: 0.13, color: "rgb(210, 210, 210)" },
      { offset: 0.48, color: "rgb(179, 179, 179)" },
      { offset: 0.9, color: "rgb(150, 150, 150)" },
    ]);
  });

  test("gradient line runs through the centre, corner to corner", () => {
    const w = 1000;
    const h = 800;
    const g = parseLinearGradient(DAY, w, h)!;
    // CSS Images: length |w sin a| + |h cos a|, centred.
    const a = (210 * Math.PI) / 180;
    const len = Math.abs(w * Math.sin(a)) + Math.abs(h * Math.cos(a));
    expect(Math.hypot(g.x1 - g.x0, g.y1 - g.y0)).toBeCloseTo(len, 6);
    expect((g.x0 + g.x1) / 2).toBeCloseTo(w / 2, 6);
    expect((g.y0 + g.y1) / 2).toBeCloseTo(h / 2, 6);
    // 210deg points down and to the left (y-down).
    expect(g.x1).toBeLessThan(g.x0);
    expect(g.y1).toBeGreaterThan(g.y0);
  });

  test("defaults to top-to-bottom and spreads unplaced stops", () => {
    const g = parseLinearGradient(
      "linear-gradient(rgb(0, 0, 0), rgb(128, 128, 128), rgb(255, 255, 255))",
      100,
      100,
    )!;
    expectLine(g, [50, 0, 50, 100]);
    expect(g.stops.map((s) => s.offset)).toEqual([0, 0.5, 1]);
  });

  test("side keywords", () => {
    const g = parseLinearGradient(
      "linear-gradient(to right, red, blue)",
      200,
      100,
    )!;
    expectLine(g, [0, 50, 200, 50]);
  });

  test("gives up on what it can't place", () => {
    expect(
      parseLinearGradient("linear-gradient(red 10px, blue 20px)", 10, 10),
    ).toBeNull();
    expect(
      parseLinearGradient("radial-gradient(red, blue)", 10, 10),
    ).toBeNull();
  });
});

describe("parseShadow", () => {
  test("reads a computed box-shadow", () => {
    expect(parseShadow("rgba(0, 0, 0, 0.25) 0px 4px 10px 5px")).toEqual({
      color: "rgba(0, 0, 0, 0.25)",
      x: 0,
      y: 4,
      blur: 10,
      spread: 5,
    });
  });

  test("takes the first of several and skips inset", () => {
    expect(
      parseShadow("rgb(0, 0, 0) 1px 2px, rgb(255, 0, 0) 3px 4px 5px")!.x,
    ).toBe(1);
    expect(parseShadow("rgb(0, 0, 0) 0px 0px 4px 0px inset")).toBeNull();
    expect(parseShadow("none")).toBeNull();
  });
});

describe("parseShadows", () => {
  test("reads every shadow, inset or not, front first", () => {
    // A comment card's box-shadow as getComputedStyle reports it.
    expect(
      parseShadows(
        "rgba(255, 255, 255, 0.4) 0px 1px 10px 1px inset, rgba(0, 0, 0, 0.4) 0px 3px 8px 0px",
      ),
    ).toEqual([
      {
        color: "rgba(255, 255, 255, 0.4)",
        x: 0,
        y: 1,
        blur: 10,
        spread: 1,
        inset: true,
      },
      {
        color: "rgba(0, 0, 0, 0.4)",
        x: 0,
        y: 3,
        blur: 8,
        spread: 0,
        inset: false,
      },
    ]);
  });

  test("takes inset first too, and none as no shadows", () => {
    expect(parseShadows("inset rgb(0, 0, 0) -2px 0px 8px")[0]).toEqual({
      color: "rgb(0, 0, 0)",
      x: -2,
      y: 0,
      blur: 8,
      spread: 0,
      inset: true,
    });
    expect(parseShadows("none")).toEqual([]);
  });
});
