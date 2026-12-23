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
 * clipped to the pane it scrolls in. Over those it repaints the SVG overlay
 * layers — search hits, then annotations (highlights, underlines, their
 * outlines, finished drawings) — from their elements' geometry and computed
 * style, so hover and selection shades and mid-transition values come along.
 * HTML overlays (comment cards, the text selection, a stroke being drawn)
 * are left out. See docs/liquid_glass.md "Safari and Firefox".
 */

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

/**
 * The SVG overlay layers of a pane, bottom first (search hits sit at z-index
 * 45 under the annotations' 50).
 */
const OVERLAY_LAYERS = [
  "svg.search-highlight-layer",
  "svg.annotation-svg-layer",
];

/** How far past an overlay group's fill box its strokes can reach, px. */
const STROKE_REACH = 24;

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

  constructor({
    images = true,
    onOverlayChange,
  }: { images?: boolean; onOverlayChange?: () => void } = {}) {
    this.#images = images;
    this.canvas = document.createElement("canvas");
    // Opaque: every pixel is painted, starting with the body background.
    this.#ctx = this.canvas.getContext("2d", { alpha: false })!;
    this.#overlayObserver = onOverlayChange
      ? new MutationObserver(onOverlayChange)
      : null;
  }

  /** Stop watching the overlay layers. */
  dispose() {
    this.#overlayObserver?.disconnect();
    this.#overlayObserver = null;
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
      const r = area.getBoundingClientRect();
      if (!overlaps(r, box, 0)) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.left, r.top, r.width, r.height);
      ctx.clip();
      paintPages(ctx, area, box, k);
      this.#paintOverlays(ctx, area, box);
      ctx.restore();
    }
  }

  /** The SVG overlay layers of one pane, over its pages. */
  #paintOverlays(
    ctx: CanvasRenderingContext2D,
    area: HTMLElement,
    box: CaptureBox,
  ) {
    for (const selector of OVERLAY_LAYERS) {
      for (const svg of area.querySelectorAll<SVGSVGElement>(selector)) {
        if (this.#overlayObserver && !this.#observed.has(svg)) {
          this.#observed.add(svg);
          this.#overlayObserver.observe(svg, {
            subtree: true,
            childList: true,
            attributes: true,
          });
        }
        if (paintOverlay(ctx, svg, box) && isAnimating(svg)) {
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
 * One SVG overlay layer: its marks that reach into the box, in document
 * order, placed through the layer's viewBox and on-screen box (which carries
 * a pinch's transform on the stage).
 *
 * @returns Whether anything of it reached into the box.
 */
function paintOverlay(
  ctx: CanvasRenderingContext2D,
  svg: SVGSVGElement,
  box: CaptureBox,
): boolean {
  if (!svg.firstElementChild) return false;
  const cs = getComputedStyle(svg);
  if (cs.display === "none" || cs.visibility === "hidden") return false;
  const alpha = Number(cs.opacity);
  if (!(alpha > 0)) return false;

  const r = svg.getBoundingClientRect();
  const vb = svg.viewBox.baseVal;
  let base = new DOMMatrix([1, 0, 0, 1, r.left, r.top]);
  if (vb && vb.width > 0 && vb.height > 0) {
    // preserveAspectRatio's default, xMidYMid meet.
    const s = Math.min(r.width / vb.width, r.height / vb.height);
    base = new DOMMatrix([
      s,
      0,
      0,
      s,
      r.left + (r.width - vb.width * s) / 2 - vb.x * s,
      r.top + (r.height - vb.height * s) / 2 - vb.y * s,
    ]);
  }

  let painted = false;
  for (const child of svg.children) {
    if (!overlaps(child.getBoundingClientRect(), box, STROKE_REACH)) continue;
    painted = true;
    paintSvgNode(ctx, child as SVGElement, base, alpha);
  }
  return painted;
}

/** An overlay element and what it holds, as the SVG renderer draws it. */
function paintSvgNode(
  ctx: CanvasRenderingContext2D,
  el: SVGElement,
  parent: DOMMatrix,
  parentAlpha: number,
) {
  const cs = getComputedStyle(el);
  if (cs.display === "none") return;
  const alpha = parentAlpha * Number(cs.opacity);
  if (!(alpha > 0)) return;

  let m = parent;
  const own = (el as SVGGraphicsElement).transform?.baseVal.consolidate();
  if (own) {
    const t = own.matrix;
    m = parent.multiply(new DOMMatrix([t.a, t.b, t.c, t.d, t.e, t.f]));
  }

  if (el instanceof SVGGElement) {
    for (const child of el.children) {
      paintSvgNode(ctx, child as SVGElement, m, alpha);
    }
    return;
  }
  if (cs.visibility === "hidden") return;

  let shape: Path2D;
  if (el instanceof SVGRectElement) {
    const w = el.width.baseVal.value;
    const h = el.height.baseVal.value;
    if (!(w > 0 && h > 0)) return;
    shape = new Path2D();
    const rx = el.rx.baseVal.value;
    const ry = el.ry.baseVal.value;
    const radius = Math.min(rx || ry, w / 2, h / 2);
    if (radius > 0 && typeof shape.roundRect === "function") {
      shape.roundRect(el.x.baseVal.value, el.y.baseVal.value, w, h, radius);
    } else {
      shape.rect(el.x.baseVal.value, el.y.baseVal.value, w, h);
    }
  } else if (el instanceof SVGPathElement) {
    const d = el.getAttribute("d");
    if (!d) return;
    shape = new Path2D(d);
  } else {
    return; // the layers draw nothing else
  }

  ctx.save();
  ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
  const fill = paint(cs.fill);
  if (fill) {
    ctx.globalAlpha = alpha * Number(cs.fillOpacity);
    ctx.fillStyle = fill;
    ctx.fill(shape, cs.fillRule === "evenodd" ? "evenodd" : "nonzero");
  }
  const stroke = paint(cs.stroke);
  const width = parseFloat(cs.strokeWidth);
  if (stroke && width > 0) {
    ctx.globalAlpha = alpha * Number(cs.strokeOpacity);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.lineCap = cs.strokeLinecap as CanvasLineCap;
    ctx.lineJoin =
      cs.strokeLinejoin === "round"
        ? "round"
        : cs.strokeLinejoin === "bevel"
          ? "bevel"
          : "miter";
    const dash = cs.strokeDasharray;
    if (dash && dash !== "none") {
      ctx.setLineDash(
        dash
          .split(/[\s,]+/)
          .map(parseFloat)
          .filter((v) => v >= 0),
      );
      ctx.lineDashOffset = parseFloat(cs.strokeDashoffset) || 0;
    }
    ctx.stroke(shape);
  }
  ctx.restore();
}

/** A computed fill or stroke as a canvas colour, or null for none. */
function paint(value: string): string | null {
  if (!value || value === "none" || value.startsWith("url(")) return null;
  if (value === "transparent" || value === "rgba(0, 0, 0, 0)") return null;
  return value;
}

/**
 * Whether a layer, or anything in it, has a transition or animation running.
 * A finished animation that fills forwards is still listed, so it counts
 * only while it plays.
 */
function isAnimating(svg: SVGSVGElement): boolean {
  if (typeof svg.getAnimations !== "function") return false;
  return svg
    .getAnimations({ subtree: true })
    .some((a) => a.playState === "running" || a.pending);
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

function overlaps(r: DOMRect, box: CaptureBox, pad: number): boolean {
  return (
    r.right + pad > box.left &&
    r.left - pad < box.left + box.size &&
    r.bottom + pad > box.top &&
    r.top - pad < box.top + box.size
  );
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

/** Split a CSS value on its top-level commas (not those inside parentheses). */
function splitTopLevel(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(value.slice(start).trim());
  return out;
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
