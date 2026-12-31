/**
 * GlassRenderer — minimal raw-WebGL2 wrapper for the liquid-glass pass.
 *
 * One program, one quad, no libraries. The context is created with
 * premultiplied alpha and low-power preference; antialiasing is done in
 * the shader (fwidth), not by the context. Survives context loss by
 * rebuilding GL state and asking the owner to re-render.
 *
 * With setRefraction() it also draws the page behind the glass, bent along
 * the rim, frosted and toned, from a backdrop the owner uploads each time it
 * changes (uploadBackdrop; Safari/Firefox only).
 */

import { VERT_SRC, FRAG_SRC } from "./glass_shaders.js";

import type { GlowState } from "./glow_state.js";
import type { GooState } from "./goo_state.js";

/** What the captured-backdrop refraction needs besides the backdrop itself. */
export interface RefractionParams {
  /** Bezel displacement, px, from buildBezelLUT(). */
  lut: Float64Array;
  /** Band width, px: the LUT spans depth 0..bezelWidth. */
  bezelWidth: number;
  /** saturate, contrast, brightness — the frost the shader applies. */
  frost: [number, number, number];
  /**
   * Dispersion: red is displaced by (1 - dispersion) of the LUT, blue by
   * (1 + dispersion), green by exactly it. 0 turns it off.
   */
  dispersion: number;
}

export class GlassRenderer {
  canvas: HTMLCanvasElement;
  onNeedsRender: () => void;
  gl: WebGL2RenderingContext | null;
  program: WebGLProgram | null;
  uniforms: Record<string, any>;
  lost: boolean;
  _onLost: (e: Event) => void;
  _onRestored: () => void;
  cssW: number;
  cssH: number;
  dpr: number;
  refraction: RefractionParams | null = null;
  /** Frost sigma for the captured backdrop, CSS px; see setFrost(). */
  frost = 1;
  /** Scale of the soft lengths; see setSoftScale(). */
  soft = 1;
  /** Even outline instead of the side one; see setEvenRing(). */
  ring = false;
  #backdropTex: WebGLTexture | null = null;
  #lutTex: WebGLTexture | null = null;
  /** Whether the backdrop texture holds an upload since the last context setup. */
  #hasBackdrop = false;

  /**
   * @param onNeedsRender Called after a restored context so the owner can push a fresh frame.
   */
  constructor(canvas: HTMLCanvasElement, onNeedsRender: () => void) {
    this.canvas = canvas;
    this.onNeedsRender = onNeedsRender;
    this.gl = null;
    this.program = null;
    this.uniforms = {};
    this.lost = false;

    this._onLost = (e: Event) => {
      e.preventDefault();
      this.lost = true;
    };
    this._onRestored = () => {
      this.lost = false;
      this.#setupGL();
      this.onNeedsRender();
    };
    canvas.addEventListener("webglcontextlost", this._onLost);
    canvas.addEventListener("webglcontextrestored", this._onRestored);
  }

