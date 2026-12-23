/**
 * Overlay painting for the glass ball's page copy (backdrop_capture.ts): the
 * layers the viewer puts over a page's canvas, redrawn into the copy from
 * the DOM as the browser lays it out and styles it.
 *
 * - SVG layers (search hits, annotations): each rect or path is redrawn from
 *   its geometry, its `transform` and its computed fill, stroke and opacity.
 * - Comment cards (HTML): each visible box is redrawn from its laid-out
 *   rectangle and computed style — outer shadow, frosted backdrop, colour,
 *   inset glow — then its text, word by word where the browser put each
 *   word, or its icon.
 *
 * Reading computed style means hover and selected shades, night colours and
 * values mid-transition all come from the CSS, with nothing to keep in step.
 */

import type { CaptureBox } from "./backdrop_capture.js";

/** Where the copy is being drawn. */
export interface Surface {
  ctx: CanvasRenderingContext2D;
  /** The copy's own canvas, read back for a card's frosted backdrop. */
  canvas: HTMLCanvasElement;
  box: CaptureBox;
  /** Device px per CSS px. */
  k: number;
}

/**
 * The overlay layers of a pane, bottom first: search hits (z-index 45),
 * annotations (50), comment cards (--z-dropdown, 100).
 */
export const OVERLAY_LAYERS = [
  "svg.search-highlight-layer",
  "svg.annotation-svg-layer",
  ".comments-container",
];

/** How far past an overlay's box its strokes or shadow can reach, px. */
const OVERLAY_REACH = 24;

/**
 * Paint one overlay layer (an element OVERLAY_LAYERS matches).
 *
 * @returns Whether anything of it reached into the box.
 */
export function paintOverlayLayer(s: Surface, layer: Element): boolean {
  if (layer instanceof SVGSVGElement) return paintSvgLayer(s, layer);
  if (layer instanceof HTMLElement) return paintComments(s, layer);
  return false;
}

/**
 * Whether a layer, or anything in it, has a transition or animation running.
 * A finished animation that fills forwards is still listed, so it counts
 * only while it plays.
 */
export function isAnimating(layer: Element): boolean {
  if (typeof layer.getAnimations !== "function") return false;
  return layer
    .getAnimations({ subtree: true })
    .some((a) => a.playState === "running" || a.pending);
}

export function overlaps(r: DOMRect, box: CaptureBox, pad: number): boolean {
  return (
    r.right + pad > box.left &&
    r.left - pad < box.left + box.size &&
    r.bottom + pad > box.top &&
    r.top - pad < box.top + box.size
  );
}

// ╍╍╍ SVG layers ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

/**
 * One SVG layer: its marks that reach into the box, in document order,
 * placed through the layer's viewBox and on-screen box (which carries a
 * pinch's transform on the stage).
 */
function paintSvgLayer(s: Surface, svg: SVGSVGElement): boolean {
  if (!svg.firstElementChild) return false;
  const cs = getComputedStyle(svg);
  if (cs.display === "none" || cs.visibility === "hidden") return false;
  const alpha = Number(cs.opacity);
  if (!(alpha > 0)) return false;

  const base = svgPlacement(svg);
  let painted = false;
  for (const child of svg.children) {
    if (!overlaps(child.getBoundingClientRect(), s.box, OVERLAY_REACH)) {
      continue;
    }
    painted = true;
    paintSvgNode(s.ctx, child as SVGElement, base, alpha);
  }
  return painted;
}

/** An outer `<svg>`'s user space in viewport CSS px. */
function svgPlacement(svg: SVGSVGElement): DOMMatrix {
  const r = svg.getBoundingClientRect();
  const vb = svg.viewBox.baseVal;
  if (!vb || !(vb.width > 0 && vb.height > 0)) {
    return new DOMMatrix([1, 0, 0, 1, r.left, r.top]);
  }
  // preserveAspectRatio's default, xMidYMid meet.
  const s = Math.min(r.width / vb.width, r.height / vb.height);
  return new DOMMatrix([
    s,
    0,
    0,
    s,
    r.left + (r.width - vb.width * s) / 2 - vb.x * s,
    r.top + (r.height - vb.height * s) / 2 - vb.y * s,
  ]);
}

