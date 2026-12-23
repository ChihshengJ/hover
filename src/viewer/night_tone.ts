/**
 * Night mode, baked into the page rasters.
 *
 * A page renders light; in night mode its pixels are converted here, before
 * they reach the canvas, so what a canvas holds is what the screen shows.
 * Anything reading the pages — the liquid-glass ball's luminance grid, or a
 * copy of the backdrop — then sees the real colors without redoing the
 * conversion itself.
 *
 * The conversion is the CSS filter night mode used to apply on the canvases,
 * `invert(1) hue-rotate(75deg) brightness(1.1) contrast(0.9)`, done the way
 * Chromium does it: in sRGB, clamped to 0..1 after each step. Measured against
 * Chromium's own output over every 17th RGB value it is off by at most 0.5
 * (rounding); Firefox's filter lands within 3 of both.
 *
 * The same filter survives in viewer.css, as a stopgap on a canvas still
 * holding pixels of the other tone between a toggle and its re-render.
 */

/** Which conversion a raster was baked with. */
export type Tone = "day" | "night";

/** The tone pages should render in now: night mode is a class on body. */
export function currentTone(): Tone {
  return document.body.classList.contains("night-mode") ? "night" : "day";
}

const HUE_ROTATE = (75 * Math.PI) / 180;
const BRIGHTNESS = 1.1;
const CONTRAST = 0.9;

// hue-rotate's matrix, as Filter Effects §feColorMatrix defines it.
const cos = Math.cos(HUE_ROTATE);
const sin = Math.sin(HUE_ROTATE);
const HUE = [
  [
    0.213 + cos * 0.787 - sin * 0.213,
    0.715 - cos * 0.715 - sin * 0.715,
    0.072 - cos * 0.072 + sin * 0.928,
  ],
  [
    0.213 - cos * 0.213 + sin * 0.143,
    0.715 + cos * 0.285 + sin * 0.14,
    0.072 - cos * 0.072 - sin * 0.283,
  ],
  [
    0.213 - cos * 0.213 - sin * 0.787,
    0.715 - cos * 0.715 + sin * 0.715,
    0.072 + cos * 0.928 + sin * 0.072,
  ],
];

/**
 * The hue-rotated channels as sums of table reads, the invert folded in:
 * `TERMS[(row * 3 + col) * 256 + v]` is `HUE[row][col] * (1 - v / 255)`.
 */
const TERMS = new Float32Array(9 * 256);
for (let row = 0; row < 3; row++) {
  for (let col = 0; col < 3; col++) {
    for (let v = 0; v < 256; v++) {
      TERMS[(row * 3 + col) * 256 + v] = HUE[row][col] * (1 - v / 255);
    }
  }
}

/** brightness then contrast on one hue-rotated channel, to 0..255. */
function finish(x: number): number {
  const lit = Math.min(Math.max(x, 0) * BRIGHTNESS, 1);
  return (lit * CONTRAST + (1 - CONTRAST) / 2) * 255;
}

/**
 * The conversion for a gray, which is what most of a page is: hue-rotate
 * leaves grays alone (each row of its matrix sums to 1), so a gray needs one
 * read.
 */
const GRAY = new Uint8ClampedArray(256);
for (let v = 0; v < 256; v++) GRAY[v] = finish(1 - v / 255);

/** What white paper becomes; viewer.css paints unrendered pages with it. */
export const NIGHT_PAPER = GRAY[255];

/** Convert an opaque RGBA raster to night mode, in place. */
export function applyNightTone(pixels: Uint8ClampedArray): void {
  const t = TERMS;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    if (r === g && g === b) {
      const v = GRAY[r];
      pixels[i] = v;
      pixels[i + 1] = v;
      pixels[i + 2] = v;
      continue;
    }
    pixels[i] = finish(t[r] + t[256 + g] + t[512 + b]);
    pixels[i + 1] = finish(t[768 + r] + t[1024 + g] + t[1280 + b]);
    pixels[i + 2] = finish(t[1536 + r] + t[1792 + g] + t[2048 + b]);
  }
}

/**
 * Call `onChange` with the new tone whenever night mode flips. Night mode is
 * toggled by flipping the class on body, so this watches that.
 *
 * @returns unwatch
 */
export function watchTone(onChange: (tone: Tone) => void): () => void {
  let tone = currentTone();
  const observer = new MutationObserver(() => {
    const next = currentTone();
    if (next === tone) return;
    tone = next;
    onChange(tone);
  });
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ["class"],
  });
  return () => observer.disconnect();
}
