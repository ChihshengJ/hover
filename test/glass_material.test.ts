import { describe, expect, test } from "bun:test";

import {
  BALL_R,
  REFRACTION,
  scaledBezel,
} from "../src/ui/controls/floating_toolbar/liquid_glass/glass_material.js";
import { buildBezelLUT } from "../src/ui/controls/floating_toolbar/liquid_glass/refraction_map.js";

describe("scaledBezel", () => {
  test("is the ball's bezel at the ball's radius", () => {
    const b = scaledBezel(BALL_R);
    expect(b.bezelWidth).toBeCloseTo(REFRACTION.bezelWidth);
    expect(b.bezelHeight).toBeCloseTo(REFRACTION.bezelHeight);
    expect(b.thickness).toBeCloseTo(REFRACTION.thickness);
    expect(b.profile).toBe(REFRACTION.profile);
    expect(b.refractiveIndex).toBe(REFRACTION.refractiveIndex);
  });

  test("scales every displacement with the radius", () => {
    const ball = buildBezelLUT(REFRACTION);
    const button = buildBezelLUT(scaledBezel(20));
    const k = 20 / BALL_R;
    expect(button.maxDisp).toBeCloseTo(ball.maxDisp * k, 6);
    for (let i = 0; i < ball.lut.length; i += 16) {
      expect(button.lut[i]).toBeCloseTo(ball.lut[i] * k, 6);
    }
  });

  test("keeps the band inside a button's radius", () => {
    expect(scaledBezel(20).bezelWidth).toBeLessThan(20);
  });
});