/** An SVG element and what it holds, as the SVG renderer draws it. */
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

  if (el instanceof SVGGElement || el instanceof SVGSVGElement) {
    for (const child of el.children) {
      paintSvgNode(ctx, child as SVGElement, m, alpha);
    }
    return;
  }
  if (cs.visibility === "hidden") return;

  const shape = svgShape(el);
  if (!shape) return;

  ctx.save();
  ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
  const fill = paintColor(cs.fill);
  if (fill) {
    ctx.globalAlpha = alpha * Number(cs.fillOpacity);
    ctx.fillStyle = fill;
    ctx.fill(shape, cs.fillRule === "evenodd" ? "evenodd" : "nonzero");
  }
  const stroke = paintColor(cs.stroke);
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

/** The outline of a basic SVG shape in its user space, or null for others. */
function svgShape(el: SVGElement): Path2D | null {
  if (el instanceof SVGRectElement) {
    const w = el.width.baseVal.value;
    const h = el.height.baseVal.value;
    if (!(w > 0 && h > 0)) return null;
    const r = el.rx.baseVal.value || el.ry.baseVal.value;
    const p = new Path2D();
    addRoundRect(p, el.x.baseVal.value, el.y.baseVal.value, w, h, [r, r, r, r]);
    return p;
  }
  if (el instanceof SVGPathElement) {
    const d = el.getAttribute("d");
    return d ? new Path2D(d) : null;
  }
  if (el instanceof SVGPolylineElement || el instanceof SVGPolygonElement) {
    const pts = Array.from(el.points);
    if (pts.length < 2) return null;
    const p = new Path2D();
    pts.forEach((pt, i) => (i ? p.lineTo(pt.x, pt.y) : p.moveTo(pt.x, pt.y)));
    if (el instanceof SVGPolygonElement) p.closePath();
    return p;
  }
  if (el instanceof SVGCircleElement) {
    const r = el.r.baseVal.value;
    if (!(r > 0)) return null;
    const p = new Path2D();
    p.arc(el.cx.baseVal.value, el.cy.baseVal.value, r, 0, Math.PI * 2);
    return p;
  }
  return null;
}

/** A computed fill or stroke as a canvas colour, or null for none. */
function paintColor(value: string): string | null {
  if (!value || value === "none" || value.startsWith("url(")) return null;
  if (value === "transparent" || value === "rgba(0, 0, 0, 0)") return null;
  return value;
}

// ╍╍╍ Comment cards ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

/**
 * The comment cards of a pane's container. A card shows either its text box
 * or, where the margin is too narrow, a tab with an icon (and the text box
 * beside it when the tab is clicked open). The hover-only edit and delete
 * buttons are left out: the pointer can't be over a card under the ball.
 */
function paintComments(s: Surface, container: HTMLElement): boolean {
  if (!container.firstElementChild) return false;
  const cs = getComputedStyle(container);
  if (cs.display === "none" || cs.visibility === "hidden") return false;
  const alpha = Number(cs.opacity);
  if (!(alpha > 0)) return false;

  let painted = false;
  for (const card of container.children) {
    if (!(card instanceof HTMLElement)) continue;
    const cardAlpha = alpha * Number(getComputedStyle(card).opacity);
    if (!(cardAlpha > 0)) continue;
    const tab = card.querySelector<HTMLElement>(".comment-collapsed-indicator");
    const body = card.querySelector<HTMLElement>(".comment-expanded-content");
    for (const part of [tab, body]) {
      if (!part) continue;
      const r = part.getBoundingClientRect();
      if (!r.width || !overlaps(r, s.box, OVERLAY_REACH)) continue;
      const pcs = getComputedStyle(part);
      if (pcs.display === "none" || pcs.visibility === "hidden") continue;
      const a = cardAlpha * Number(pcs.opacity);
      if (!(a > 0)) continue;
      painted = true;
      s.ctx.save();
      s.ctx.globalAlpha = a;
      const clip = paintBox(s, r, pcs);
      s.ctx.clip(clip);
      if (part === body) {
        const text = part.querySelector<HTMLElement>(".comment-text");
        if (text) paintText(s.ctx, text);
      } else {
        const icon = part.querySelector<SVGSVGElement>("svg");
        if (icon) paintSvgNode(s.ctx, icon, svgPlacement(icon), a);
      }
      s.ctx.restore();
    }
  }
  return painted;
}

