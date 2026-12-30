/**
 * GlassEffect — controller for the liquid-glass rendering of the floating
 * ball. Owned by the FloatingToolbar facade; fed pointer/drag events by the
 * DragController (all calls are no-ops while disabled).
 *
 * Two layers are inserted into the goo container when enabled:
 *   1. `.glass-backdrop` — a div carrying the native backdrop-filter blur.
 *      This is what makes the glass "see" the live page behind it (PDF
 *      canvases, night mode and all) without any texture capture.
 *      On Chromium the frost is routed through an SVG feDisplacementMap
 *      filter that adds physically-derived refraction and masks itself to
 *      the smooth-min field (see refraction_map.js). Where that filter
 *      isn't available (Safari, Firefox) the layer is off, and the canvas
 *      below draws what it would have shown.
 *   2. `.glass-canvas`  — the WebGL2 pass drawing silhouette tint, the lit
 *      edge rim and drop shadow from the same two-circle field (see
 *      glass_shaders.js). On Safari and Firefox it also draws the page
 *      behind the glass, bent along the rim, frosted and toned, from a copy
 *      of the page (backdrop_capture.ts) refreshed whenever the page or the
 *      ball moves.
 *
 * Rendering is on-demand: a rAF loop runs only while the goo physics are
 * unsettled (drag, spring return, click impulse); idle cost is one cached
 * frame and a static circular clip.
 *
 * The SVG #goo path is untouched — toggling this feature off restores the
 * original implementation (CSS switches on wrapper[data-glass]).
 */

import { Config, GLASS_FROST_RANGE } from "../../../settings/config.js";
import { GooState } from "./goo_state.js";
import { GlowState } from "./glow_state.js";
import { GlassRenderer } from "./glass_renderer.js";
import { fieldContourPath, circlePath } from "./metaball_path.js";
import {
  buildBezelLUT,
  metaballSdf,
  renderDisplacementMap,
  supportsSvgBackdropFilter,
} from "./refraction_map.js";
import type { BezelLUTOptions } from "./refraction_map.js";
import {
  BackdropCapture,
  onWallpaperReady,
  wallpaperImage,
} from "./backdrop_capture.js";
import { sampleLuminance } from "../../../../viewer/page_luminance.js";

/** Goo container CSS size, px (see .goo-container). */
const CONTAINER_SIZE = 80;
/** Layer overdraw margin around the container, px (see .glass-backdrop/.glass-canvas inset). */
const MARGIN = 60;
/** Visible ball radius, px — matches the SVG path's 70px gradient body. */
const BALL_R = 35;
/**
 * Pointer-normalization padding used by DragController.#computeGooPosition.
 * Normalized coords (0–100) span the container rect expanded by this much
 * on each side; keep in sync with the `padding` constant there.
 */
const EXPANDED_PAD = 45;

/** Night-mode glass tint when the user's ball style doesn't persist. Tunable. */
const NIGHT_TINT_A = [0.6, 0.64, 0.69];
const NIGHT_TINT_B = [0.23, 0.25, 0.28];
const NIGHT_GRAD_DEG = 140;

/**
 * Rim-refraction knobs (Chromium only; see refraction_map.js for the
 * physics). The bezel LUT (the expensive Snell trace) is fixed; every
 * animation frame re-splats it over the live metaball SDF, so the
 * refraction rides the whole goo — ball, blob and bridge.
 * All lengths are CSS px. Tunable.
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
const REFRACTION: BezelLUTOptions & {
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
  // Baked into the SVG filter, and into FROST below for the shader; mirror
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
const REFRACTION_FILTER_ID = "hover-glass-refraction";

/**
 * The tone the shader applies to the page copy (Safari, Firefox), after the
 * frost blur: REFRACTION's saturation and out = in * slope + offset, spelt as
 * contrast then brightness, the way the CSS fallback in liquid_glass.css
 * has to spell it. brightness * (contrast * in + (1 - contrast) / 2) is that
 * line when brightness = slope + 2 * offset and contrast = slope / brightness.
 */
