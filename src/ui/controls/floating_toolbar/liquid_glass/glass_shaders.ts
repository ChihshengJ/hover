/**
 * GLSL sources for the liquid-glass ball. One fullscreen-quad pass.
 *
 * The fragment shader derives everything from a single signed-distance
 * field (two circles combined with a polynomial smooth-min):
 *   - silhouette  → smoothstep over the distance, AA'd with fwidth,
 *   - shadow      → the same field, blurred analytically: a contact shadow
 *                   at the rim and a soft key shadow offset downward,
 *   - edge rim    → a bright hairline plus a soft inner glow, lit from
 *                   above and below, and a dark hairline on the left and
 *                   right edges. Shape and gains are measured from SwiftUI's
 *                   clear glassEffect (see REFRACTION in glass_effect.ts).
 *
 * There is deliberately no dome/specular lighting: the depth cue comes
 * from the refracted rim. On Chromium the backdrop layer bends the live
 * page itself (refraction_map.ts), and this pass only supplies tint, the
 * bright glass edge and the shadow. Elsewhere (u_refract = 1) it draws the
 * whole interior too, under the rest, from a copy of the page behind the
 * ball (backdrop_capture.ts): bent along the same bezel LUT, each colour
 * channel by its own amount (dispersion), then frosted
 * and toned as the backdrop layer's CSS filter would. The backdrop layer
 * is off there. One image for the whole ball: a bent rim from the copy over
 * the compositor's live frost needed the two to match pixel for pixel,
 * and they never quite did (colour management, display profile, timing),
 * which showed as a ring where the band faded out.
 * Output is premultiplied alpha.
 */

export const VERT_SRC = `#version 300 es
layout(location = 0) in vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

export const FRAG_SRC = `#version 300 es
precision highp float;

out vec4 outColor;

uniform vec2  u_size;   // canvas size, CSS px
uniform float u_dpr;
uniform vec3  u_ball;   // center x, y (CSS px, y-down), radius
uniform vec3  u_blob;
uniform float u_k;      // smooth-min radius
uniform vec3  u_tintA;  // ball-style gradient endpoints (linear-ish sRGB)
uniform vec3  u_tintB;
uniform vec2  u_grad;   // unit direction of the tint gradient, y-down
uniform float u_night;  // 0 = day, 1 = night
uniform vec3  u_glow;   // pointer glow: center x, y (CSS px), intensity 0..1
uniform float u_soft;   // scale of the soft lengths (glow depth, shadows): 1 for the ball
uniform float u_ring;   // 0: dark outline at the sides (the ball); 1: an even ring (the tool buttons)

// The interior from a captured backdrop (Safari/Firefox; 0 on Chromium).
uniform float     u_refract;
uniform sampler2D u_backdrop; // the page behind the layer box, same box as this canvas
uniform sampler2D u_lut;      // bezel displacement, px, over depth 0..u_bezel.x
uniform vec2      u_bezel;    // band width px, LUT length
uniform vec3      u_frost;    // saturate, contrast, brightness — the backdrop layer's CSS stack
uniform float     u_disperse; // dispersion: R bends by 1 - this, B by 1 + this (see REFRACTION)
uniform float     u_blur;     // frost sigma, CSS px (the liquid_glass_frost setting)