/**
 * An HTML box's own painting, in CSS order: outer shadows, the frosted
 * backdrop, the background colour, inset shadows. Borders and background
 * images are not read: the cards have none.
 *
 * @returns The box's rounded outline, to clip its content to.
 */
function paintBox(s: Surface, r: DOMRect, cs: CSSStyleDeclaration): Path2D {
  const { ctx } = s;
  const radii = [
    cs.borderTopLeftRadius,
    cs.borderTopRightRadius,
    cs.borderBottomRightRadius,
    cs.borderBottomLeftRadius,
  ].map((v) => parseFloat(v) || 0);
  const outline = new Path2D();
  addRoundRect(outline, r.left, r.top, r.width, r.height, radii);

  const shadows = parseShadows(cs.boxShadow);
  // CSS lists shadows front to back.
  for (const sh of [...shadows].reverse()) {
    if (!sh.inset) paintOuterShadow(s, r, radii, sh);
  }

  const filter =
    cs.backdropFilter ||
    (cs as unknown as { webkitBackdropFilter?: string }).webkitBackdropFilter;
  if (filter && filter !== "none") paintFrost(s, r, outline, filter);

  const bg = paintColor(cs.backgroundColor);
  if (bg) {
    ctx.fillStyle = bg;
    ctx.fill(outline);
  }

  for (const sh of [...shadows].reverse()) {
    if (sh.inset) paintInsetShadow(s, r, radii, outline, sh);
  }
  return outline;
}

/**
 * Canvas shadows are cast by a shape, so each is drawn by filling its shape
 * far off to the side and offsetting only the shadow back into place.
 * Shadow lengths ignore the transform, hence `k`.
 */
const FAR = 100000;

/** An outer box-shadow, outside the box only (as CSS clips it). */
function paintOuterShadow(
  s: Surface,
  r: DOMRect,
  radii: number[],
  sh: BoxShadow,
) {
  const { ctx, k } = s;
  const reach = sh.blur * 2 + sh.spread + Math.abs(sh.x) + Math.abs(sh.y);
  ctx.save();
  const outside = new Path2D();
  outside.rect(
    r.left - reach,
    r.top - reach,
    r.width + reach * 2,
    r.height + reach * 2,
  );
  addRoundRect(outside, r.left, r.top, r.width, r.height, radii);
  ctx.clip(outside, "evenodd");
  const shape = new Path2D();
  addRoundRect(
    shape,
    r.left - sh.spread - FAR,
    r.top - sh.spread,
    r.width + sh.spread * 2,
    r.height + sh.spread * 2,
    radii.map((v) => (v > 0 ? v + sh.spread : 0)),
  );
  castShadow(ctx, shape, "nonzero", sh, k);
  ctx.restore();
}

/** An inset box-shadow: the shadow of everything outside a shrunken box. */
function paintInsetShadow(
  s: Surface,
  r: DOMRect,
  radii: number[],
  outline: Path2D,
  sh: BoxShadow,
) {
  const { ctx, k } = s;
  const reach = sh.blur * 2 + Math.abs(sh.x) + Math.abs(sh.y) + 10;
  ctx.save();
  ctx.clip(outline);
  const shape = new Path2D();
  shape.rect(
    r.left - reach - FAR,
    r.top - reach,
    r.width + reach * 2,
    r.height + reach * 2,
  );
  addRoundRect(
    shape,
    r.left + sh.spread - FAR,
    r.top + sh.spread,
    Math.max(0, r.width - sh.spread * 2),
    Math.max(0, r.height - sh.spread * 2),
    radii.map((v) => Math.max(0, v - sh.spread)),
  );
  castShadow(ctx, shape, "evenodd", sh, k);
  ctx.restore();
}

function castShadow(
  ctx: CanvasRenderingContext2D,
  shape: Path2D,
  rule: CanvasFillRule,
  sh: BoxShadow,
  k: number,
) {
  ctx.shadowColor = sh.color;
  ctx.shadowBlur = sh.blur * k;
  ctx.shadowOffsetX = (sh.x + FAR) * k;
  ctx.shadowOffsetY = sh.y * k;
  ctx.fillStyle = "#000";
  ctx.fill(shape, rule);
}