  /**
   * @returns false when WebGL2 is unavailable.
   */
  init(): boolean {
    this.gl = this.canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
    });
    if (!this.gl) return false;
    this.#setupGL();
    return true;
  }

  #setupGL() {
    const gl = this.gl;

    const compile = (type: number, src: string) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const info = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(`Glass shader compile failed: ${info}`);
      }
      return s;
    };

    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    this.program = gl.createProgram();
    gl.attachShader(this.program, vs);
    gl.attachShader(this.program, fs);
    gl.linkProgram(this.program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
      throw new Error(
        `Glass program link failed: ${gl.getProgramInfoLog(this.program)}`,
      );
    }

    for (const name of [
      "u_size",
      "u_dpr",
      "u_ball",
      "u_blob",
      "u_k",
      "u_tintA",
      "u_tintB",
      "u_grad",
      "u_night",
      "u_glow",
      "u_soft",
      "u_ring",
      "u_refract",
      "u_backdrop",
      "u_lut",
      "u_bezel",
      "u_frost",
      "u_disperse",
      "u_blur",
    ]) {
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    }

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    // Premultiplied-alpha over.
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);

    gl.useProgram(this.program);
    gl.uniform1i(this.uniforms.u_backdrop, 0);
    gl.uniform1i(this.uniforms.u_lut, 1);
    this.#backdropTex = null;
    this.#lutTex = null;
    this.#hasBackdrop = false;
    if (this.refraction) this.#setupRefraction();
  }

  /**
   * Draw the glass over a captured backdrop (see glass_shaders.ts). The
   * backdrop arrives separately, through uploadBackdrop(); until it does,
   * the glass is drawn over nothing.
   */
  setRefraction(params: RefractionParams) {
    this.refraction = params;
    if (this.gl) this.#setupRefraction();
  }

  #setupRefraction() {
    const gl = this.gl;
    const { lut } = this.refraction;

    const linear = (tex: WebGLTexture) => {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    };

    // The LUT as one row of half floats, which WebGL2 filters linearly:
    // texel i holds lut[i], so linear filtering is refraction_map.ts's
    // sampleLut().
    gl.activeTexture(gl.TEXTURE1);
    this.#lutTex = gl.createTexture();
    linear(this.#lutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R16F,
      lut.length,
      1,
      0,
      gl.RED,
      gl.FLOAT,
      Float32Array.from(lut),
    );

    gl.activeTexture(gl.TEXTURE0);
    this.#backdropTex = gl.createTexture();
    linear(this.#backdropTex);
    // Mipmapped, so a wide frost reads prefiltered texels (backdropBlurred).
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      gl.LINEAR_MIPMAP_LINEAR,
    );
    this.#hasBackdrop = false;
  }

  /**
   * Scale the soft parts of the edge, the rim glow's depth and the shadows'
   * offset and blur, for a shape smaller than the ball (1 is the ball). The
   * crisp hairline and outline stay a fixed width.
   */
  setSoftScale(k: number) {
    this.soft = Math.max(0.01, k);
  }

  /**
   * Draw the dark outline as a faint ring all the way round instead of only
   * at the sides (EDGE_RING in glass_shaders.ts). For the tool buttons.
   */
  setEvenRing(on: boolean) {
    this.ring = on;
  }

  /** Blur of the captured backdrop, CSS px (Gaussian sigma); 0 is none. */
  setFrost(sigma: number) {
    this.frost = Math.max(0, sigma);
  }

  /**
   * Replace the backdrop the rim refracts. `source` covers this canvas's box
   * exactly, top row first.
   */
  uploadBackdrop(source: TexImageSource) {
    const gl = this.gl;
    if (!gl || this.lost || !this.#backdropTex) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.#backdropTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.#hasBackdrop = true;
  }

  resize(cssW: number, cssH: number, dpr: number) {
    this.cssW = cssW;
    this.cssH = cssH;
    this.dpr = dpr;
    this.canvas.width = Math.round(cssW * dpr);
    this.canvas.height = Math.round(cssH * dpr);
    if (this.gl) {
      this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  /**
   * Draw one frame.
   */
  render(
    s: ReturnType<GooState["sample"]>,
    style: { tintA: number[]; tintB: number[]; grad: number[]; night: number },
    glow?: ReturnType<GlowState["sample"]>,
  ) {
    const gl = this.gl;
    if (!gl || this.lost) return;

    gl.useProgram(this.program);
    const u = this.uniforms;
    gl.uniform2f(u.u_size, this.cssW, this.cssH);
    gl.uniform1f(u.u_dpr, this.dpr);
    gl.uniform3f(u.u_ball, s.ballX, s.ballY, s.ballR);
    gl.uniform3f(u.u_blob, s.blobX, s.blobY, s.blobR);
    gl.uniform1f(u.u_k, s.k);
    gl.uniform3fv(u.u_tintA, style.tintA);
    gl.uniform3fv(u.u_tintB, style.tintB);
    gl.uniform2fv(u.u_grad, style.grad);
    gl.uniform1f(u.u_night, style.night);
    gl.uniform1f(u.u_soft, this.soft);
    gl.uniform1f(u.u_ring, this.ring ? 1 : 0);
    if (glow) {
      gl.uniform3f(u.u_glow, glow.x, glow.y, glow.intensity);
    } else {
      gl.uniform3f(u.u_glow, s.ballX, s.ballY, 0);
    }
    const refr = this.refraction;
    gl.uniform1f(u.u_refract, refr && this.#hasBackdrop ? 1 : 0);
    if (refr) {
      gl.uniform2f(u.u_bezel, refr.bezelWidth, refr.lut.length);
      gl.uniform3fv(u.u_frost, refr.frost);
      gl.uniform1f(u.u_disperse, refr.dispersion);
      gl.uniform1f(u.u_blur, this.frost);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.#lutTex);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.#backdropTex);
    }

    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  destroy() {
    this.canvas.removeEventListener("webglcontextlost", this._onLost);
    this.canvas.removeEventListener("webglcontextrestored", this._onRestored);
    if (this.gl) {
      this.gl.getExtension("WEBGL_lose_context")?.loseContext();
      this.gl = null;
    }
  }
}