const FROST = {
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
function preBendBlur(sigma: number): number {
  const fixed = 1 - REFRACTION.frostBlur ** 2;
  return Math.sqrt(Math.max(0, sigma * sigma - fixed));
}
/**
 * Frames the backdrop is re-captured after the last scroll, wheel or touch
 * event. A pinch moves the pages by a transform set in its own frame
 * callback, which may run after this one; the trailing frames pick it up.
 */
const CAPTURE_TRAIL_FRAMES = 3;

/**
 * Force the captured-backdrop rim on Chromium, to compare it against the SVG
 * filter there: `localStorage.hover_glass_capture = "1"`, then reload.
 */
function captureForced(): boolean {
  try {
    return localStorage.getItem("hover_glass_capture") === "1";
  } catch {
    return false;
  }
}

/** The SVG displacement filter's live handles, once mounted. */
interface RefractionState {
  lut: Float64Array;
  maxDisp: number;
  /** Map size, CSS px. */
  size: number;
  feImage: SVGFEImageElement | null;
  /** The blur before the displacement, which the frost setting drives. */
  feFrost: SVGFEGaussianBlurElement | null;
  /**
   * The displacement passes and the factor each scales the map by: one at
   * 1, or red, green and blue at 1 - dispersion, 1, 1 + dispersion.
   */
  feDisp: { el: SVGFEDisplacementMapElement; k: number }[];
  /** Signature of the shape the current map was rendered for. */
  sig: string;
  scaleSet: boolean;
}

/** Colour uniforms the renderer reads each frame. */
interface GlassStyleUniforms {
  tintA: number[];
  tintB: number[];
  /** Gradient direction as a unit vector, y-down. */
  grad: number[];
  /** 0 or 1 — night mode, as the shader wants it. */
  night: number;
}

export interface GlassEffectOptions {
  wrapper: HTMLElement;
  gooContainer: HTMLElement;
  ball: HTMLElement;
}

export class GlassEffect {
  wrapper: GlassEffectOptions["wrapper"];
  gooContainer: GlassEffectOptions["gooContainer"];
  ball: GlassEffectOptions["ball"];
  enabled: boolean;
  backdrop: HTMLDivElement | null;
  canvas: HTMLCanvasElement | null;
  renderer: GlassRenderer | null;
  refractionSvg: SVGSVGElement | null;
  refraction: RefractionState | null;
  /** The page copy the glass draws, where the backdrop can't refract. */
  capture: BackdropCapture | null = null;
  /** Something behind the ball changed since the last capture. */
  #captureDirty = true;
  /** Layer box and dpr of the last capture. */
  #captureSig = "";
  #captureFrames = 0;
  #captureRaf: number | null = null;
  /** The drag loop took the copy last frame; see afterDragWrites. */
  #dragSynced = false;
  _onCaptureTrigger: () => void;
  _onLayoutChange: () => void;
  /** Page renders (they set data-tone) change the pixels behind the ball. */
  _toneObserver: MutationObserver;
  rafId: number | null;
  lastT: number;
  lastClip: string;
  pageDisplay: HTMLElement | null;
  textLight: boolean | null;
  lastSampleX: number | null;
  lastSampleY: number | null;
  satellites: Set<any>;
  state: GooState;
  glow: GlowState;
  _onHoverMove: ((e: PointerEvent) => void) | null;
  _onHoverEnter: (() => void) | null;
  _onHoverLeave: (() => void) | null;
  style: GlassStyleUniforms;
  _bodyObserver: MutationObserver;
  _unsubBallStyle: (() => void) | null;
  _unsubFrost: (() => void) | null;
  /** Blur of the page behind the glass, CSS px (liquid_glass_frost). */
  frost = 1;
  _lastBg: string;
  _wallpaperObserver: MutationObserver;
  _unsubWallpaperReady: (() => void) | null;

  /**
   * @param {Object} opts
   * @param {HTMLElement} opts.wrapper      Toolbar wrapper — carries data-glass.
   * @param {HTMLElement} opts.gooContainer Host for the glass layers.
   * @param {HTMLElement} opts.ball         Top hit layer — source of hover events.
   */
  constructor({ wrapper, gooContainer, ball }: GlassEffectOptions) {
    this.wrapper = wrapper;
    this.gooContainer = gooContainer;
    this.ball = ball;
    this.enabled = false;

    this.backdrop = null;
    this.canvas = null;
    this.renderer = null;
    this.refractionSvg = null;
    this.refraction = null;
    this.rafId = null;
    this.lastT = 0;
    this.lastClip = "";

    // Adaptive page-number color (see #updateTextColor). Null until the first
    // sample; then true = light text, false = dark. Hysteresis holds the last
    // decision so scrolling past mixed content doesn't flicker it.
    this.pageDisplay = null;
    this.textLight = null;
    this.lastSampleX = null;
    this.lastSampleY = null;

    // Elements that follow the glass state but can't inherit it from the
    // wrapper: the jump popup and its to-top button are positioned against
    // the viewport and live on <body>, so data-glass/data-glass-text are
    // mirrored onto them directly (see attachGlassState).
    this.satellites = new Set();

    const c = CONTAINER_SIZE / 2 + MARGIN;
    this.state = new GooState({ cx: c, cy: c, ballR: BALL_R });
    this.glow = new GlowState({ cx: c, cy: c });

    // Hover glow and hover swell are self-contained here (DragController is
    // untouched): the ball is the top hit layer, so it sees pointer moves
    // both while merely hovering and — via pointer capture — throughout a
    // drag. The swell is the glass replacement for `.goo-container:hover`'s
    // CSS scale, which liquid_glass.css suppresses; see GooState's
    // HOVER_SWELL for why the size change can't ride a transform here.
    this._onHoverMove = (e: PointerEvent) => {
      this.#setGlowFromClient(e.clientX, e.clientY);
      this.glow.setHovering(true);
      this.state.setHovering(true);
      this.#wake();
    };
    this._onHoverEnter = () => {
      this.glow.setHovering(true);
      this.state.setHovering(true);
      this.#wake();
    };
    this._onHoverLeave = () => {
      this.glow.setHovering(false);
      this.state.setHovering(false);
      this.#wake();
    };

    this.style = {
      tintA: [1, 1, 1],
      tintB: [0.75, 0.75, 0.75],
      grad: [0.87, 0.5],
      night: 0,
    };

    // Restyle on night-mode / ball-night-persist class flips and on ball
    // gradient edits; both only cost one re-render.
    this._bodyObserver = new MutationObserver(() => this.#refreshStyle());
    this._unsubBallStyle = Config.subscribe("ball_style", () =>
      this.#refreshStyle(),
    );
    this._unsubFrost = Config.subscribe("liquid_glass_frost", (px) =>
      this.setFrost(px),
    );
    // The page number reads its color from the wallpaper where the ball floats
    // over the page margin, so recolor when the wallpaper changes. The applied
    // image lands in body's inline style (WallpaperManager sets
    // body.style.backgroundImage), which happens *after* the wallpaper_meta
    // config write — so watch the DOM directly rather than the config event,
    // and dedupe on the background-image value so unrelated inline-style
    // changes (e.g. the drag cursor) don't trigger a resample. A second pass
    // fires via onWallpaperReady once the new image has decoded.
    this._lastBg = "";
    this._wallpaperObserver = new MutationObserver(() => {
      const bg = document.body.style.backgroundImage;
      if (bg === this._lastBg) return;
      this._lastBg = bg;
      this.refreshTextColor();
      this.#kickCapture();
    });
    this._unsubWallpaperReady = onWallpaperReady(() => {
      this.refreshTextColor();
      this.#kickCapture();
    });

    this._onCaptureTrigger = () => this.#kickCapture();
    this._onLayoutChange = () => this.#syncCapture();
    this._toneObserver = new MutationObserver(() => this.#kickCapture());
  }

  // ╍╍╍ Lifecycle ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  setEnabled(on: boolean) {
    if (on === this.enabled) return;
    if (on) {
      if (!this.#mount()) return; // WebGL2 unavailable — stay on SVG goo
      this.enabled = true;
      this.wrapper.dataset.glass = "on";
      this._bodyObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class"],
      });
      this._lastBg = document.body.style.backgroundImage;
      this._wallpaperObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["style"],
      });
      this.#refreshStyle();
      this.#broadcastGlassState();
    } else {
      this.enabled = false;
      delete this.wrapper.dataset.glass;
      this._bodyObserver.disconnect();
      this._wallpaperObserver.disconnect();
      this.#unmount();
      this.#broadcastGlassState();
    }
  }

  /**
   * Blur the page behind the glass by `px` (Gaussian sigma, CSS px), on
   * whichever path is mounted: the SVG filter's blur before the bend
   * (Chromium), the shader's blur of the page copy (Safari, Firefox), or the
   * plain CSS frost. Cheap enough to call on every slider input. Kept while
   * disabled, for the next mount.
   */
  setFrost(px: number) {
    this.frost = clampFrost(px);
    if (!this.enabled) return;
    this.wrapper.style.setProperty("--glass-frost", `${this.frost}px`);
    this.refraction?.feFrost?.setAttribute(
      "stdDeviation",
      String(preBendBlur(this.frost)),
    );
    this.renderer?.setFrost(this.frost);
    this.#renderFrame();
  }

  /**
   * Mirror the glass state attributes onto an element outside the toolbar
   * wrapper, so wrapper-scoped rules in liquid_glass.css can be written
   * against it as `[data-glass="on"].the-element`.
   * Only data-glass and data-glass-text travel: data-glass-refract drives the
   * ball's SVG backdrop filter, which satellites don't have.
   * @returns detach — stops mirroring and clears the attributes.
   */
  attachGlassState(el: HTMLElement): () => void {
    this.satellites.add(el);
    this.#syncGlassState(el);
    return () => {
      this.satellites.delete(el);
      delete el.dataset.glass;
      delete el.dataset.glassText;
    };
  }

  #broadcastGlassState() {
    this.satellites.forEach((el) => this.#syncGlassState(el));
  }

  #syncGlassState(el: HTMLElement) {
    const { glass, glassText } = this.wrapper.dataset;
    if (glass) el.dataset.glass = glass;
    else delete el.dataset.glass;
    if (glassText) el.dataset.glassText = glassText;
    else delete el.dataset.glassText;
  }

  #mount() {
    this.pageDisplay = this.gooContainer.querySelector(".page-display");
    this.frost = clampFrost(Config.get("liquid_glass_frost"));

    this.backdrop = document.createElement("div");
    this.backdrop.className = "glass-backdrop";
    this.canvas = document.createElement("canvas");
    this.canvas.className = "glass-canvas";

    this.gooContainer.prepend(this.canvas);
    this.gooContainer.prepend(this.backdrop);

    this.renderer = new GlassRenderer(this.canvas, () => {
      this.#captureDirty = true; // the restored context lost the backdrop
      this.#renderFrame();
    });
    if (!this.renderer.init()) {
      console.warn("[hover] WebGL2 unavailable — liquid glass disabled");
      this.#unmount();
      return false;
    }
    const size = CONTAINER_SIZE + MARGIN * 2;
    this.renderer.resize(size, size, window.devicePixelRatio || 1);
    this.renderer.setFrost(this.frost);
    this.wrapper.style.setProperty("--glass-frost", `${this.frost}px`);
    if (supportsSvgBackdropFilter() && !captureForced()) {
      this.#mountRefraction(size);
    } else {
      this.#mountCapture();
    }

    this.ball?.addEventListener("pointermove", this._onHoverMove);
    this.ball?.addEventListener("pointerenter", this._onHoverEnter);
    this.ball?.addEventListener("pointerleave", this._onHoverLeave);

    this.#renderFrame();
    return true;
  }

  /**
   * Chromium-only rim refraction: swap the backdrop's plain frost for an
   * SVG filter (feImage displacement map → feDisplacementMap → blur →
   * saturate), activated by data-glass-refract in liquid_glass.css.
   *
   * Only the shell is built here; the map itself is (re)splatted by
   * #renderFrame from the live metaball SDF, so the refraction follows
   * the goo. The LUT never changes, so neither does the filter's scale.
   */
  #mountRefraction(size: number) {
    const { lut, maxDisp } = buildBezelLUT(REFRACTION);
    if (!(maxDisp > 0)) return;

    // Same hidden-svg pattern as toolbar_dom's #goo filter. The explicit
    // userSpaceOnUse region pins the feImage to the backdrop div's fixed
    // 200×200 border box; sRGB interpolation keeps the encoded vectors
    // from being remapped to linear light.
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.style.position = "absolute";
    svg.style.width = "0";
    svg.style.height = "0";
    // Most of the frost blurs before the displacement, as Apple's glass
    // does: the squeezed copy at the rim keeps its detail instead of
    // smearing. feDisplacementMap samples nearest-neighbour, so a little
    // blur after it hides the grain where the map changes fastest.
    // Saturation runs before the bend: it is linear and per pixel, so it
    // commutes with the displacement and the blurs, and done first it
    // leaves the dispersion's fringes their full colour.
    // With dispersion, the page is displaced three times at three scales
    // (set by #updateRefractionMap), one colour channel is kept from each,
    // and the three are summed back into one image. Each keeps the page's
    // alpha, which is 1 over an opaque page, so the sum stays 1.
    // The feComposite masks the output with the map's alpha, which is the silhouette.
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
    svg.innerHTML = `
      <defs>
        <filter id="${REFRACTION_FILTER_ID}" x="0" y="0" width="${size}" height="${size}"
                filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
          <feImage x="0" y="0" width="${size}" height="${size}" result="map" />
          <feGaussianBlur in="SourceGraphic" stdDeviation="${preBendBlur(this.frost)}" result="frosted" />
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
      </defs>
    `;
    document.body.appendChild(svg);
    this.refractionSvg = svg;
    this.refraction = {
      lut,
      maxDisp,
      size,
      feImage: svg.querySelector("feImage"),
      feFrost: svg.querySelector("feGaussianBlur"),
      feDisp: [...svg.querySelectorAll("feDisplacementMap")].map((el) => ({
        el,
        k: Number(el.dataset.k),
      })),
      sig: "",
      scaleSet: false,
    };
    this.wrapper.dataset.glassRefract = "on";
  }

  /**
   * Refraction where the backdrop filter can only frost (Safari, Firefox):
   * the WebGL pass draws the whole interior from a copy of the page behind
   * the ball (backdrop_capture.ts), bent along the same bezel and frosted
   * in the shader, and the backdrop layer is off (data-glass-refract
   * "capture" in liquid_glass.css). One source for the whole ball: a bent
   * rim from the copy around the live frost left a ring where the two
   * met, as no two pipelines agree to the level (Safari even frosts in the
   * display's encoding, not sRGB). The cost is that what the copy leaves
   * out — the text selection, a stroke being drawn — doesn't show through
   * the ball. The copy is refreshed on whatever can move the page under a
   * resting ball — scrolling, wheel and touch gestures, resizes, page
   * renders, overlay marks added or restyled (and every frame while one
   * fades) — and by every animation frame in which the ball itself moved.
   */
  #mountCapture() {
    const { lut, maxDisp } = buildBezelLUT(REFRACTION);
    if (!(maxDisp > 0)) return;
    this.renderer.setRefraction({
      lut,
      bezelWidth: REFRACTION.bezelWidth,
      frost: [FROST.saturate, FROST.contrast, FROST.brightness],
      dispersion: REFRACTION.dispersion,
    });
    this.capture = new BackdropCapture({
      onOverlayChange: this._onCaptureTrigger,
      onLayoutChange: this._onLayoutChange,
    });
    this.#captureDirty = true;

    const opts = { capture: true, passive: true };
    window.addEventListener("scroll", this._onCaptureTrigger, opts);
    window.addEventListener("wheel", this._onCaptureTrigger, opts);
    window.addEventListener("touchmove", this._onCaptureTrigger, opts);
    window.addEventListener("resize", this._onCaptureTrigger, opts);
    this._toneObserver.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-tone"],
    });
    this.wrapper.dataset.glassRefract = "capture";
  }

  /**
   * Something behind the ball may have changed: re-capture on the next
   * frames. While the goo animates, its own loop renders them.
   */
  #kickCapture() {
    if (!this.capture) return;
    this.#captureDirty = true;
    this.#captureFrames = CAPTURE_TRAIL_FRAMES;
    if (this.#captureRaf !== null) return;
    const tick = () => {
      this.#captureRaf = null;
      if (!this.capture) return;
      this.#captureDirty = true;
      if (this.rafId === null) this.#renderFrame();
      // That frame's copy may have kicked again (an overlay mid-transition)
      // and so scheduled the next tick already.
      if (this.#captureRaf === null && --this.#captureFrames > 0) {
        this.#captureRaf = requestAnimationFrame(tick);
      }
    };
    this.#captureRaf = requestAnimationFrame(tick);
  }

  /**
   * The pages were laid out again (a zoom, a pane resize): copy them now and
   * redraw, in the frame they change, so this frame doesn't go out with a
   * copy an earlier frame callback took of the layout before. The drag
   * loop's claim on the next copy is left as it was.
   */
  #syncCapture() {
    if (!this.enabled || !this.capture) return;
    this.#captureDirty = true;
    const synced = this.#dragSynced;
    this.#dragSynced = false;
    if (this.#updateCapture()) this.#renderFrame();
    this.#dragSynced = synced;
  }

  /**
   * Re-capture the backdrop when it changed or the ball moved over it.
   *
   * @returns Whether a new copy was taken.
   */
  #updateCapture(): boolean {
    const rect = this.gooContainer.getBoundingClientRect();
    if (!rect.width) return false;
    const k = rect.width / CONTAINER_SIZE;
    const box = {
      left: rect.left - MARGIN * k,
      top: rect.top - MARGIN * k,
      size: (CONTAINER_SIZE + MARGIN * 2) * k,
    };
    // Off screen (auto-hidden): nothing to see, so nothing to copy.
    if (
      box.left >= innerWidth ||
      box.top >= innerHeight ||
      box.left + box.size <= 0 ||
      box.top + box.size <= 0
    ) {
      return false;
    }
    const dpr = this.renderer.dpr;
    const sig = `${box.left},${box.top},${box.size},${dpr}`;
    if (!this.#captureDirty && sig === this.#captureSig) return false;
    this.#captureDirty = false;
    this.#captureSig = sig;
    this.capture.capture(box, dpr);
    // An overlay fading under the ball: keep copying until it settles.
    if (this.capture.animating) this.#kickCapture();
    try {
      this.renderer.uploadBackdrop(this.capture.canvas);
    } catch (err) {
      // A cross-origin wallpaper without CORS taints the copy for good.
      // Start over without images: the rim then bends the page alone.
      console.warn("[hover] glass backdrop unreadable, dropping images", err);
      this.capture.dispose();
      this.capture = new BackdropCapture({
        images: false,
        onOverlayChange: this._onCaptureTrigger,
        onLayoutChange: this._onLayoutChange,
      });
      this.#captureDirty = true;
    }
    return true;
  }

  /**
   * Re-splat the LUT over the current goo shape when it changed. Runs at
   * 1× map resolution while the rAF loop is live (the encode cost is paid
   * per animation frame) and 2× for the crisp resting frame.
   */
  #updateRefractionMap(s: ReturnType<GooState["sample"]>) {
    const r = this.refraction;
    const sig =
      `${this.rafId !== null ? 1 : 2}:` +
      [s.ballR, s.blobX, s.blobY, s.blobR].map((v) => v.toFixed(1)).join();
    if (sig === r.sig) return;
    r.sig = sig;

    const map = renderDisplacementMap({
      cssSize: r.size,
      res: this.rafId !== null ? 1 : 2,
      sdf: metaballSdf(s),
      lut: r.lut,
      maxDisp: r.maxDisp,
      bezelWidth: REFRACTION.bezelWidth,
    });
    r.feImage.setAttribute("href", map.url);
    if (!r.scaleSet) {
      r.scaleSet = true;
      for (const { el, k } of r.feDisp) {
        el.setAttribute("scale", String(map.scale * k));
      }
    }
  }

  #unmount() {
    this.#stopLoop();
    if (this.#captureRaf !== null) cancelAnimationFrame(this.#captureRaf);
    this.#captureRaf = null;
    this.capture?.dispose();
    this.capture = null;
    this.#captureSig = "";
    this.#dragSynced = false;
    const opts = { capture: true };
    window.removeEventListener("scroll", this._onCaptureTrigger, opts);
    window.removeEventListener("wheel", this._onCaptureTrigger, opts);
    window.removeEventListener("touchmove", this._onCaptureTrigger, opts);
    window.removeEventListener("resize", this._onCaptureTrigger, opts);
    this._toneObserver.disconnect();
    this.ball?.removeEventListener("pointermove", this._onHoverMove);
    this.ball?.removeEventListener("pointerenter", this._onHoverEnter);
    this.ball?.removeEventListener("pointerleave", this._onHoverLeave);
    this.glow.setHovering(false);
    this.glow.setPressed(false);
    this.state.setHovering(false);
    // The loop is stopping, so nothing will spring the swell back down —
    // snap it so a re-enable starts from the rest radius.
    this.state.swell = 0;
    this.state.swellVel = 0;
    this.renderer?.destroy();
    this.renderer = null;
    this.backdrop?.remove();
    this.canvas?.remove();
    this.backdrop = null;
    this.canvas = null;
    this.refractionSvg?.remove();
    this.refractionSvg = null;
    this.refraction = null;
    delete this.wrapper.dataset.glassRefract;
    delete this.wrapper.dataset.glassText;
    this.wrapper.style.removeProperty("--glass-frost");
    this.pageDisplay = null;
    this.textLight = null;
    this.lastSampleX = null;
    this.lastSampleY = null;
    this.lastClip = "";
  }

  /** Re-check devicePixelRatio (window moved across displays, zoom). */
  handleResize() {
    if (!this.enabled) return;
    const dpr = window.devicePixelRatio || 1;
    if (dpr !== this.renderer.dpr) {
      const size = CONTAINER_SIZE + MARGIN * 2;
      this.renderer.resize(size, size, dpr);
    }
    this.#renderFrame();
  }

  destroy() {
    this.setEnabled(false);
    this._unsubBallStyle();
    this._unsubFrost();
    this._unsubWallpaperReady();
  }

  // ╍╍╍ DragController / facade hooks ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  /**
   * Pointer position in DragController's normalized goo space (0–100 over
   * the container rect expanded by EXPANDED_PAD on each side).
   */
  onPointer(nx: number, ny: number) {
    if (!this.enabled) return;
    const span = CONTAINER_SIZE + EXPANDED_PAD * 2;
    this.state.setTarget(
      (nx / 100) * span - EXPANDED_PAD + MARGIN,
      (ny / 100) * span - EXPANDED_PAD + MARGIN,
    );
  }

  /**
   * Map a viewport point to the glow's canvas-local px space (origin at the
   * layer's top-left, i.e. the container inset by MARGIN). The scale factor
   * absorbs page zoom; a drag translateX shifts rect and clientX together.
   */
  #setGlowFromClient(clientX: number, clientY: number) {
    const rect = this.gooContainer.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (clientX - rect.left) * (CONTAINER_SIZE / rect.width) + MARGIN;
    const y = (clientY - rect.top) * (CONTAINER_SIZE / rect.height) + MARGIN;
    this.glow.setTarget(x, y);
  }

  onDragStart() {
    if (!this.enabled) return;
    this.state.setDragging(true);
    this.glow.setPressed(true);
    this.#wake();
  }

  onDragEnd() {
    if (!this.enabled) return;
    this.state.setDragging(false);
    this.glow.setPressed(false);
    this.#wake();
  }

  /**
   * DragController calls this from its rAF callback once that frame's writes
   * (the goo's drag transform, the drag scroll) are in. Its callback runs
   * after this effect's tick, so the tick's copy is a frame behind what the
   * frame paints: the glass shows the page where it was, not where the page
   * around it is (measured: 38px behind in a fast drag scroll). Taking the
   * copy here puts it on the painted frame, and the next tick leaves it be.
   *
   * @param wrote The drag moved the goo or scrolled the page this frame.
   */
  afterDragWrites(wrote: boolean) {
    if (!this.enabled || !this.capture) return;
    if (wrote) this.#captureDirty = true;
    this.#dragSynced = false;
    if (this.#updateCapture()) this.#renderFrame();
    this.#dragSynced = true;
  }

  /** Click bounce. */
  pulse() {
    if (!this.enabled) return;
    this.state.pulse();
    this.#wake();
  }

  // ╍╍╍ Render loop ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  #wake() {
    if (this.rafId !== null) return;
    this.lastT = performance.now();
    const tick = (now: number) => {
      const dt = (now - this.lastT) / 1000;
      this.lastT = now;
      this.state.step(dt);
      // Leash the press glow to the live lag blob so it rides the dragged
      // secondary circle, not the fixed main ball.
      this.glow.setLeash(this.state.blobX, this.state.blobY, this.state.blobR);
      this.glow.step(dt);
      this.#renderFrame();
      if (this.state.isSettled() && this.glow.isSettled()) {
        this.rafId = null;
        // One extra frame outside the loop re-splats the refraction map
        // at resting resolution (the in-loop frames run at 1×).
        this.#renderFrame();
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  #stopLoop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  /** One frame: WebGL pass + backdrop shaping + refraction map. DOM writes only. */
  #renderFrame() {
    if (!this.renderer) return;
    const s = this.state.sample();
    if (this.capture) {
      // Mid-drag, the drag loop takes the copy after its writes; one taken
      // here would be a frame stale. Only one frame's pass: if the loop
      // stops (a jump), the tick takes the copy again.
      if (this.#dragSynced) this.#dragSynced = false;
      else this.#updateCapture();
    }
    this.renderer.render(s, this.style, this.glow.sample());
    this.#updateTextColor(false);

    if (this.refraction) {
      // Refract mode: the filter's alpha mask is the silhouette, so no clip-path.
      this.#updateRefractionMap(s);
      return;
    }
    // Capture mode: the canvas draws the interior; the backdrop layer is off.
    if (this.capture) return;

    // Fallback frost shaping: trace the clip from the same smooth-min
    // field the shader draws, so the taper gets frosted too (an analytic
    // outline would disagree with the field exactly there).
    const clip =
      s.blobR < 0.5
        ? circlePath(s.ballX, s.ballY, s.ballR)
        : fieldContourPath(metaballSdf(s), CONTAINER_SIZE + MARGIN * 2);
    if (clip !== this.lastClip) {
      this.lastClip = clip;
      this.backdrop.style.clipPath = `path("${clip}")`;
    }
  }

  // ╍╍╍ Style uniforms ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  /** Recompute tint/night uniforms from body classes + ball_style config. */
  #refreshStyle() {
    if (!this.enabled) return;
    const body = document.body;
    const night = body.classList.contains("night-mode");
    const useNightDefault =
      night && !body.classList.contains("ball-night-persist");

    if (useNightDefault) {
      this.style = {
        tintA: NIGHT_TINT_A,
        tintB: NIGHT_TINT_B,
        grad: gradDirVector(NIGHT_GRAD_DEG),
        night: 1,
      };
    } else {
      const { gradient } = Config.get("ball_style");
      const stops = [...gradient.stops].sort((a, b) => a.position - b.position);
      this.style = {
        tintA: hexToRgb01(stops[0]?.color || "#ffffff"),
        tintB: hexToRgb01(stops[stops.length - 1]?.color || "#bebebe"),
        grad: gradDirVector(gradient.direction),
        night: night ? 1 : 0,
      };
    }
    // A night-mode flip swaps the body background and the pages' paper.
    this.#captureDirty = true;
    this.#renderFrame();
    // Night-mode flip inverts the page canvases; force a fresh read so the
    // digits recolor even if the ball hasn't moved.
    this.#updateTextColor(true);
  }

  // ╍╍╍ Adaptive page-number color ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  /**
   * Re-sample the page behind the ball and recolor the page number. Called
   * externally (from FloatingToolbar) when the content scrolls or the ball is
   * repositioned without an animation frame running.
   */
  refreshTextColor() {
    if (this.enabled) this.#updateTextColor(true);
  }

  /**
   * Pick light or dark digits from the displayed luminance of whatever is
   * directly behind the page-number text — a PDF page canvas or the body
   * wallpaper (see sampleBackdropLuminance). A dead-band around 0.5 holds the
   * last choice so mixed content doesn't cause flicker.
   * @param force Bypass the movement throttle (scroll / mode change).
   */
  #updateTextColor(force: boolean) {
    if (!this.enabled || !this.pageDisplay) return;

    const rect = this.pageDisplay.getBoundingClientRect();
    if (!rect.width) return;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    // The animation loop calls this every frame; skip re-sampling until the
    // text has moved enough to matter. Forced calls (scroll, reposition,
    // mode change) always sample — the ball may be still while content isn't.
    if (
      !force &&
      this.lastSampleX !== null &&
      Math.abs(cx - this.lastSampleX) < 4 &&
      Math.abs(cy - this.lastSampleY) < 4
    ) {
      return;
    }
    this.lastSampleX = cx;
    this.lastSampleY = cy;

    const night = this.style.night === 1;
    // Displayed luminance of whatever is behind the digits — a PDF canvas
    // (night mode shows it CSS-inverted), or the body wallpaper. Null means
    // nothing readable there (the default gradient, or a cross-origin image):
    // fall back to the known backdrop tone for the current mode.
    const sampled = sampleBackdropLuminance(cx, cy, night);
    const lum = sampled === null ? (night ? 0.15 : 0.75) : sampled;

    let light;
    if (this.textLight === null) {
      light = lum < 0.5;
    } else if (this.textLight) {
      light = lum <= 0.6; // stay light until the backdrop is clearly bright
    } else {
      light = lum < 0.4; // stay dark until the backdrop is clearly dark
    }

    if (light === this.textLight) return;
    this.textLight = light;
    this.wrapper.dataset.glassText = light ? "light" : "dark";
    this.#broadcastGlassState();
  }
}