/** Reused for the frost's downsampling. */
let _frostA: HTMLCanvasElement | null = null;
let _frostB: HTMLCanvasElement | null = null;

/**
 * A `backdrop-filter` of `blur()` and `brightness()`, over the copy as
 * painted so far. Canvas filters can't do it (Safari ignores
 * `ctx.filter`), so the blur is a box downsampling by halves, scaled back up
 * smoothly: a Gaussian of about the same width. Brightness adds the image
 * onto itself. Other filter functions are left out.
 */
function paintFrost(s: Surface, r: DOMRect, outline: Path2D, filter: string) {
  const { ctx, canvas, box, k } = s;
  const blur = parseFloat(filter.match(/blur\(([\d.]+)px\)/)?.[1] ?? "0");
  const bright = parseFloat(
    filter.match(/brightness\(([\d.]+)(%?)\)/)?.[1] ?? "1",
  );
  const brightness = /brightness\([\d.]+%\)/.test(filter)
    ? bright / 100
    : bright;

  // The box in the copy's device px, within the canvas.
  const x0 = Math.max(0, Math.floor((r.left - box.left) * k));
  const y0 = Math.max(0, Math.floor((r.top - box.top) * k));
  const x1 = Math.min(canvas.width, Math.ceil((r.right - box.left) * k));
  const y1 = Math.min(canvas.height, Math.ceil((r.bottom - box.top) * k));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return;

  // A box of width f then a tent of width 2f: sigma near f / 2.
  const sigma = blur * k;
  const halvings =
    sigma > 0.5 ? Math.max(1, Math.round(Math.log2(sigma * 2))) : 0;
  let src: CanvasImageSource = canvas;
  let sx = x0;
  let sy = y0;
  let sw = w;
  let sh = h;
  if (halvings > 0) {
    _frostA ??= document.createElement("canvas");
    _frostB ??= document.createElement("canvas");
    for (const c of [_frostA, _frostB]) {
      if (c.width < Math.ceil(w / 2) || c.height < Math.ceil(h / 2)) {
        c.width = Math.max(c.width, Math.ceil(w / 2));
        c.height = Math.max(c.height, Math.ceil(h / 2));
      }
    }
    let dst = _frostA;
    for (let i = 0; i < halvings; i++) {
      const dw = Math.max(1, Math.ceil(sw / 2));
      const dh = Math.max(1, Math.ceil(sh / 2));
      const dctx = dst.getContext("2d")!;
      dctx.imageSmoothingEnabled = true;
      dctx.clearRect(0, 0, dw, dh);
      dctx.drawImage(src, sx, sy, sw, sh, 0, 0, dw, dh);
      src = dst;
      sx = 0;
      sy = 0;
      sw = dw;
      sh = dh;
      dst = dst === _frostA ? _frostB : _frostA;
    }
  }
  // Brighten the small image rather than the full-size one: same result.
  const brightenSmall = brightness > 1 && src !== canvas;
  if (brightenSmall) {
    const sctx = (src as HTMLCanvasElement).getContext("2d")!;
    sctx.globalCompositeOperation = "lighter";
    sctx.globalAlpha = Math.min(1, brightness - 1);
    sctx.drawImage(src, 0, 0, sw, sh, 0, 0, sw, sh);
    sctx.globalCompositeOperation = "source-over";
    sctx.globalAlpha = 1;
  }

  ctx.save();
  ctx.clip(outline);
  ctx.imageSmoothingEnabled = true;
  const dx = box.left + x0 / k;
  const dy = box.top + y0 / k;
  ctx.drawImage(src, sx, sy, sw, sh, dx, dy, w / k, h / k);
  if (brightness > 1 && !brightenSmall) {
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha *= Math.min(1, brightness - 1);
    ctx.drawImage(src, sx, sy, sw, sh, dx, dy, w / k, h / k);
  }
  ctx.restore();
}

/** The words of a text box, where the browser laid them out. */
interface TextLayout {
  key: string;
  font: string;
  /** Baseline below a word's box top, CSS px. */
  ascent: number;
  /** Each word's left and top in the box's unscrolled layout, CSS px. */
  words: { text: string; x: number; y: number }[];
}

const _layouts = new WeakMap<HTMLElement, TextLayout>();