// ── Edge-rim knobs. Tunable. ────────────────────────────────────────
// Fitted to a round button in macOS Control Center (32pt), which reads
// rounder than SwiftUI's .clear glass: the same bright hairline, a little
// dimmer, and a dark outline that wraps further round the sides. The
// highlight is added to the backdrop (not blended over it), lit along the
// vertical axis, and has two parts: a hairline in the outer px and a glow
// that fades over a few px inward. At the sides a dark outline sits just
// outside the edge instead. Apple's rim is the same in px at every size
// (measured from 14 to 60pt), but on the 20px tool buttons a glow and a
// shadow sized for the ball shade the top and bottom far enough in to read
// as a circle stretched vertically. So the soft lengths (the glow's depth,
// both shadows' offset and blur) are scaled by u_soft, the shape's radius
// over the ball's; the crisp hairline and outline stay fixed in px.
// Glow: peak gain at the edge, and its exponential fade depth, px.
const float RIM_GLOW       = 0.17;
const float RIM_GLOW_DEPTH = 2.6;
// Hairline: extra gain and width, px.
const float RIM_HAIR       = 0.34;
const float RIM_HAIR_W     = 1.4;
// Angular falloff away from the light axis, as |normal.y|^pow. The glow is
// tight around the top and bottom; the hairline wraps most of the way round
// (about 60% as bright 45 degrees off the axis). Bright caps on dim sides
// read as a circle stretched vertically, so the wrap and the outline below
// are what keep a small circle looking round.
const float RIM_GLOW_POW   = 12.0;
const float RIM_HAIR_POW   = 1.4;
// Dark outline at the left and right edges, |normal.x|^pow, black: its
// opacity, and its width in device px (outside the edge, so it widens the
// silhouette a touch at the sides, as Apple's does). Kept at the .clear fit:
// Control Center's wraps further up the sides, which reads too heavy here.
const float EDGE_DARK      = 0.3;
const float EDGE_DARK_W    = 1.0;
const float EDGE_DARK_POW  = 3.3;
// The tool buttons' outline instead (u_ring = 1): the same band, even all
// the way round. On a white page a button's bright top and bottom vanish
// into the paper, and dark sides alone read as ")(", a circle stretched
// vertically; a faint even ring marks the circle the same in every
// direction. About half the side outline's strength, so the edge stays light.
const float EDGE_RING      = 0.22;
// Body tint opacity (the user's ball gradient). Apple's glass has none, so
// it stays faint; REFRACTION.toneOffset makes up the rest of the lift.
const float BODY_ALPHA_DAY   = 0.05;
const float BODY_ALPHA_NIGHT = 0.05;
// Elevation shadow under the shape. Apple's .clear glass has none, which
// leaves the ball floating ambiguously over flat pages, so it gets the lift
// of a floating control: a tight contact shadow hugging the rim (where the
// glass meets the page) and a soft key shadow cast downward. Each is the
// silhouette blurred by a Gaussian of the given sigma, px, so both stretch
// with the goo. Night alphas are higher: dark-on-dark needs more to read.
const float SHADOW_CONTACT_SIGMA = 1.6;
const float SHADOW_CONTACT_Y     = 0.5;
const float SHADOW_CONTACT_DAY   = 0.14;
const float SHADOW_CONTACT_NIGHT = 0.30;
const float SHADOW_KEY_SIGMA     = 6.0;
const float SHADOW_KEY_Y         = 4.0;
const float SHADOW_KEY_DAY       = 0.16;
const float SHADOW_KEY_NIGHT     = 0.34;

// ── Pointer-glow knobs. Tunable. ────────────────────────────────────
// Gaussian falloff radius, px: wide+faint on hover, tight+bright on press
// (interpolated by u_glow.z, which carries the hover/press intensity).
const float GLOW_HOVER_R = 30.0;
const float GLOW_PRESS_R  = 20.0;
// Additive gains for the glow's color and its contribution to alpha.
const float GLOW_GAIN    = 0.45;
const float GLOW_ALPHA   = 0.25;

/**
 * The field and its exact gradient: vec3(gradient.xy, distance).
 *
 * The two circles are joined by the cubic (C2) polynomial smooth-min
 *   smin(a, b, k) = min(a, b) - h^3 * k / 6,  h = max(k - |a - b|, 0) / k
 * inlined below. The quadratic form this replaces is only C1: its second
 * derivative steps where the clamp releases, so the silhouette's curvature
 * jumped discontinuously at |a - b| = k (measured: 1/35 exactly, then 35%
 * lower one sample later). Shading reads curvature, so a G1-but-not-G2 join
 * is invisible in the outline and shows as a hard crease in the rim — the
 * "glass cone edge" on the stretched bridge. h^3 has zero first *and*
 * second derivative at h = 0, which removes it. Peak correction is k/6
 * against the quadratic's k/4, so u_k carries a matching 1.5x (see
 * GooState.sample) and the silhouette is otherwise unchanged.
 * refraction_map.js's smin() must stay identical to this.
 *
 * The gradient is analytic rather than dFdx/dFdy-derived — screen
 * derivatives are constant across a 2x2 fragment quad, which is enough to
 * stipple the rim on a shape this small. Differentiating the above:
 *   grad = (g1 + g2)/2 + sign(a - b) * (h^2 - 1)/2 * (g1 - g2)
 * The sign() discontinuity at a == b is multiplied by (h^2 - 1), which is
 * exactly 0 there, so the gradient stays continuous across the seam.
 *
 * Note |grad| < 1 wherever the two circles blend (it sags to ~0.78 over a
 * fully stretched bridge): a smooth-min is not a distance field. Callers
 * that spend the distance in px must divide it out.
 */