/**
 * Displayed luminance (0..1) of the backdrop under a viewport point, or null
 * when nothing readable is there. The ball floats over two possible opaque
 * layers: a PDF page canvas (only where a page is) or, in the margins around
 * the page, the body wallpaper. Both are checked. Page canvases hold their
 * night-mode colors already, so a canvas sample needs no conversion.
 * @param x @param {number} y viewport CSS px
 * @param night body.night-mode is active
 */
function sampleBackdropLuminance(x: number, y: number, night: boolean) {
  const canvas = document
    .elementsFromPoint(x, y)
    .find(
      (el) => el instanceof HTMLCanvasElement && el.dataset.pageNumber != null,
    ) as HTMLCanvasElement | undefined;
  if (canvas && canvas.width) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width && rect.height) {
      // Answered from the luminance grid PageView builds at render time, not
      // by reading the canvas back. Null means that page is not currently
      // rendered, so fall through to the wallpaper: that is what shows there.
      const raw = sampleLuminance(
        canvas,
        (x - rect.left) * (canvas.width / rect.width),
        (y - rect.top) * (canvas.height / rect.height),
      );
      // The grid is built from the pixels the canvas holds, and night mode is
      // baked into those (viewer/night_tone.ts), so it reads true. Only right
      // after a toggle can a canvas still hold the other tone, shown through
      // viewer.css's stopgap filter; flipping approximates that.
      const stale = (canvas.dataset.tone === "night") !== night;
      if (raw !== null) return stale ? 1 - raw : raw;
    }
  }

  // No page under the ball — read the wallpaper (not inverted in night mode).
  return sampleWallpaperLuminance(x, y);
}

