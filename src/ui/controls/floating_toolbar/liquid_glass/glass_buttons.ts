/**
 * GlassButtons — the liquid glass on the floating toolbar's tool buttons, so
 * they are made of the same glass as the ball. Owned by GlassEffect, which
 * mounts it with the ball and forwards it the style, the frost setting and
 * every "the page behind the glass changed" signal.
 *
 * Each button is a plain circle that keeps its DOM, its expand animation and
 * its hit-testing; only the material changes. Like the ball, it is drawn in
 * two parts:
 *   - the page behind it, bent along the rim, split by the dispersion,
 *     frosted and toned with the ball's numbers (glass_material.ts), and
 *   - a canvas child, `.glass-btn-canvas`, drawn by the ball's own shader:
 *     the faint tint, the lit rim and the elevation shadow.
 *
 * The ball's bezel is scaled to the button's radius (scaledBezel), so a
 * button is the same glass made smaller, not a stronger lens.
 *
 * How the page is bent depends on the engine, as for the ball:
 *   - Chromium ("refract"): the button's own backdrop-filter is an SVG
 *     refraction filter with a fixed map for a 40px circle, built once. The
 *     map lives in the button's local space, so it scales with the button's
 *     expand and hover transforms. The canvas never changes, so one frame is
 *     drawn and copied into every button.
 *   - Safari and Firefox ("capture"): the backdrop-filter is off, and the
 *     shader draws the whole interior from a copy of the page behind each
 *     button (backdrop_capture.ts), as it does for the ball. A copy is taken
 *     whenever the page behind may have changed (GlassEffect forwards the
 *     ball's triggers) and on every frame a button is moving (the expand,
 *     collapse and hover transitions).
 *   - Neither ("frost"): CSS frost, with the canvas over it.
 *
 * All buttons share one offscreen WebGL2 context: each frame is drawn there
 * and copied into the button's 2D canvas in the same task, so there is one
 * more context for the whole toolbar, not one per button.
 */

import { GlassRenderer } from "./glass_renderer.js";
import { BackdropCapture } from "./backdrop_capture.js";
import { buildBezelLUT, renderDisplacementMap } from "./refraction_map.js";
import {
  BALL_R,
  FROST,
  REFRACTION,
  preBendBlur,
  refractionFilterMarkup,
  scaledBezel,
} from "./glass_material.js";
import type { GlassStyleUniforms } from "./glass_material.js";
import type { GooState } from "./goo_state.js";

/** Tool-button CSS size, px (see .tool-btn). */
const BUTTON_SIZE = 40;
const BUTTON_R = BUTTON_SIZE / 2;
/**
 * Room around a button for its shadow, px (see .glass-btn-canvas inset).
 * The key shadow, scaled to the button, reaches (SHADOW_KEY_Y +
 * 3 * SHADOW_KEY_SIGMA) * 20/35 = 12.6px below the body (glass_shaders.ts).
 */
const MARGIN = 16;
/** The canvas layer, CSS px square. */
const LAYER = BUTTON_SIZE + 2 * MARGIN;
/**
 * Raster px per CSS px of the Chromium map. Built once, so it can be
 * generous: a hovered first button is drawn at 1.155× on a 2× display.
 */
const MAP_RES = 3;
const FILTER_ID = "hover-glass-button-refraction";
/** Frames copied after the last trigger; see GlassEffect's CAPTURE_TRAIL_FRAMES. */
const TRAIL_FRAMES = 3;

/** How the page behind the buttons is bent; see the module comment. */
export type GlassButtonsMode = "refract" | "capture" | "frost";

/** The button, as the shader's two-circle field: one circle, no blob. */
const CIRCLE: ReturnType<GooState["sample"]> = {
  ballX: LAYER / 2,
  ballY: LAYER / 2,
  ballR: BUTTON_R,
  blobX: LAYER / 2,
  blobY: LAYER / 2,
  blobR: 0,
  // Any positive k leaves the circle exact: the blob's distance is always
  // the ball's plus its radius, so the smooth-min never blends.
  k: 1e-3,
  bump: 0,
};

interface Item {
  btn: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  /** Box and dpr of the button's last copy (capture mode). */
  sig: string;
}

export interface GlassButtonsOptions {
  /** Carries data-glass-buttons, which liquid_glass.css keys off. */
  wrapper: HTMLElement;
  buttons: HTMLElement[];
  mode: GlassButtonsMode;
  /** The frost setting, CSS px. */
  frost: number;
  style: GlassStyleUniforms;
}

