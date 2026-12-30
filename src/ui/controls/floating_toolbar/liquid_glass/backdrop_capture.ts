/**
 * BackdropCapture — repaints what lies behind the glass ball into a small 2D
 * canvas, for the WebGL pass to refract.
 *
 * Only Chromium can refract the live page behind an element itself (an SVG
 * filter as a backdrop-filter, see refraction_map.ts). Safari and Firefox
 * accept only CSS filter functions there, which can blur and tone the page
 * but cannot move its pixels. So on those engines the glass reads the page
 * the way any other code could: from the page canvases, which hold every
 * PDF pixel (night mode included, see viewer/night_tone.ts), and the body
 * background around them.
 *
 * The copy repeats what the viewer paints under a page's text: the body
 * background (an image wallpaper, a gradient or a flat colour), each page's
 * drop shadow, its paper colour, its base canvas and its zoom detail canvas,
 * clipped to the pane it scrolls in. Over those it repaints the overlay
 * layers — search hits, annotations (highlights, underlines, their outlines,
 * finished drawings) and comment cards — from the DOM's layout and computed
 * style (overlay_paint.ts). The text selection and a stroke still being
 * drawn are left out. See docs/liquid_glass.md "Safari and Firefox".
 */

import {
  OVERLAY_LAYERS,
  isAnimating,
  overlaps,
  paintOverlayLayer,
  splitTopLevel,
  type Surface,
} from "./overlay_paint.js";

/** The layer box being captured, viewport CSS px. */
export interface CaptureBox {
  left: number;
  top: number;
  /** Width and height (the layer is square). */
  size: number;
}

/** A parsed `box-shadow` (the first one, outer, in px). */
interface Shadow {
  color: string;
  x: number;
  y: number;
  blur: number;
  spread: number;
}

/** How far past a page's box its shadow can reach, px. */
const SHADOW_REACH = 40;

export class BackdropCapture {
  readonly canvas: HTMLCanvasElement;
  /**
   * Whether an overlay the last copy painted was mid-transition (a hover
   * fade, the dimming of a rotated pane): the copy is stale by next frame.
   */
  animating = false;
  #ctx: CanvasRenderingContext2D;
  /** Canvas gradients built for background values, by value and viewport size. */
  #gradients = new Map<string, CanvasGradient | null>();
  /** Whether to paint an image wallpaper (false once one tainted a copy). */
  #images: boolean;
  /** Watches the overlay layers met so far for marks added, moved or restyled. */
  #overlayObserver: MutationObserver | null;
  #observed = new WeakSet<Element>();
  /** Watches each pane's scroll area and stage for a new size; see capture(). */
  #layoutObserver: ResizeObserver | null;
  #layoutObserved = new WeakSet<Element>();

  constructor({
    images = true,
    onOverlayChange,
    onLayoutChange,
  }: {
    images?: boolean;
    /** Overlay marks were added, removed or restyled. */
    onOverlayChange?: () => void;
    /**
     * A pane or its pages changed size. Called where ResizeObserver delivers:
     * after this frame's layout, before it is painted.
     */
    onLayoutChange?: () => void;
  } = {}) {
    this.#images = images;
    this.canvas = document.createElement("canvas");
    // Opaque: every pixel is painted, starting with the body background.
    this.#ctx = this.canvas.getContext("2d", { alpha: false })!;
    this.#overlayObserver = onOverlayChange
      ? new MutationObserver(onOverlayChange)
      : null;
    this.#layoutObserver =
      onLayoutChange && typeof ResizeObserver === "function"
        ? new ResizeObserver(onLayoutChange)
        : null;
  }

  /** Stop watching the overlay layers and the panes. */
  dispose() {
    this.#overlayObserver?.disconnect();
    this.#overlayObserver = null;
    this.#layoutObserver?.disconnect();
    this.#layoutObserver = null;
  }