vec3 fieldAndGrad(vec2 p) {
  vec2 r1 = p - u_ball.xy;
  vec2 r2 = p - u_blob.xy;
  float l1 = max(length(r1), 1e-5);
  float l2 = max(length(r2), 1e-5);
  float a = l1 - u_ball.z;
  float b = l2 - u_blob.z;
  vec2 g1 = r1 / l1;
  vec2 g2 = r2 / l2;

  float u = a - b;
  float h = max(u_k - abs(u), 0.0) / u_k;
  float d = min(a, b) - h * h * h * u_k * (1.0 / 6.0);
  vec2  g = 0.5 * (g1 + g2) + 0.5 * sign(u) * (h * h - 1.0) * (g1 - g2);
  return vec3(g, d);
}

/** Euclidean-corrected distance, px — see fieldAndGrad's |grad| note. */
float fieldDist(vec2 p) {
  vec3 fg = fieldAndGrad(p);
  return fg.z / max(length(fg.xy), 1e-4);
}

/**
 * Coverage of the silhouette blurred by a Gaussian of sigma px, at signed
 * distance d from its edge: Phi(-d / sigma), with the logistic approximation
 * of the normal CDF (max error under 1%). Exact for a straight edge, and
 * close for one whose radius is large against sigma.
 */
float blurredCoverage(float d, float sigma) {
  return 1.0 / (1.0 + exp(1.702 * d / sigma));
}

/**
 * The captured backdrop at q (CSS px), frosted by a Gaussian of sigma
 * u_blur px: a 5×5 Gaussian of sigma one tap, with the taps u_blur px
 * apart. Taps further apart than a texel would skip the texels between and
 * leave the page's detail showing through as streaks, so they read a mip
 * level whose texels span the tap spacing. Up to 1px that is eased off by
 * one level, so at u_blur = 1 on a 2x display it is level 0, whole-px taps,
 * the 1px frost of the fit exactly; from 2px on it is the full level.
 * textureLod because the callers branch per pixel, where implicit
 * derivatives are undefined.
 */
vec3 backdropBlurred(vec2 q) {
  if (u_blur < 0.01) return textureLod(u_backdrop, q / u_size, 0.0).rgb;
  const float W[5] = float[5](0.05449, 0.24420, 0.40262, 0.24420, 0.05449);
  float lod = max(log2(u_blur * u_dpr) - clamp(2.0 - u_blur, 0.0, 1.0), 0.0);
  vec3 acc = vec3(0.0);
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      vec2 uv = (q + vec2(float(i), float(j)) * u_blur) / u_size;
      acc += W[i + 2] * W[j + 2] * textureLod(u_backdrop, uv, lod).rgb;
    }
  }
  return acc;
}

/**
 * saturate() then contrast() then brightness(), as CSS filters compute them:
 * in sRGB, clamped after each step (measured on Chromium and Gecko).
 */
vec3 frost(vec3 c) {
  float s = u_frost.x;
  c = clamp(vec3(
    dot(c, vec3(0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s)),
    dot(c, vec3(0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s)),
    dot(c, vec3(0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s))
  ), 0.0, 1.0);
  c = clamp((c - 0.5) * u_frost.y + 0.5, 0.0, 1.0);
  return clamp(c * u_frost.z, 0.0, 1.0);
}