export class GlassButtons {
  #wrapper: HTMLElement;
  #buttons: HTMLElement[];
  #mode: GlassButtonsMode;
  #frost: number;
  #style: GlassStyleUniforms;
  #glCanvas = document.createElement("canvas");
  #renderer: GlassRenderer | null = null;
  #items: Item[] = [];
  #svg: SVGSVGElement | null = null;
  #feFrost: SVGFEGaussianBlurElement | null = null;
  #capture: BackdropCapture | null = null;
  /** The page behind the buttons may have changed since the last copies. */
  #dirty = true;
  #raf: number | null = null;
  #trail = 0;
  #onTransition = (e: TransitionEvent) => {
    if (this.#items.some((i) => i.btn === e.target)) this.#wake(TRAIL_FRAMES);
  };

  constructor({ wrapper, buttons, mode, frost, style }: GlassButtonsOptions) {
    this.#wrapper = wrapper;
    this.#buttons = buttons;
    this.#mode = mode;
    this.#frost = frost;
    this.#style = style;
  }

  /** @returns false when WebGL2 is unavailable (the buttons stay as they were). */
  mount(): boolean {
    const renderer = new GlassRenderer(this.#glCanvas, () => {
      this.#dirty = true;
      this.#draw();
    });
    if (!renderer.init()) {
      renderer.destroy();
      return false;
    }
    this.#renderer = renderer;
    const dpr = window.devicePixelRatio || 1;
    renderer.resize(LAYER, LAYER, dpr);
    renderer.setFrost(this.#frost);
    // The glow and shadow shrink with the button, and the outline goes all
    // the way round; see u_soft and u_ring in glass_shaders.ts.
    renderer.setSoftScale(BUTTON_R / BALL_R);
    renderer.setEvenRing(true);

    const bezel = scaledBezel(BUTTON_R);
    const { lut, maxDisp } = buildBezelLUT(bezel);
    if (!(maxDisp > 0)) this.#mode = "frost";
    if (this.#mode === "refract") this.#mountRefraction(lut, maxDisp, bezel);
    if (this.#mode === "capture") {
      renderer.setRefraction({
        lut,
        bezelWidth: bezel.bezelWidth,
        frost: [FROST.saturate, FROST.contrast, FROST.brightness],
        dispersion: REFRACTION.dispersion,
      });
      this.#capture = this.#newCapture(true);
    }

    for (const btn of this.#buttons) {
      const canvas = document.createElement("canvas");
      canvas.className = "glass-btn-canvas";
      canvas.width = canvas.height = Math.round(LAYER * dpr);
      btn.prepend(canvas);
      this.#items.push({ btn, canvas, ctx: canvas.getContext("2d")!, sig: "" });
      if (this.#mode === "capture") {
        btn.addEventListener("transitionrun", this.#onTransition);
        btn.addEventListener("transitionend", this.#onTransition);
        btn.addEventListener("transitioncancel", this.#onTransition);
      }
    }
    this.#wrapper.dataset.glassButtons = this.#mode;
    this.#draw();
    return true;
  }

  /**
   * Chromium: the fixed map for a 40px circle and the filter that bends the
   * page through it, the ball's chain at the button's size.
   */
  #mountRefraction(
    lut: Float64Array,
    maxDisp: number,
    bezel: ReturnType<typeof scaledBezel>,
  ) {
    const map = renderDisplacementMap({
      cssSize: BUTTON_SIZE,
      res: MAP_RES,
      sdf: (x, y) => Math.hypot(x - BUTTON_R, y - BUTTON_R) - BUTTON_R,
      lut,
      maxDisp,
      bezelWidth: bezel.bezelWidth,
    });
    if (!map) {
      this.#mode = "frost";
      return;
    }
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.style.position = "absolute";
    svg.style.width = "0";
    svg.style.height = "0";
    svg.innerHTML = `<defs>${refractionFilterMarkup(FILTER_ID, BUTTON_SIZE, this.#frost)}</defs>`;
    svg.querySelector("feImage")!.setAttribute("href", map.url);
    for (const el of svg.querySelectorAll("feDisplacementMap")) {
      el.setAttribute("scale", String(map.scale * Number(el.dataset.k)));
    }
    this.#feFrost = svg.querySelector("feGaussianBlur");
    document.body.appendChild(svg);
    this.#svg = svg;
  }

  #newCapture(images: boolean) {
    return new BackdropCapture({
      images,
      onOverlayChange: () => this.kick(),
      onLayoutChange: () => this.sync(),
    });
  }

  destroy() {
    if (this.#raf !== null) cancelAnimationFrame(this.#raf);
    this.#raf = null;
    for (const { btn, canvas } of this.#items) {
      btn.removeEventListener("transitionrun", this.#onTransition);
      btn.removeEventListener("transitionend", this.#onTransition);
      btn.removeEventListener("transitioncancel", this.#onTransition);
      canvas.remove();
    }
    this.#items = [];
    this.#capture?.dispose();
    this.#capture = null;
    this.#svg?.remove();
    this.#svg = null;
    this.#feFrost = null;
    this.#renderer?.destroy();
    this.#renderer = null;
    delete this.#wrapper.dataset.glassButtons;
  }

  // ╍╍╍ Forwarded from GlassEffect ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  setStyle(style: GlassStyleUniforms) {
    this.#style = style;
    // A night-mode flip also swaps the page behind.
    this.#dirty = true;
    this.#draw();
  }

  setFrost(px: number) {
    this.#frost = px;
    this.#feFrost?.setAttribute("stdDeviation", String(preBendBlur(px)));
    this.#renderer?.setFrost(px);
    this.#dirty = true;
    this.#draw();
  }

  /** Something behind the buttons may have changed: copy it on the next frames. */
  kick() {
    if (!this.#capture) return;
    this.#dirty = true;
    this.#wake(TRAIL_FRAMES);
  }

  /** The pages were laid out again: copy them now, before this frame paints. */
  sync() {
    if (!this.#capture) return;
    this.#dirty = true;
    this.#draw();
  }

  /** Re-check devicePixelRatio (window moved across displays, zoom). */
  handleResize() {
    const dpr = window.devicePixelRatio || 1;
    if (!this.#renderer || dpr === this.#renderer.dpr) return;
    this.#renderer.resize(LAYER, LAYER, dpr);
    for (const { canvas } of this.#items) {
      canvas.width = canvas.height = Math.round(LAYER * dpr);
    }
    this.#dirty = true;
    for (const item of this.#items) item.sig = "";
    this.#draw();
  }

  // ╍╍╍ Drawing ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  #wake(frames: number) {
    this.#trail = Math.max(this.#trail, frames);
    if (this.#raf !== null) return;
    const tick = () => {
      this.#raf = null;
      this.#draw();
      // Keep going while a button is mid-transition: each frame moves it
      // over a different patch of page.
      const moving = this.#items.some(
        ({ btn }) => btn.getAnimations?.().length > 0,
      );
      if (moving || --this.#trail > 0) {
        this.#raf = requestAnimationFrame(tick);
      }
    };
    this.#raf = requestAnimationFrame(tick);
  }

  #draw() {
    const r = this.#renderer;
    if (!r) return;
    if (this.#capture) {
      this.#drawCaptured(r);
      return;
    }
    // Nothing on the canvas depends on where a button is: one frame for all.
    r.render(CIRCLE, this.#style);
    for (const { canvas, ctx } of this.#items) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(this.#glCanvas, 0, 0, canvas.width, canvas.height);
    }
    this.#dirty = false;
  }

  /**
   * Copy the page behind each visible button whose box moved or whose page
   * changed, and draw the button over it. The copy covers the canvas's
   * on-screen box, transforms included, so it lines up with the canvas
   * however the button is scaled.
   */
  #drawCaptured(r: GlassRenderer) {
    const dpr = r.dpr;
    let animating = false;
    for (const item of this.#items) {
      const rect = item.canvas.getBoundingClientRect();
      // Collapsed (scale 0) or off screen (auto-hidden): nothing to draw.
      if (
        rect.width < 1 ||
        rect.left >= innerWidth ||
        rect.top >= innerHeight ||
        rect.right <= 0 ||
        rect.bottom <= 0
      ) {
        item.sig = "";
        continue;
      }
      const box = { left: rect.left, top: rect.top, size: rect.width };
      const sig = `${box.left},${box.top},${box.size},${dpr}`;
      if (!this.#dirty && sig === item.sig) continue;
      item.sig = sig;
      this.#capture.capture(box, dpr);
      animating ||= this.#capture.animating;
      try {
        r.uploadBackdrop(this.#capture.canvas);
      } catch (err) {
        // A cross-origin wallpaper without CORS taints the copy for good.
        // Start over without images, as the ball does.
        console.warn("[hover] glass backdrop unreadable, dropping images", err);
        this.#capture.dispose();
        this.#capture = this.#newCapture(false);
        item.sig = "";
        this.#wake(1);
        continue;
      }
      r.render(CIRCLE, this.#style);
      const { canvas, ctx } = item;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(this.#glCanvas, 0, 0, canvas.width, canvas.height);
    }
    this.#dirty = false;
    // An overlay fading behind a button: keep copying until it settles.
    if (animating) this.#wake(TRAIL_FRAMES);
  }
}