  /**
   * Paint the backdrop under `box` at `dpr` device px per CSS px. The canvas
   * ends up covering the box exactly: its top-left pixel is the box's.
   */
  capture(box: CaptureBox, dpr: number) {
    const px = Math.max(1, Math.round(box.size * dpr));
    if (this.canvas.width !== px || this.canvas.height !== px) {
      this.canvas.width = px;
      this.canvas.height = px;
    }
    const ctx = this.#ctx;
    const k = px / box.size;
    // Draw in viewport CSS px from here on.
    ctx.setTransform(k, 0, 0, k, -box.left * k, -box.top * k);
    ctx.filter = "none";
    this.animating = false;

    this.#paintBackground(ctx, box);

    for (const area of document.querySelectorAll<HTMLElement>(
      ".pane-scroll-area",
    )) {
      this.#watchLayout(area);
      const r = area.getBoundingClientRect();
      if (!overlaps(r, box, 0)) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.left, r.top, r.width, r.height);
      ctx.clip();
      paintPages(ctx, area, box, k);
      this.#paintOverlays({ ctx, canvas: this.canvas, box, k }, area);
      ctx.restore();
    }
  }

  /**
   * A zoom lays the pages out again in a frame callback of its own, which
   * may run after the one that took this copy: a copy can catch the pages
   * between a pinch's preview transform and the layout it commits, at the old
   * scale. Every zoom changes the stage's size (its height follows the
   * pages), and a pane resize changes the scroll area's, so a ResizeObserver
   * on both reports the new layout once it is in, before it is painted.
   */
  #watchLayout(area: HTMLElement) {
    if (!this.#layoutObserver) return;
    const stage = area.querySelector(".viewer-stage");
    for (const el of [area, stage]) {
      if (!el || this.#layoutObserved.has(el)) continue;
      this.#layoutObserved.add(el);
      this.#layoutObserver.observe(el);
    }
  }

  /** The overlay layers of one pane, over its pages (overlay_paint.ts). */
  #paintOverlays(s: Surface, area: HTMLElement) {
    for (const selector of OVERLAY_LAYERS) {
      for (const layer of area.querySelectorAll(selector)) {
        if (this.#overlayObserver && !this.#observed.has(layer)) {
          this.#observed.add(layer);
          this.#overlayObserver.observe(layer, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
        }
        if (paintOverlayLayer(s, layer) && isAnimating(layer)) {
          this.animating = true;
        }
      }
    }
  }

  /**
   * The root and body backgrounds, as the viewer shows them: body is fixed to
   * the viewport (overflow hidden), so both fill it.
   */
  #paintBackground(ctx: CanvasRenderingContext2D, box: CaptureBox) {
    ctx.fillStyle = "#808080";
    ctx.fillRect(box.left, box.top, box.size, box.size);
    for (const el of [document.documentElement, document.body]) {
      const cs = getComputedStyle(el);
      const color = cs.backgroundColor;
      if (color && color !== "transparent" && color !== "rgba(0, 0, 0, 0)") {
        ctx.fillStyle = color;
        ctx.fillRect(box.left, box.top, box.size, box.size);
      }
      const image = cs.backgroundImage;
      if (!image || image === "none") continue;
      const url = cssUrl(image);
      if (url) {
        const img = this.#images ? wallpaperImage(url) : null;
        if (img) drawCover(ctx, img);
        continue;
      }
      if (image.startsWith("linear-gradient(")) {
        // Keyed on the viewport size too: the gradient line spans it.
        const key = `${image}|${innerWidth}x${innerHeight}`;
        if (!this.#gradients.has(key)) {
          if (this.#gradients.size > 8) this.#gradients.clear();
          this.#gradients.set(
            key,
            linearGradient(ctx, image, innerWidth, innerHeight),
          );
        }
        const gradient = this.#gradients.get(key);
        if (gradient) {
          ctx.fillStyle = gradient;
          ctx.fillRect(box.left, box.top, box.size, box.size);
        }
      }
    }
  }
}

/** Shadows, paper and canvases of the in-range pages of one pane under the box. */
function paintPages(
  ctx: CanvasRenderingContext2D,
  area: HTMLElement,
  box: CaptureBox,
  k: number,
) {
  let shadow: Shadow | null | undefined;
  for (const wrapper of area.querySelectorAll<HTMLElement>(
    ".page-wrapper.in-range",
  )) {
    const wr = wrapper.getBoundingClientRect();
    if (!overlaps(wr, box, SHADOW_REACH)) continue;

    if (shadow === undefined)
      shadow = parseShadow(getComputedStyle(wrapper).boxShadow);
    if (shadow) paintShadow(ctx, wr, shadow, k);
    if (!overlaps(wr, box, 0)) continue;

    ctx.save();
    ctx.beginPath();
    ctx.rect(wr.left, wr.top, wr.width, wr.height);
    ctx.clip();
    const rotation = pageRotation(wrapper);
    for (const canvas of wrapper.querySelectorAll<HTMLCanvasElement>(
      "canvas[data-page-number], canvas.page-detail",
    )) {
      paintCanvas(ctx, canvas, rotation);
    }
    ctx.restore();
  }
}

/**
 * One page canvas, where it shows. Its CSS background stands in for pixels it
 * doesn't hold yet (never rendered, or released): white paper by day, the
 * night paper colour at night (viewer.css).
 */