void main() {
  // DOM-matched coordinates: CSS px, origin top-left, y-down.
  vec2 p = vec2(gl_FragCoord.x, u_size.y * u_dpr - gl_FragCoord.y) / u_dpr;

  // Distance and outward normal in one evaluation.
  vec3 fg = fieldAndGrad(p);
  float gm = max(length(fg.xy), 1e-4);
  vec2 g = fg.xy / gm;

  // Silhouette AA runs on the *raw* field: fwidth already divides out the
  // field's local scale, and the raw value stays finite at the interior
  // point where the two circles' gradients cancel (|grad| -> 0). The
  // normalized distance blows up there, and fwidth of it with it, which
  // would punch a soft hole through the middle of the bridge. The ramp is
  // one device px wide (half of fwidth each way), as crisp as Apple's edge;
  // a wider one smears the side outline into the page.
  float aa = max(0.5 * fwidth(fg.z), 0.001);
  float body = smoothstep(aa, -aa, fg.z);

  // Everything below spends the distance as an absolute length in px, so it
  // uses the gradient-normalized distance: the raw smooth-min under-reports
  // depth by up to 1.28x over the bridge, which used to fatten the rim band
  // exactly where the blend seam already drew the eye. Near that same
  // interior singularity d -> -inf, which every consumer below saturates on
  // as "deep interior" — the correct answer there.
  float d = fg.z / gm;

  // Elevation shadow, only visible outside the body. The two layers combine
  // as stacked shadows do: each covers what the other left.
  float contact = blurredCoverage(fieldDist(p - vec2(0.0, SHADOW_CONTACT_Y * u_soft)),
                                  SHADOW_CONTACT_SIGMA * u_soft)
                * mix(SHADOW_CONTACT_DAY, SHADOW_CONTACT_NIGHT, u_night);
  float key = blurredCoverage(fieldDist(p - vec2(0.0, SHADOW_KEY_Y * u_soft)),
                              SHADOW_KEY_SIGMA * u_soft)
            * mix(SHADOW_KEY_DAY, SHADOW_KEY_NIGHT, u_night);

  // Dark outline: a band EDGE_DARK_W device px wide just outside the edge,
  // around the horizontal axis. It covers the page like the shadow does.
  float outer = smoothstep(aa, -aa, fg.z - EDGE_DARK_W / u_dpr * gm);
  float outline = max(outer - body, 0.0)
                * mix(EDGE_DARK * pow(abs(g.x), EDGE_DARK_POW), EDGE_RING, u_ring);
  float shadow = 1.0 - (1.0 - (1.0 - body) * (1.0 - (1.0 - contact) * (1.0 - key)))
                     * (1.0 - outline);

  // Rim: glow + hairline around the vertical light axis. e is the depth
  // inside, px.
  float e = max(-d, 0.0);
  float vert = abs(g.y);
  float rim = RIM_GLOW * exp(-e / (RIM_GLOW_DEPTH * u_soft)) * pow(vert, RIM_GLOW_POW)
            + RIM_HAIR * smoothstep(RIM_HAIR_W, 0.0, e) * pow(vert, RIM_HAIR_POW);

  // Glass body tint from the user's ball gradient, kept translucent.
  float gc = clamp(0.5 + dot(p - u_ball.xy, u_grad) / (2.0 * u_ball.z), 0.0, 1.0);
  vec3 tint = mix(u_tintA, u_tintB, gc);

  float bodyAlpha = mix(BODY_ALPHA_DAY, BODY_ALPHA_NIGHT, u_night);
  vec3 rimColor = mix(vec3(1.0), vec3(0.75, 0.82, 0.95), u_night);

  // The rim adds light without covering the backdrop (alpha untouched).
  vec3 col = tint * bodyAlpha + rimColor * rim;
  float alpha = bodyAlpha;

  // Pointer-tracking specular glow. Follows the cursor over the surface
  // (faint on hover, bright on press); the body multiply at output masks
  // it to the metaball silhouette, so it rides the goo like the rim.
  float gdist = length(p - u_glow.xy);
  float grad  = mix(GLOW_HOVER_R, GLOW_PRESS_R, smoothstep(0.4, 1.0, u_glow.z));
  float glow  = exp(-gdist * gdist / (2.0 * grad * grad)) * u_glow.z;
  vec3 glowColor = mix(vec3(1.0), vec3(0.80, 0.87, 1.0), u_night);
  col += glowColor * glow * GLOW_GAIN;
  alpha = clamp(alpha + glow * GLOW_ALPHA, 0.0, 1.0);

  // Premultiplied output; the shadow is pure black so it only adds alpha.
  vec4 glass = vec4(col * body, alpha * body + shadow);

  // The page behind the glass, under everything above. Same mapping as the
  // Chromium displacement map (refraction_map.ts computeDisplacementField):
  // depth e into the band picks a displacement off the LUT, and the page is
  // read that far inward along the normal; deeper in, it is read in place.
  // Opaque over the whole body, like the backdrop layer it stands in for.
  //
  // Dispersion: glass bends short wavelengths more than long ones, so in
  // the band each channel is read at its own displacement, red the least
  // and blue the most, as the Chromium filter's three displacement passes
  // do. Each read is frosted whole before its channel is kept, because
  // saturate mixes channels and the Chromium filter saturates before it
  // splits them. Deeper in, where the LUT is 0, one read serves all three.
  if (u_refract > 0.5 && body > 0.0) {
    float disp = 0.0;
    if (e < u_bezel.x) {
      float n = u_bezel.y;
      float t = (e / u_bezel.x) * (n - 1.0);
      disp = textureLod(u_lut, vec2((t + 0.5) / n, 0.5), 0.0).r;
    }
    vec3 page;
    if (disp * u_disperse > 0.05) {
      page = vec3(
        frost(backdropBlurred(p - g * disp * (1.0 - u_disperse))).r,
        frost(backdropBlurred(p - g * disp)).g,
        frost(backdropBlurred(p - g * disp * (1.0 + u_disperse))).b
      );
    } else {
      page = frost(backdropBlurred(p - g * disp));
    }
    glass += (1.0 - glass.a) * vec4(page * body, body);
  }
  outColor = glass;
}
`;
