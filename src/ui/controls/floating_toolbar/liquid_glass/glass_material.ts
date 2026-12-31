/**
 * The liquid glass's material: the numbers that say how the page looks
 * through it, shared by everything drawn in it — the ball (glass_effect.ts)
 * and the tool buttons (glass_buttons.ts). One copy, so the two read as the
 * same glass. See "Tuning the look" in docs/liquid_glass.md.
 */

import type { BezelLUTOptions } from "./refraction_map.js";

/** Visible ball radius, px — matches the SVG path's 70px gradient body. */
export const BALL_R = 35;

/**
 * Rim-refraction knobs, for the ball. The bezel LUT (the expensive Snell
 * trace) is fixed; every animation frame re-splats it over the live metaball
 * SDF, so the refraction rides the whole goo — ball, blob and bridge.
 * Smaller glass (the tool buttons) uses the same bezel scaled to its radius;
 * see scaledBezel(). All lengths are CSS px. Tunable.
 *
 * The values are fitted to SwiftUI's `.glassEffect(.clear, in: Circle())`
 * on a 70pt circle (macOS 27), measured by rendering both over gray ramps
 * and solving for where each output pixel samples the backdrop. Apple's
 * displacement lives in a fixed ~18px band at the rim and grows to about
 * the radius at the edge, so the outermost pixels show a mirrored, squeezed
 * copy of the interior; the middle is unbent. This bezel reproduces that
 * curve to within 0.4px. Its tone (frost/saturate/toneSlope/toneOffset)
 * is the same measurement's flat-field response.
 */
export const REFRACTION: BezelLUTOptions & {
  frostBlur: number;
  frostBlurPost: number;
  frostSaturate: number;
  toneSlope: number;
  toneOffset: number;
  dispersion: number;
} = {
  // Height cross-section: "circle" | "squircle" | "concave". "squircle"
  // stays steep at the rim and flattens inside, which is the Apple shape.
  // "circle" bends all the way to the center instead.
  profile: "squircle",
  // Band that bends light, measured inward from the silhouette. Deeper than
  // this the glass is flat and the backdrop passes straight through.
  bezelWidth: 26,
  bezelHeight: 30, // surface rise across the band — steeper = stronger bend
  thickness: 10, // flat glass depth under the dome — amplifies the bend
  refractiveIndex: 2, // 1.5 ≈ glass, 1.33 ≈ water; higher = stronger
  // Baked into the SVG filters, and into FROST below for the shader; mirror
  // the CSS fallback in liquid_glass.css when changing these. Apple's clear
  // glass blurs lightly, slightly desaturates, and lifts the backdrop:
  // out = in * slope + offset (sRGB). The offset is a little under Apple's
  // 0.127 because the canvas tint above it adds the rest. toneOffset is the
  // glass's brightness: see "Tuning the look" in docs/liquid_glass.md.
  //
  // The blur is the liquid_glass_frost setting, sigma px, 1 by default.
  // frostBlur is the part of the default 1px that runs before the
  // displacement, and frostBlurPost the fixed part after it; a different
  // setting changes only the part before (see preBendBlur).
  frostBlur: 0.8, // before the displacement, at the default frost
  frostBlurPost: 0.5, // after it; the two add to about 1px
  frostSaturate: 0.8,
  toneSlope: 1,
  toneOffset: 0.075,
  // Chromatic dispersion in the bent band, beyond Apple's clear glass (which
  // has none): a real lens's index rises toward blue, so blue is bent the
  // most and red the least, and high-contrast edges seen through the rim
  // split into coloured fringes. Red is displaced by (1 - dispersion) of
  // the LUT, blue by (1 + dispersion), green by exactly it; at the very
  // edge, where the LUT peaks at about the radius (34px), 0.04 parts red
  // from blue by under 3px. Much more and the mirrored copy at the rim turns
  // the whole edge into a yellow-and-blue ring over any contrasty page.
  // 0 turns it off (one displacement pass instead of three).
  dispersion: 0.04,
};

/**
 * The ball's bezel for glass of radius `r`: every length scaled by
 * r / BALL_R. Snell's law has no length scale of its own, so this is the
 * same piece of glass made smaller — the same angles, the band the same
 * share of the radius, every displacement scaled with it — and the rim of
 * a small button bends the way the ball's does, not harder.
 */
export function scaledBezel(r: number): BezelLUTOptions {
  const k = r / BALL_R;
  return {
    profile: REFRACTION.profile,
    refractiveIndex: REFRACTION.refractiveIndex,
    bezelWidth: REFRACTION.bezelWidth * k,
    bezelHeight: REFRACTION.bezelHeight * k,
    thickness: REFRACTION.thickness * k,
  };
}

/**
 * The tone the shader applies to the page copy (Safari, Firefox), after the
 * frost blur: REFRACTION's saturation and out = in * slope + offset, spelt as
 * contrast then brightness, the way the CSS fallback in liquid_glass.css
 * has to spell it. brightness * (contrast * in + (1 - contrast) / 2) is that
 * line when brightness = slope + 2 * offset and contrast = slope / brightness.
 */