function paintCanvas(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  rotation: number,
) {
  if (canvas.hidden) return;
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const cs = getComputedStyle(canvas);

  const detail = canvas.classList.contains("page-detail");
  if (!detail) {
    ctx.fillStyle = cs.backgroundColor;
    ctx.fillRect(r.left, r.top, r.width, r.height);
  }
  // A canvas holds a real raster only once a render has painted it, which is
  // when it is given a data-tone; a reset buffer is black.
  if (!canvas.width || !canvas.height || !canvas.dataset.tone) return;

  ctx.save();
  // The stopgap tone filter viewer.css shows right after a night-mode toggle.
  // Where canvas filters are unsupported this is ignored, for that beat.
  if (cs.filter && cs.filter !== "none") ctx.filter = cs.filter;
  ctx.translate(r.left + r.width / 2, r.top + r.height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  const swap = rotation === 90 || rotation === 270;
  const w = swap ? r.height : r.width;
  const h = swap ? r.width : r.height;
  ctx.drawImage(canvas, -w / 2, -h / 2, w, h);
  ctx.restore();
}

/**
 * A page's drop shadow, outside its box. Canvas shadows have no spread, so
 * the spread rectangle is drawn far off to the side and only its shadow is
 * offset back into place. Shadow lengths ignore the transform, hence `k`.
 */
function paintShadow(
  ctx: CanvasRenderingContext2D,
  r: DOMRect,
  s: Shadow,
  k: number,
) {
  const FAR = 100000;
  ctx.save();
  ctx.shadowColor = s.color;
  ctx.shadowBlur = s.blur * k;
  ctx.shadowOffsetX = (s.x + FAR) * k;
  ctx.shadowOffsetY = s.y * k;
  ctx.fillStyle = "#000";
  ctx.fillRect(
    r.left - s.spread - FAR,
    r.top - s.spread,
    r.width + 2 * s.spread,
    r.height + 2 * s.spread,
  );
  ctx.restore();
}

/** The page's rotation in degrees, from the transform PageView gives its inner box. */
function pageRotation(wrapper: HTMLElement): number {
  const inner = wrapper.querySelector<HTMLElement>(".page-rotate-inner");
  const m = inner?.style.transform.match(/rotate\((\d+)deg\)/);
  return m ? Number(m[1]) % 360 : 0;
}

/** The first outer shadow of a computed `box-shadow`, or null. */
export function parseShadow(value: string): Shadow | null {
  if (!value || value === "none") return null;
  const first = splitTopLevel(value)[0];
  if (/\binset\b/.test(first)) return null;
  const colorMatch = first.match(/(rgba?|hsla?)\([^)]*\)|#[0-9a-f]+/i);
  const color = colorMatch ? colorMatch[0] : "rgba(0, 0, 0, 0.5)";
  const lengths = first
    .replace(colorMatch?.[0] ?? "", "")
    .trim()
    .split(/\s+/)
    .map((v) => parseFloat(v))
    .filter((v) => Number.isFinite(v));
  if (lengths.length < 2) return null;
  const [x, y, blur = 0, spread = 0] = lengths;
  return { color, x, y, blur, spread };
}

/** The url of a `url(...)` image value, or null. */
function cssUrl(image: string): string | null {
  const m = image.match(/url\((?:"|')?(.*?)(?:"|')?\)/);
  return m ? m[1] : null;
}

/** `to <side>` keywords as CSS angles. */
const SIDE_ANGLES: Record<string, number> = {
  top: 0,
  right: 90,
  bottom: 180,
  left: 270,
  "top right": 45,
  "right top": 45,
  "bottom right": 135,
  "right bottom": 135,
  "bottom left": 225,
  "left bottom": 225,
  "top left": 315,
  "left top": 315,
};

export interface GradientLine {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  stops: { offset: number; color: string }[];
}

/**
 * The geometry and stops of a computed `linear-gradient(...)` over a w×h box,
 * per CSS Images: the gradient line runs through the centre at the given
 * angle (0deg = up, clockwise), long enough that its ends' perpendiculars
 * touch the corners. Stops without a position are spread evenly between
 * their neighbours. Corner keywords are taken as 45° multiples, exact only
 * for a square box. Null for anything it can't read (repeating gradients,
 * lengths in px, a single colour).
 */
export function parseLinearGradient(
  image: string,
  w: number,
  h: number,
): GradientLine | null {
  const m = image.match(/^linear-gradient\((.*)\)$/);
  if (!m) return null;
  const parts = splitTopLevel(m[1]);
  let angle = 180;
  const head = parts[0];
  if (/^-?[\d.]+(deg|turn|rad|grad)$/.test(head)) {
    angle = toDegrees(head);
    parts.shift();
  } else if (head.startsWith("to ")) {
    const side = SIDE_ANGLES[head.slice(3).trim()];
    if (side === undefined) return null;
    angle = side;
    parts.shift();
  }
  if (parts.length < 2) return null;

  const stops: { offset: number | null; color: string }[] = [];
  for (const part of parts) {
    const pm = part.match(/^(.*?)\s+(-?[\d.]+)%$/);
    if (pm) stops.push({ color: pm[1], offset: Number(pm[2]) / 100 });
    else if (/\d(px|em|rem)$/.test(part)) return null;
    else stops.push({ color: part, offset: null });
  }
  if (stops[0].offset === null) stops[0].offset = 0;
  if (stops[stops.length - 1].offset === null)
    stops[stops.length - 1].offset = 1;
  for (let i = 1; i < stops.length - 1; i++) {
    if (stops[i].offset !== null) continue;
    let j = i;
    while (stops[j].offset === null) j++;
    const a = stops[i - 1].offset;
    const b = stops[j].offset;
    for (let n = i; n < j; n++)
      stops[n].offset = a + ((b - a) * (n - i + 1)) / (j - i + 1);
  }

  const rad = (angle * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = -Math.cos(rad);
  const len = Math.abs(w * dx) + Math.abs(h * dy);
  const cx = w / 2;
  const cy = h / 2;
  let prev = 0;
  return {
    x0: cx - (dx * len) / 2,
    y0: cy - (dy * len) / 2,
    x1: cx + (dx * len) / 2,
    y1: cy + (dy * len) / 2,
    // Canvas stops must be in [0, 1] and non-decreasing.
    stops: stops.map((s) => {
      prev = Math.max(prev, Math.min(Math.max(s.offset, 0), 1));
      return { offset: prev, color: s.color };
    }),
  };
}

function toDegrees(v: string): number {
  const n = parseFloat(v);
  if (v.endsWith("turn")) return n * 360;
  if (v.endsWith("grad")) return n * 0.9;
  if (v.endsWith("rad")) return (n * 180) / Math.PI;
  return n;
}

function linearGradient(
  ctx: CanvasRenderingContext2D,
  image: string,
  w: number,
  h: number,
): CanvasGradient | null {
  const line = parseLinearGradient(image, w, h);
  if (!line) return null;
  const g = ctx.createLinearGradient(line.x0, line.y0, line.x1, line.y1);
  try {
    for (const s of line.stops) g.addColorStop(s.offset, s.color);
  } catch {
    return null; // a colour canvas can't parse
  }
  return g;
}

/** An image wallpaper laid out like the body's: `cover`, centred, fixed. */
function drawCover(ctx: CanvasRenderingContext2D, img: HTMLImageElement) {
  const vw = innerWidth;
  const vh = innerHeight;
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  const scale = Math.max(vw / nw, vh / nh);
  ctx.drawImage(
    img,
    (vw - nw * scale) / 2,
    (vh - nh * scale) / 2,
    nw * scale,
    nh * scale,
  );
}

// ╍╍╍ Wallpaper image cache ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍
// Shared with the page-number colour sampler in glass_effect.ts. Keyed by the
// resolved url, so a wallpaper change reloads on the next request.

let _wpUrl: string | null = null;
let _wpImg: HTMLImageElement | null = null;
let _wpReady = false;
// Notified when a wallpaper image finishes decoding, so a resting ball can
// redraw once the pixels are actually there (the request that started the
// load got null).
const _wpReadyListeners = new Set<() => void>();

/**
 * Subscribe to wallpaper-decode-complete.
 *
 * @returns unsubscribe
 */
export function onWallpaperReady(fn: () => void): () => void {
  _wpReadyListeners.add(fn);
  return () => {
    _wpReadyListeners.delete(fn);
  };
}

/**
 * The decoded wallpaper image for `url`, or null while it loads (the load is
 * started by the first request; onWallpaperReady fires when it lands).
 */
export function wallpaperImage(url: string): HTMLImageElement | null {
  if (url !== _wpUrl) {
    _wpUrl = url;
    _wpReady = false;
    const img = new Image();
    img.crossOrigin = "anonymous"; // blob:/extension urls are same-origin
    img.onload = () => {
      if (_wpImg !== img) return;
      _wpReady = true;
      _wpReadyListeners.forEach((fn) => fn());
    };
    img.src = url;
    _wpImg = img;
    return null;
  }
  return _wpReady && _wpImg.naturalWidth ? _wpImg : null;
}