/**
 * A text box's words, each drawn at the place the browser put it: no
 * re-wrapping, so lines break where they do on screen. Positions are
 * measured once per text, width and font, and kept relative to the box, so
 * scrolling and moving it reuse them. Clipped to the box's padding box (its
 * overflow is scrolled).
 */
function paintText(ctx: CanvasRenderingContext2D, el: HTMLElement) {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height || !el.offsetWidth) return;
  const cs = getComputedStyle(el);
  const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  // A pinch scales the stage: layout px to viewport px.
  const scale = r.width / el.offsetWidth;
  const key = `${el.textContent}|${el.offsetWidth}|${font}`;

  let layout = _layouts.get(el);
  if (!layout || layout.key !== key) {
    layout = measureText(ctx, el, r, scale, font, key);
    _layouts.set(el, layout);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(r.left, r.top, r.width, r.height);
  ctx.clip();
  ctx.translate(r.left, r.top);
  ctx.scale(scale, scale);
  ctx.font = font;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.fillStyle = cs.color;
  const top = el.scrollTop;
  const left = el.scrollLeft;
  const visibleBottom = el.clientHeight + top;
  for (const w of layout.words) {
    if (w.y > visibleBottom || w.y + layout.ascent * 2 < top) continue;
    ctx.fillText(w.text, w.x - left, w.y - top + layout.ascent);
  }
  ctx.restore();
}

function measureText(
  ctx: CanvasRenderingContext2D,
  el: HTMLElement,
  r: DOMRect,
  scale: number,
  font: string,
  key: string,
): TextLayout {
  ctx.save();
  ctx.font = font;
  const m = ctx.measureText("Hg");
  ctx.restore();
  const ascent = m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent;

  const words: TextLayout["words"] = [];
  const range = document.createRange();
  const at = (rect: DOMRect) => ({
    x: (rect.left - r.left) / scale + el.scrollLeft,
    y: (rect.top - r.top) / scale + el.scrollTop,
  });
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const data = node.nodeValue ?? "";
    for (const match of data.matchAll(/\S+/g)) {
      const start = match.index!;
      const end = start + match[0].length;
      range.setStart(node, start);
      range.setEnd(node, end);
      const rects = range.getClientRects();
      if (rects.length === 1) {
        words.push({ text: match[0], ...at(rects[0]) });
        continue;
      }
      // Broken across lines (a word longer than the box): letter by letter.
      for (let i = start; i < end; i++) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const cr = range.getClientRects()[0];
        if (cr) words.push({ text: data[i], ...at(cr) });
      }
    }
  }
  return { key, font, ascent, words };
}

// ╍╍╍ CSS readers ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

/** One shadow of a computed `box-shadow`, lengths in px. */
export interface BoxShadow {
  color: string;
  x: number;
  y: number;
  blur: number;
  spread: number;
  inset: boolean;
}

/** Every shadow of a computed `box-shadow`, front first; [] for none. */
export function parseShadows(value: string): BoxShadow[] {
  if (!value || value === "none") return [];
  const out: BoxShadow[] = [];
  for (const part of splitTopLevel(value)) {
    const inset = /\binset\b/.test(part);
    const colorMatch = part.match(/(rgba?|hsla?)\([^)]*\)|#[0-9a-f]+/i);
    const color = colorMatch ? colorMatch[0] : "rgba(0, 0, 0, 0.5)";
    const lengths = part
      .replace(colorMatch?.[0] ?? "", "")
      .replace(/\binset\b/, "")
      .trim()
      .split(/\s+/)
      .map((v) => parseFloat(v))
      .filter((v) => Number.isFinite(v));
    if (lengths.length < 2) continue;
    const [x, y, blur = 0, spread = 0] = lengths;
    out.push({ color, x, y, blur, spread, inset });
  }
  return out;
}

/** Split a CSS value on its top-level commas (not those inside parentheses). */
export function splitTopLevel(value: string): string[] {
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

/** A rounded rectangle, corners clockwise from top-left. */
function addRoundRect(
  p: Path2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radii: number[],
) {
  if (radii.some((v) => v > 0) && typeof p.roundRect === "function") {
    const max = Math.min(w, h) / 2;
    p.roundRect(
      x,
      y,
      w,
      h,
      radii.map((v) => Math.min(Math.max(0, v), max)),
    );
  } else {
    p.rect(x, y, w, h);
  }
}