export const FROST = {
  saturate: REFRACTION.frostSaturate,
  contrast:
    REFRACTION.toneSlope / (REFRACTION.toneSlope + 2 * REFRACTION.toneOffset),
  brightness: REFRACTION.toneSlope + 2 * REFRACTION.toneOffset,
};

/**
 * The SVG filter's blur before the displacement for a frost of `sigma` px:
 * what is left of it after the fixed blur after the displacement, so the two
 * together come to about `sigma` (Gaussian blurs add in variance). At the
 * default 1px this is REFRACTION.frostBlur, the fit.
 */
export function preBendBlur(sigma: number): number {
  const fixed = 1 - REFRACTION.frostBlur ** 2;
  return Math.sqrt(Math.max(0, sigma * sigma - fixed));
}

/**
 * The Chromium refraction filter, as markup for a hidden <svg>'s <defs>:
 * feImage displacement map → frost blur → saturate → feDisplacementMap
 * (×3 with dispersion) → blur → tone → masked by the map's alpha. Used as
 * `backdrop-filter: url(#id)` on an element whose border box is `size` px
 * square; the explicit userSpaceOnUse region pins the map to that box.
 *
 * The map (feImage href) and the displacement scales (each
 * feDisplacementMap's `scale`, its data-k times the map's scale) are left
 * for the owner to set. The frost blur is the first feGaussianBlur.
 */
export function refractionFilterMarkup(
  id: string,
  size: number,
  frost: number,
): string {
  // Most of the frost blurs before the displacement, as Apple's glass
  // does: the squeezed copy at the rim keeps its detail instead of
  // smearing. feDisplacementMap samples nearest-neighbour, so a little
  // blur after it hides the grain where the map changes fastest.
  // Saturation runs before the bend: it is linear and per pixel, so it
  // commutes with the displacement and the blurs, and done first it
  // leaves the dispersion's fringes their full colour.
  // With dispersion, the page is displaced three times at three scales,
  // one colour channel is kept from each, and the three are summed back
  // into one image. Each keeps the page's alpha, which is 1 over an opaque
  // page, so the sum stays 1.
  // sRGB interpolation keeps the encoded vectors from being remapped to
  // linear light. The feComposite masks the output with the map's alpha,
  // which is the silhouette.
  const D = REFRACTION.dispersion;
  const disp = (k: number, result: string) =>
    `<feDisplacementMap in="tinted" in2="map" scale="0" data-k="${k}"
                        xChannelSelector="R" yChannelSelector="G" result="${result}" />`;
  // A colour matrix passing channel `ch` (0 = R, 1 = G, 2 = B) and alpha,
  // zeroing the other two.
  const keep = (ch: number, from: string, result: string) => {
    const rows = [0, 1, 2, 3].map((i) =>
      [0, 1, 2, 3, 4]
        .map((j) => (j === i && (i === ch || i === 3) ? 1 : 0))
        .join(" "),
    );
    return `<feColorMatrix in="${from}" type="matrix" values="${rows.join("  ")}" result="${result}" />`;
  };
  const bend =
    D > 0
      ? `${disp(1 - D, "dispR")}
        ${disp(1, "dispG")}
        ${disp(1 + D, "dispB")}
        ${keep(0, "dispR", "chR")}
        ${keep(1, "dispG", "chG")}
        ${keep(2, "dispB", "chB")}
        <feComposite in="chR" in2="chG" operator="arithmetic" k2="1" k3="1" result="chRG" />
        <feComposite in="chRG" in2="chB" operator="arithmetic" k2="1" k3="1" result="refracted" />`
      : disp(1, "refracted");
  return `
    <filter id="${id}" x="0" y="0" width="${size}" height="${size}"
            filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feImage x="0" y="0" width="${size}" height="${size}" result="map" />
      <feGaussianBlur in="SourceGraphic" stdDeviation="${preBendBlur(frost)}" result="frosted" />
      <feColorMatrix in="frosted" type="saturate" values="${REFRACTION.frostSaturate}" result="tinted" />
      ${bend}
      <feGaussianBlur in="refracted" stdDeviation="${REFRACTION.frostBlurPost}" result="smoothed" />
      <feComponentTransfer in="smoothed" result="toned">
        <feFuncR type="linear" slope="${REFRACTION.toneSlope}" intercept="${REFRACTION.toneOffset}" />
        <feFuncG type="linear" slope="${REFRACTION.toneSlope}" intercept="${REFRACTION.toneOffset}" />
        <feFuncB type="linear" slope="${REFRACTION.toneSlope}" intercept="${REFRACTION.toneOffset}" />
      </feComponentTransfer>
      <feComposite in="toned" in2="map" operator="in" />
    </filter>
  `;
}

/** Colour uniforms the glass shader reads each frame. */
export interface GlassStyleUniforms {
  tintA: number[];
  tintB: number[];
  /** Gradient direction as a unit vector, y-down. */
  grad: number[];
  /** 0 or 1 — night mode, as the shader wants it. */
  night: number;
}