// Scratch canvas the wallpaper is read through (the image itself is cached by
// backdrop_capture.ts, which also paints it under the captured rim).
let _wpScratch: HTMLCanvasElement | null = null;

/**
 * Displayed luminance (0..1) of the body wallpaper under a viewport point, or
 * null when there's no readable image wallpaper (the default gradient shows no
 * url; a cross-origin image taints the scratch canvas; the image is still
 * loading). The background is `cover`, `center`, `fixed`, so it's mapped from
 * the viewport, not the document.
 * @param x viewport CSS px
 * @param y viewport CSS px
 */
function sampleWallpaperLuminance(x: number, y: number) {
  const bg = getComputedStyle(document.body).backgroundImage;
  const m = bg && bg.match(/url\((?:"|')?(.*?)(?:"|')?\)/);
  if (!m) return null; // gradient default / no image (also night-mode hidden)
  // Null while it decodes — the caller uses its fallback this frame, and
  // onWallpaperReady asks again.
  const img = wallpaperImage(m[1]);
  if (!img) return null;

  // cover: scale so the image fills the viewport, centered.
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  const scale = Math.max(vw / nw, vh / nh);
  const ix = (x - (vw - nw * scale) / 2) / scale;
  const iy = (y - (vh - nh * scale) / 2) / scale;

  const S = 8;
  const sx = Math.max(0, Math.min(nw - S, Math.round(ix - S / 2)));
  const sy = Math.max(0, Math.min(nh - S, Math.round(iy - S / 2)));

  if (!_wpScratch) _wpScratch = document.createElement("canvas");
  _wpScratch.width = S;
  _wpScratch.height = S;
  try {
    const ctx = _wpScratch.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(img, sx, sy, S, S, 0, 0, S, S);
    return averageLuminance(ctx.getImageData(0, 0, S, S).data);
  } catch {
    return null; // tainted (cross-origin without CORS)
  }
}

/** A frost value from storage or a slider, made safe to render. */
function clampFrost(px: number): number {
  if (!Number.isFinite(px)) return 1;
  const { min, max } = GLASS_FROST_RANGE;
  return Math.min(Math.max(px, min), max);
}

/** Mean Rec.601 luminance (0..1) of an RGBA pixel buffer. */
function averageLuminance(data: Uint8ClampedArray): number {
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return sum / (data.length / 4) / 255;
}

/** CSS gradient angle (0deg = to top, clockwise) → unit vector in y-down px space. */
function gradDirVector(deg: number): [number, number] {
  const a = (deg * Math.PI) / 180;
  return [Math.sin(a), -Math.cos(a)];
}

/**
 * @returns [r, g, b] in 0..1
 */
function hexToRgb01(hex: string): number[] {
  const h = hex.replace("#", "");
  return [
    (parseInt(h.substring(0, 2), 16) || 0) / 255,
    (parseInt(h.substring(2, 4), 16) || 0) / 255,
    (parseInt(h.substring(4, 6), 16) || 0) / 255,
  ];
}
