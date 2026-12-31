## The fundamental constraint: nothing can "see" the page except backdrop-filter

Glass is convincing only if it distorts what's behind it. But your toolbar is a content script drawing on top of arbitrary pages, and there is no API that hands you the pixels behind an element — not for a canvas, not for anything. The single exception is CSS backdrop-filter: the browser itself grabs whatever is rendered behind an element, runs it through a filter, and paints the result. You never touch the pixels; you only describe the processing.

That constraint splits the whole feature into two halves that can't be merged:

- Things that need the page pixels (blur, saturation, refraction) → must be expressed as a backdrop-filter on a plain div: .glass-backdrop.
- Things painted on top (the tint, the bright edge, the shadow) → drawn by us on a <canvas>: .glass-canvas.

Both are 200×200px layers stacked under your floating ball. Everything else in the system is about making these two layers agree on what shape the goo is at every instant.

## The shape: one formula instead of geometry

The goo is never stored as an outline. It's stored as) — a function you can ask, for any point on screen:"how far are you from the goo's surface?" Negative answer = you're inside; positive = outside; zero = exactly on the edge.

For one circle that function is trivial: distance-froo is two circles (the ball, and the small "lag blob"

This SDF is the single source of truth. It's written twice — once in GLSL for the canvas, once in JavaScript for the displacement map — but it's the same formula with the same inputs, so the two layers always describe the same shape.

## The canvas half: what a "shader" actually is

Strip away the mystique: a fragment shader is a tiny function that the GPU runs once per pixel, in parallel, for all ~160,000 pixels of our layer. it receives the pixel's coordinates and a handful of shared numbers we pass in each frame (ball position, blob position, radii, your tint colors — these are the "uniforms"), . That's the whole model. No loops over the image, nodrawing commands — just "given this pixel, what color?"

Ours does four cheap things per pixel:

1. Am I inside? Evaluate the SDF. Use smoothstep (a soft threshold) around zero so the edge fades over one device pixel instead of stair-stepping — that's the anti-aliasing. Keep it that narrow: Apple's edge is crisp, and a wider ramp smears the side outline into the page.
2. Tint. Inside pixels get your ball gradient color at very low opacity, so the glass has a hint of body.
3. Edge rim. Take the SDF's gradient — which direction is "outward" from here. Near the edge, add light: a hairline in the outer px plus a glow fading over a few px inward, both strongest where outward points straight up or down. The glow stays close to the top and bottom; the hairline wraps most of the way round, fading toward the sides. The left and right edges get a dark one-device-pixel outline instead, just *outside* the edge. The rim adds to the backdrop rather than covering it. Shape and gains are measured from SwiftUI's `.glassEffect(.clear)`, with the highlight dimmed to match a round button in macOS Control Center (see "Matching Apple's glass" below).
4. Shadow. Outside the body, ask the SDF how far this pixel is from the edge and turn that into the coverage of the silhouette blurred by a Gaussian (`blurredCoverage`, a logistic approximation of the normal CDF). Two such layers stack: a tight contact shadow hugging the rim and a soft key shadow asked a few pixels up, so it falls below the ball. A drop shadow for free, with no blur pass. Apple's `.clear` has none; this is what separates the ball from a flat page (see "Tuning the look").

Because everything derives from the SDF, when the blob stretches out, tint, rim and shadow all stretch with it. no shapes to update — the formula's inputs changed, and every pixel re-answers.

## The backdrop half: refraction as an SVG filter

Now the part you have the vocabulary for. Real glass bends light — content near the rim appears shifted. fedisplacementmap is precisely that operation: for each output pixel, it reads a pixtwo of its channels as a "go fetch your color from over there" offset. Red = horizontal shift, green = vertical, 128 = don't move. So if we can paint an image describing how glass bends light, the browser does the bending — and because the filter is attached via backdrop-filter: url(#...), the thing being bent is the live page.

How we paint that image (this is refraction_map.js, the kube.io technique):

Step 1 — physics, done once. Imagine slicing the glass edge and looking at its cross-section: the surface rises from zero at the silhouette to full height toward the interior (your profile/bezelheight/thickness knobs shape this hill). for 128 sample points along that slope, we shoot a ray straight down (your eye looking at the page), bend it at the surface using Snell's law — the "light entering denser medium bends" formula, with your refractiveInde page, noting how far sideways it drifted. Result: alittle table of 128 numbers — "at this depth inside the edge, the page appears shifted by this many pixels." Steep slope near the edge →big shift; flat center → no shift. This table is the changes.

Step 2 — painting, every frame. Walk over a 200×200 canvas. For each pixel, ask the JavaScript copy of the sdf: how deep inside the goo am i? look the shift magnitude up in the table. ask the sdf's gradient: which way is "inward"? multiply the two, encode as red/green around 128, and you have the displacement map for thend taper included, because the smooth-min already putthem inside the field. The canvas becomes a PNG data-mage.

The full filter graph is then plain SVG-filter plumbing you can read top to bottom:

feImage → the map we just painted
feGaussianBlur → frost, before the bend so the squeezed rim keeps its detail
feColorMatrix → saturation (0.8: slightly muted). Linear and per pixel, so it commutes with the bend and the blurs; done first, it leaves the dispersion fringes their colour
feDisplacementMap ×3 → bend the page backdrop using map R/G, at three scales: red at 1 − dispersion, green at 1, blue at 1 + dispersion (one pass when dispersion is 0)
feColorMatrix ×3, feComposite arithmetic ×2 → keep red from the first, green from the second, blue from the third, and sum them back into one image
feGaussianBlur → a little more, to hide feDisplacementMap's nearest-neighbour grain
feComponentTransfer → lift: out = in + toneOffset
feComposite "in" → cut out the goo shape with the map's ALPHA channel

That last line is the fix from our final round. While painting the map we also write "is this pixel inside the goo?" into its alpha (with a soft 1.5px edge), and the filter clips its own output with it. Why alpha and not a spare colour channel: see "The refraction map" below.
Before, the visible outline came from a clip-path buionstruction (Bézier arcs and fillets) that disagreedwith the SDF exactly at the viscous taper — hence your dead delta region. Now the shape that refracts and the shape you see are the same pixels of the same image. They cannot disagree.

## The refraction map

`computeDisplacementField` (`refraction_map.ts`) writes one RGBA pixel per map pixel:

| Channel | Meaning                                                                                                                                     |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| R, G    | Displacement, `128 + 127 * component / maxDisp`. 128 is no shift.                                                                           |
| B       | Unused, always 0.                                                                                                                           |
| A       | Body coverage: 1 inside the goo, 0 outside, a 1.5 px anti-aliased ramp at the edge. The filter's `feComposite in` masks its output with it. |

- **The vector field.** Pixels beyond the edge slack (`CLIP_SLACK`) or deeper than the bezel band stay neutral. Inside the band the vector is the bezel LUT at that depth, along the inward SDF gradient. With `bezelWidth` equal to the shape's inradius the band covers the whole interior: a full dome, nothing flat.
- **The mask is the silhouette.** In refract mode there is no CSS clip-path. The Bézier outline and the smooth-min field disagree at the bridge taper, and a clip would carve refraction-free slivers out of it. The mask is the field itself, so the frost can never extend past or fall short of the refracting shape.
- **Why the mask is in alpha.** Chromium colour-converts the map's RGB from sRGB to the display's colour space before the filter reads it. With the mask in blue, a non-sRGB display got ~12% instead of 0 outside the body, and a faint displaced copy of the page showed across the whole 200 px box. Alpha is never colour-managed. `feDisplacementMap` reads the map unpremultiplied, so a zero alpha outside the body does not disturb R/G inside it.
- **Known limitation.** The R/G vectors are still converted, so on a non-sRGB display the refraction inside the body is slightly off. There is no clean fix: the vectors need two channels of one image, and Chromium also converts RGB at every two-input filter primitive, so they can't be carried in alpha and joined inside the filter either.
- The function is pure, separate from the canvas step, so it can be unit-tested outside the browser.

## The choreography

At rest, nothing runs — one cached canvas frame, one cached map. When you drag or click, the physics wake a requestAnimationFrame loop, and each frame does three writes: push new uniforms to the shader (the GPU repaints instantly), repaint the displacement map from the moved SDF (~3–4ms, at reduced resolution during motion), and swap it into the feImage. When the spring settles, one final frame re-paints the map at double resolution for a crisp resting ball, and the loop stops.

One asterisk: SVG filters as backdrop-filter only render in Chromium — Safari and Firefox parse the CSS and silently paint nothing. So this refraction path is gated behind a Chromium check, and other browsers bend the rim another way: see "Safari and Firefox" below.

Your mental model in one paragraph

One math function defines the goo. The GPU canvas asks it per-pixel to paint what's on the glass; a per-frame image asks it per-pixel to tell the browser how to bend and mask what's behind the glass; and the physics just wiggles that function's inputs. Every knob you've been tuning is either reshaping the glass hill (REFRA light (RIM_* in the shader), or changing the fluid'sbehavior (goo_state.js).

## Matching Apple's glass

The REFRACTION constants and the shader's rim knobs are fitted to SwiftUI's `.glassEffect(.clear, in: Circle())` on a 70pt circle (macOS 27). The rim was refitted later, first to `.clear` at 20pt and 60pt, then to a Control Center button (see "The rim" below). The method: render the native circle over flat grays and over gray ramps in x and y, capture the window, and invert. The flat grays give the tone (out = 0.954·in + 0.127, linear in sRGB), and the ramps give, per output pixel, the backdrop point it samples. Run our page through the same captures in headless Chrome and compare.

What Apple's clear glass does:

- **Refraction.** Inward displacement lives in a band about 18pt wide at the rim. It scales with the radius (about R·(1 − e/24)^3.5, with e the depth in pt) and reaches nearly R at the edge. The outermost pixels therefore show a mirrored, squeezed copy of the middle, and the middle is unbent. The squircle bezel (width 26, height 30, thickness 10, n = 2) reproduces the curve to within 0.4px.
- **Frost.** A blur of about 1pt, applied before the bend; saturation about 0.8.
- **Rim (`.clear`).** Additive light along the vertical axis: a hairline in the outer 1.5pt that wraps most of the way round (about half as bright 45° off the axis), and a glow that falls off as exp(−e/2.4) and stays near the top and bottom. At the left and right a dark outline, one device pixel wide and about 43% black, sits just *outside* the shape, so the silhouette is a pixel wider than tall there. The edge itself is crisp: one device pixel of anti-aliasing. All of it is the same in px at every size (measured at 14, 20, 35 and 60pt), and it looks the same in light and dark appearance.
- **Shadow.** None on `.clear`; a barely visible one on `.regular`.

`.regular` is the same lens under a much heavier white veil (out ≈ 0.48·in + 0.52), with the refraction mostly washed out.

The rim decides whether a small circle reads as round. Bright caps at the top and bottom over soft, dim sides read as a circle stretched vertically, which is how the tool buttons first looked. Measuring it in rings of one device pixel, angle by angle, at the edge and just outside it, showed that an earlier fit that sampled only inside the edge had missed the outside outline, kept the hairline too close to the vertical axis and the edge too soft.

#### The rim: Control Center rather than `.clear`

The shipped highlight is fitted to a round button in macOS Control Center (32pt, captured at 2×), which reads rounder than `.clear`. Its bright hairline has the same shape as `.clear`'s but is about 15% dimmer, and the glow with it; the shader matches its highlight to about 2 levels RMS across the rim band. Control Center's dark outline also wraps much further up the sides (about twice as dark 60° off the vertical), but on our glass that read as too heavy an edge, so the outline stays at the `.clear` fit. The ring measurements and the fit were done with a numpy copy of the shader's rim and edge, checked against the real shader to under a level.

### Beyond Apple's clear glass

Two things are added on top of the fit: an elevation shadow, because `.clear` has none and over a flat page the ball barely separates from it, and chromatic dispersion at the rim. Both can be tuned back to Apple's look; see "Tuning the look".

## Tuning the look

Every constant that shapes how the glass looks, by what it changes. The material constants (`REFRACTION`, `FROST`) live in glass_material.ts, shared by the ball and the tool buttons, so a change there changes both. The two render paths share them: the Chromium SVG filter and the Safari/Firefox shader read the same `REFRACTION` numbers, and the canvas pass (rim, tint, shadow) is the same shader on both. To see a change on the Safari/Firefox path without leaving Chrome, set `localStorage.hover_glass_capture = "1"` and reload.

### Brightness

What the page looks like through the middle of the ball, in sRGB, is the toned page with the body tint laid over it:

    out = (1 − BODY_ALPHA) · (toneSlope · in + toneOffset) + BODY_ALPHA · tint

With the defaults (`toneSlope` 1, `toneOffset` 0.075, `BODY_ALPHA_DAY` 0.05, the default white ball gradient) that is about `0.95 · in + 0.121`. Apple's `.clear` measured `0.954 · in + 0.127`, so the day glass is a touch dimmer than Apple's. The lift shows most over dark content (night pages, dark wallpapers), as a grey veil; over white paper the output clips at white, so it barely shows there.

| Constant                             | Where             | Default    | What it does                                                                                                                                         |
| ------------------------------------ | ----------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REFRACTION.toneOffset`              | glass_material.ts | 0.075      | **The main brightness knob.** A flat lift added to the page through the glass. Lower it to dim the glass: 0.06 gives about `0.95 · in + 0.107`.      |
| `REFRACTION.toneSlope`               | glass_material.ts | 1          | Contrast of the page through the glass. Below 1 pulls whites down as well as lifting blacks less, so it dims bright pages, which `toneOffset` can't. |
| `REFRACTION.frostSaturate`           | glass_material.ts | 0.8        | Saturation of the page through the glass. Not brightness, but lower reads as greyer and so paler.                                                    |
| `BODY_ALPHA_DAY`, `BODY_ALPHA_NIGHT` | glass_shaders.ts  | 0.05       | Opacity of the ball's own gradient over the page. With the white default gradient (or the night tint), more of it is more veil.                      |
| `RIM_GLOW`, `RIM_HAIR`               | glass_shaders.ts  | 0.17, 0.34 | Additive light on the top and bottom edges; the hairline wraps round toward the sides (`RIM_HAIR_POW`).                                              |
| `EDGE_DARK`, `EDGE_DARK_POW`         | glass_shaders.ts  | 0.43, 3.3  | The dark outline just outside the left and right edges, and how far up the sides it reaches. It balances the bright hairline.                        |
| `EDGE_RING`                          | glass_shaders.ts  | 0.22       | The tool buttons' outline instead: the same band, as an even ring. Raise it for a firmer circle on white pages.                                     |
| `GLOW_GAIN`, `GLOW_ALPHA`            | glass_shaders.ts  | 0.45, 0.25 | The pointer glow, only while hovering or pressing.                                                                                                   |

`toneSlope` and `toneOffset` feed the Chromium filter directly and the shader through `FROST`, which is derived from them. The one copy to restate by hand is the CSS fallback frost on `.glass-backdrop` in liquid_glass.css (`brightness = toneSlope + 2 · toneOffset`, `contrast = toneSlope / brightness`). It only shows where neither refraction path mounts.

### Frost (blur)

The blur is a user setting, **Glass Frost** in Settings (`liquid_glass_frost`, CSS px, Gaussian sigma; 0 to 5, `GLASS_FROST_RANGE` in config.ts; default 1, which is Apple's `.clear`). The slider shows no number, only the range. `GlassEffect.setFrost()` applies it live on every path:

- **Chromium.** The filter blurs before the displacement (`stdDeviation` set from `preBendBlur()`) and again by a fixed `frostBlurPost` 0.5 after it, to hide `feDisplacementMap`'s nearest-neighbour grain. The setting moves only the first, so that the two add up to it in variance. At 1 the first is `frostBlur`, the fitted 0.8.
- **Safari and Firefox.** The shader's 5×5 Gaussian spaces its taps the frost apart and reads them from a mip level of the page copy whose texels span the spacing, so a wide frost doesn't leave the page's detail showing through as streaks. At 1 on a 2× display it reads level 0 with whole-px taps, which is the fitted 1px exactly.
- **CSS fallback.** `blur(var(--glass-frost))`.

The tool buttons follow the setting too (see "The tool buttons"). The jump popup keeps its own `blur(3px)` frost in liquid_glass.css.

### Shadow

The elevation shadow is drawn by the canvas pass outside the body: two layers of the silhouette, each blurred analytically by a Gaussian (`blurredCoverage`), stacked as `1 − (1 − contact)(1 − key)`. They are in glass_shaders.ts.

| Constant                       | Default    | What it does                                                                                  |
| ------------------------------ | ---------- | --------------------------------------------------------------------------------------------- |
| `SHADOW_CONTACT_SIGMA`         | 1.6 px     | Softness of the contact shadow, the dark line hugging the rim where the glass meets the page. |
| `SHADOW_CONTACT_Y`             | 0.5 px     | How far down it is offset.                                                                    |
| `SHADOW_CONTACT_DAY`, `_NIGHT` | 0.14, 0.30 | Its opacity.                                                                                  |
| `SHADOW_KEY_SIGMA`             | 6 px       | Softness of the key shadow, the diffuse one cast below the ball.                              |
| `SHADOW_KEY_Y`                 | 4 px       | How far down it falls: more reads as floating higher.                                         |
| `SHADOW_KEY_DAY`, `_NIGHT`     | 0.16, 0.34 | Its opacity.                                                                                  |

Night is stronger because dark on dark needs more alpha to read. All four alphas at 0 is Apple's `.clear`. Keep `SHADOW_KEY_Y + 3 · SHADOW_KEY_SIGMA` well under the 60 px margin around the container (`MARGIN` in glass_effect.ts), or the shadow is cut off at the canvas edge when the blob is stretched toward it.

### Dispersion

`REFRACTION.dispersion` (glass_material.ts, default 0.04) bends red by `1 − dispersion` of the fitted bezel and blue by `1 + dispersion`, with green at exactly the fit, so contrasty edges seen through the rim split into thin coloured fringes, as a real lens's index rising toward blue does. On Chromium it is three `feDisplacementMap` passes at the three scales, recombined per channel; on Safari and Firefox the shader reads the page copy once per channel, only in the band where the bend is non-zero.

Keep it small. The outermost pixels show a mirrored copy of the page from about a radius inward, so a few percent more bend sweeps across a lot of page: at 0.04 red and blue part by under 3 px at the edge, and at 0.1 the whole rim turns into a yellow-and-blue ring over any black-and-white boundary. 0 turns it off and puts the Chromium filter back to a single displacement pass.

## Safari and Firefox: refracting a copy

Safari and Firefox take only CSS filter functions as a backdrop-filter. Those can blur and tone the page behind the ball, but none of them moves a pixel, so there is no way to bend the rim through the backdrop. What gets around the "nothing can see the page" rule is that in the viewer, almost everything behind the ball is our own: the PDF pixels live in page canvases we render (with night mode baked into them), and around them is the body background. Code can read those.

So on those engines the whole ball is drawn from a copy of the page:

- `BackdropCapture` (backdrop_capture.ts) repaints the 200 px box behind the ball into a small 2D canvas: the root and body backgrounds (image wallpaper, gradient or flat colour), each in-range page's drop shadow and paper colour, its base canvas and its zoom detail canvas, rotated as the page is and clipped to the pane's scroll area. Over those, overlay_paint.ts repaints the pane's overlay layers in their stacking order: search hits, annotations (highlights, underlines, their dashed outlines, finished drawings), then comment cards. Each SVG rect or path is redrawn from its geometry, its `transform` and its computed fill, stroke and opacity, placed through the layer's viewBox and on-screen box. Each comment card's visible box (the text box, or the collapsed tab) is redrawn from its laid-out rectangle and computed style: outer shadow, its own frosted backdrop, background colour, inset glow, then its text or icon. Reading computed style means colours, hover and selected shades, a rotated pane's dimming and values mid-transition all come from the CSS, with no table of colours to keep in step.
- Card text is drawn word by word where the browser laid each word out (measured with a `Range`), not re-wrapped: the middle of the ball shows the copy unbent, so a line breaking one word differently would show where the ball's edge crosses the card. Positions are kept per card, relative to its text box, until the text, its width or its font changes; scrolling and moving reuse them.
- A card frosts what is under it (`backdrop-filter: blur(5px) brightness(1.1)`). Canvas filters can't stand in, because Safari ignores `ctx.filter`, so the blur is the copy's patch shrunk by halves and scaled back up smoothly, about the same Gaussian, and brightness adds the patch onto itself. Only a fifth of it shows through the card's background anyway.
- The WebGL pass draws that copy under the glass, over the whole body. In the band it reads the copy along the same bezel LUT as the Chromium map, with the same normal and depth from the field, three times, one per colour channel at the dispersion's three scales (each read frosted whole before its channel is kept, as the Chromium filter saturates before it splits); deeper in, where the LUT has fallen to 0, it reads it once, in place. Then it blurs it (a 5×5 Gaussian of sigma the frost setting, 1 px by default; see "Frost (blur)") and tones it (`saturate`, `contrast`, `brightness`, as CSS computes them, in sRGB) with the numbers of the CSS fallback frost (`FROST` in glass_material.ts).
- `.glass-backdrop` is off (`data-glass-refract="capture"`): it would only be a second image of the same page to line up with the first.

### Why not bend only the rim

An earlier version kept the live frost for the middle and drew only the bent band from the copy, fading out into the frost. That needs two images from two pipelines, the compositor's live frost and our copy through WebGL, to agree to the level where they meet, and they never quite did. Colour management, the display profile, timing and resolution all differ. The worst of it: Safari runs backdrop filters on the display's encoding rather than sRGB, so on an external display whose profile maps sRGB grey 40 to 36 and 80 to 70, the live middle came out up to 15 levels brighter than the band on night paper. Drawing the band untoned under the frost fixed that number, and a ring was still visible in dark scenes on both displays. With one image there is no seam to hide.

Things to know about it:

- **What it leaves out.** Only what the copy repeats shows through the ball. Missing under it: the text selection, a stroke while it is being drawn (it lives in its own canvas until it is finished), and a card's hover-only edit and delete buttons (the pointer can't be over a card under the ball).
- **When it is refreshed.** The copy is redrawn on scroll, wheel, touch and resize events (through three trailing frames, so a pinch transform set later in the same frame is picked up), whenever a page renders (renders set `data-tone`, which a MutationObserver watches), on night-mode and wallpaper changes, when an overlay layer changes (a MutationObserver on each layer the copy has met catches marks added, removed or restyled), on every frame while an overlay it painted has a transition running (`getAnimations()`, so a hover fade is followed to its end), and on any animation frame in which the ball moved. During a drag, `DragController` moves the ball and scrolls the page from its own animation-frame callback, which runs after the glass's. A copy taken in the glass's callback would show the page a frame earlier: 38 px behind in a fast drag scroll. So the drag loop calls `afterDragWrites()` once its writes are in, and the copy is taken there instead. A zoom has the same problem with no loop to hook: a pinch's preview transform comes off in a timer, and the zoom lays the pages out in the next frame callback, so a copy taken earlier in that frame catches the pages at the old scale. Zooming out, that put paper under a ball that was over the wallpaper, white until the next page render, about 100 ms. Safari hit it sometimes: its frames run at 60 Hz, where the three trailing frames of the last wheel event end close to the pinch's 50 ms end delay. So a ResizeObserver also watches each pane's scroll area and stage: every zoom changes the stage's size, and its callback runs after the frame's layout and before its paint, so the copy is retaken and the ball redrawn before that frame is shown. A frame with nothing new behind the ball reuses the last copy.
- **Lag.** Safari and Firefox scroll on the compositor, and the copy follows the main thread's scroll position. During a fast scroll the ball can show the page a frame behind the page around it.
- **Cost.** The copy is a few `drawImage` calls into a 400×400 canvas at 2× plus one texture upload: about 0.4 ms in Chrome and 2 ms in headless Firefox, which draws canvases in software.
- **Checking it against Chromium.** `localStorage.hover_glass_capture = "1"` and a reload puts Chromium on this path too, so the two can be diffed on the same page. With the ball held stretched over night-mode text, the two differ by under half a level on average over the ball's box, most of it sharpness in the bent text: the SVG path blurs again after its nearest-neighbour displacement, and this one doesn't need to.

## The tool buttons

The six tool buttons are made of the same glass as the ball (glass_buttons.ts, owned by `GlassEffect`, mounted and unmounted with it). Each one keeps its DOM, its expand animation and its hit-testing; only the material changes:

- **The bend.** The ball's bezel scaled to the button's 20 px radius (`scaledBezel` in glass_material.ts): every length times 20/35, so the band is the same share of the radius and every displacement shrinks with it. Snell's law has no length scale of its own, so this is the same piece of glass made smaller, not a stronger lens. Dispersion, frost (the Glass Frost setting) and tone are the ball's numbers.
- **The canvas.** A `.glass-btn-canvas` child, 16 px larger than the button on each side for the shadow, drawn by the ball's own shader with a single circle: tint, rim and the elevation shadow. The crisp parts of the rim, the hairline and the dark outline, keep their width in px, as Apple's do. The soft parts, the glow's depth and both shadows' offset and blur, are scaled by the radius over the ball's (`setSoftScale`, the shader's `u_soft`): sized for the ball, they shaded the top and bottom of a 20 px button far enough in that it read as stretched vertically. The dark outline is also different: an even ring all the way round (`EDGE_RING`, 0.22, switched on by `setEvenRing`, the shader's `u_ring`) instead of the ball's dark sides. On a white page a button's bright top and bottom vanish into the paper, and dark sides alone read as ")(", taller than wide. All six share one offscreen WebGL2 context; each frame is drawn there and copied into the button's 2D canvas.
- **Chromium.** The button's own `backdrop-filter` is a second refraction filter, `#hover-glass-button-refraction`: the ball's chain (`refractionFilterMarkup`), with a fixed map for a 40 px circle built once at 3× resolution. The map lives in the button's local space, so it scales with the button's expand and hover transforms. Nothing on the canvas depends on where the button is, so one frame serves all six.
- **Safari and Firefox.** The live frost is off, and the shader draws each button's interior from a copy of the page behind it, as for the ball (its own `BackdropCapture`). A copy is taken when anything that refreshes the ball's copy fires (GlassEffect forwards it), and on every frame while a button is mid-transition (expand, collapse, hover), since a moving lens sees a different patch of page each frame. Collapsed buttons are scale 0 and are skipped.
- **CSS.** liquid_glass.css keys the new look off `data-glass-buttons` on the wrapper (`refract`, `capture` or `frost`), which `GlassButtons` sets once it has mounted. Until then, or without WebGL2 for it, the buttons keep the plain frosted circle under `[data-glass="on"]`.

`MARGIN` in glass_buttons.ts must cover the key shadow at the button's scale (`(SHADOW_KEY_Y + 3 · SHADOW_KEY_SIGMA) · 20/35`, 12.6 px), and the `.glass-btn-canvas` inset and size in liquid_glass.css restate it.

Not yet in the glass: the jump-to-page popup and its to-top button, which still wear the old button material (`blur(3px) saturate(160%)` and inset rims).
