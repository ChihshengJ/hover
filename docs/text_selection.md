# Text Selection

How Hover selects text on a page. Hover works out the selection from
PDFium's character boxes and paints it itself. The browser's selection engine
never decides what is selected. The browser gets a copy of the result, so that
screen readers and OS features still see it.

---

## 1. Why not the browser's selection

The first text layer came from pdf.js. It was one invisible span per line,
laid out in a fallback font and stretched with a single `scaleX` to the
line's width. The browser's own selection ran on those spans. pdf.js's
`endOfContent` trick held it in place: during a drag, an overlay covering the
whole page was moved to just after the span being selected.

That design caused two problems:

- **The ends snapped to the end of the line.** Spans covered only about 1.08×
  the glyph height, so there was empty space between lines. A pointer over a
  gap, past a line's end, or in a gutter landed on the overlay. The overlay
  sat after the current span, and the span was a whole line. So the
  selection jumped to the end of the line.
- **Characters weren't where the glyphs were.** A uniform `scaleX` on a
  different font only gets the two ends of a line right. Between them, glyph
  proportions differ, and justified text puts its extra width in the word
  spaces, not across every glyph. The caret drifted by a few characters in
  the middle of long lines.

Native viewers (Chrome's PDFium viewer, Preview, Acrobat) don't use browser
selection. They keep the selection as character indices, hit-test against
real character boxes, and paint the highlight themselves. Hover now does the
same. Hover renders with PDFium, so the boxes come from the same engine that
draws the glyphs.

---

## 2. Layers

```
src/pdf/pdfium_reader.ts      readSelectionChars: chars + loose boxes, per page
src/model/doc.ts              getPageCharLayout: cached per page
src/viewer/selection/
  char_geometry.ts            pure: lines, hit-testing, words, rects, copy text
  text_mirror.ts              DOM: the text layer, a native-selection target
  selection_manager.ts        DOM: gestures, state, painting, mirror, keys
src/viewer/page.ts            owns the selection layer and the text layer
```

### 2.1 Characters (`PageCharLayout`)

`PdfiumPageReader.readSelectionChars` returns one entry per PDFium char
index, including the spaces and line breaks PDFium generates itself:

- `chars[i]`: the code point as a string.
  - PDFium reports a hyphen that breaks a word at a line end as `0x02`.
    `FPDFText_GetText` writes it as U+FFFE. Here it becomes U+00AD (soft
    hyphen).
  - A char with no Unicode mapping reads as U+FFFD, so every index still has
    a character.
- `boxes[4i..4i+3]`: the char's `FPDFText_GetLooseCharBox`, as
  left, top, right, bottom.
  - Units are points of the displayed page (crop box and `/Rotate` applied),
    top-left origin.
  - The page-space → displayed-page map is the same fitted
    `FPDF_PageToDevice` affine that the text-gamma boxes use (§6 of
    docs/text_rendering.md).
  - Loose boxes run from the font's ascent to its descent. Chars on one line
    share a band, and the bands of adjacent lines nearly touch. That's what
    makes the space between lines selectable.
  - A generated char has no text object, and its box is NaN.
- Invisible text (render mode 3) is kept. An OCR layer is the only text a
  scanned page has.

`PDFDocumentModel.getPageCharLayout(pageIndex)` caches the layout per page.
A page costs a few milliseconds. It is read the first time the page renders
or is hit-tested.

### 2.2 Geometry (`char_geometry.ts`)

This module is pure: no DOM, no PDFium. Everything is in displayed-page
points and char indices. A **caret** is a boundary between chars, from 0 to
n, and a **range** is `[start, end)` in carets. `pageGeometry(layout)` builds
the lines once per layout and caches them in a WeakMap.

- **Lines** cover the page's chars in PDFium order, with no gaps or overlaps
  (`[0, n)`). A boxed char joins the open line if both of these hold:
  - it shares at least 30% of the smaller band with the line
    (`MIN_BAND_OVERLAP`), which is enough for a superscript;
  - it lies within 3× its own height of the line horizontally
    (`MAX_JOIN_GAP`), which keeps a column gutter or a table's next cell out.

  Otherwise it starts a new line. Chars with no box join the open line, and a
  generated `\n` closes it.
- **Hit areas.** A line's box leaves a small gap to the next line's. Each
  line therefore gets a hit area that grows to meet its neighbours in
  reading order, where they are stacked in one column (overlapping
  horizontally, at most 1.5 line heights apart, `MAX_STACK_GAP`). The gap is
  split at its middle, and each line also takes the other's horizontal
  extent. Inside a column the hit areas tile, and the space past a
  paragraph's short last line belongs to that line.
- **The caret for a point** (`caretAt`):
  1. The point goes to the line whose hit area is nearest, with vertical
     distance counting double. Inside a column that is the column's own line,
     at distance 0. In a gutter it is the nearer column. Between paragraphs
     and in margins it is the nearest line.
  2. On that line, the char whose box holds x (or the nearest char) decides:
     left of the char's middle is the caret before it, right of the middle
     is the caret after it.

  So every pointer position resolves to a nearby char boundary. Nothing
  depends on DOM structure.

  An earlier rule first took any line whose band held the point's y, however
  far away it was horizontally. In the gaps between lines and paragraphs,
  that sent the focus to the other column, or to a rotated banner's chars in
  the margin. Those come at the end of the page's text, so the highlight
  flickered over the whole page during a drag. Sweeping a pointer down three
  columns of the first six pages of 249 corpus PDFs found 15,783 such
  jump-and-return events under that rule. The current rule finds 41, all of
  them points nearly equidistant from two blocks.
- **Word and line ranges**:
  - `wordRange` runs `Intl.Segmenter` (word granularity) over the line's
    text, so CJK text splits into words too.
  - `lineRange` is the line without its trailing break.
- **Highlight rects** (`rangeRects`): one rect per line the range touches,
  from the first selected box to the last, over the whole line band. This
  makes a uniform bar that superscripts don't make uneven.
- **Copy text** (`clipboardText`):
  - removes a soft hyphen and the break after it, which rejoins the word;
  - keeps a real hyphen at a line end, without a space ("state-of-the-art");
  - turns any other line break into one space;
  - normalizes to NFC.

### 2.3 Selection state (`selection_manager.ts`)

There is one `TextSelectionManager` per pane. The selection is an **anchor**
and a **focus**, each a `{ page, caret }` pair. They are ordered by page,
then caret, and the selection is empty when they are equal.

**Pointer**

- The manager listens for `pointerdown` on the pane's scroller. It ignores
  the event when any of these hold:
  - a drag tool or hand mode owns the pointer (`pointer_gesture.ts`
    precedence);
  - the pane is rotated;
  - the target is a link, control or input;
  - the pointer is not on a page.
- Otherwise it claims the gesture: `preventDefault()` plus
  `beginCustomSelectionGesture()`, so the engine starts no selection of its
  own. It also blurs a focused input, as a click on plain text would.
- The pointerdown hit-tests its own page.
  - One click puts down a caret.
  - Two clicks select a word, three select a line (counted by the manager:
    500 ms, 5 px).
  - Shift-click keeps the anchor and moves the focus.
- `pointermove` on the document, throttled with `requestAnimationFrame`,
  hit-tests the **nearest page** among those in view plus the anchor's page.
  A pointer between pages or outside the pane still resolves to a caret.
  After a double- or triple-click, the drag grows by whole words or lines and
  keeps the unit it started on.
- While a drag runs, the scroller carries `.text-selecting`. That shows the
  I-beam and holds citation popups back.
- Between drags, a hover over text puts `.over-text` on the page's
  `.page-rotate-inner`, which shows the I-beam only over text.
- A right-click (or Ctrl+click on macOS) on a page starts no gesture. It
  puts `.context-hit` on the scroller instead; see §2.5 for why.

**Keyboard and clipboard.** These go to the pane that took the last
pointerdown.

- Cmd/Ctrl+A selects every page.
- Escape clears the selection.
- `copy` writes `getSelectedText()`: each page's slice, joined and passed
  through `clipboardText`.
- None of this applies while focus is in an editable element.

**Multiple panes.** A pointerdown in one pane clears the selection in the
others.

### 2.4 Painting

Each page has a `.selectionLayer` between the canvas and the text layer.
Rects go in as percentages of the page, so a zoom needs no repaint.

The manager paints every page that already has paint, plus every page in or
near view. A page that renders later is painted when it reports in through
`onTextLayerChanged`. A selection covering the whole document reads char
layouts only for pages that are shown, copied, or recorded for an
annotation.

### 2.5 The mirror (`text_mirror.ts`)

The `.textLayer` is now a mirror of the same chars:

- One transparent span per line, with no pointer events outside a
  right-click. Nothing else hit-tests against it, so its geometry only needs
  to be close.
  - Each span is positioned in page percentages.
  - Its font size is the band height × `--text-scale`.
  - It gets a `scaleX` measured once, when the mirror is built.
- `TextMirror.point(caret)` maps a caret to a text node and offset. A span's
  text is the chars of its line, so the mapping is just an offset into the
  span's text. `caretOf(node, offset)` maps back.

After each gesture (and after select-all or a clear), the manager writes the
selection onto the mirror as one native `Range`. This is what screen readers,
the context menu's Copy, Look Up and browser translation read.
`.textLayer ::selection` is transparent, because the selection layer already
shows what is selected.

**Context menu.** The browser only offers its selection items (Copy, Search
for "…", Look Up, Translate) when its own hit-test under the pointer lands on
text inside the native selection. The spans take no pointer events, so it
would always land on the canvas and show the page menu. So a right-click puts
`.context-hit` on the scroller, which turns the spans' pointer events on, and
a task after `contextmenu` takes it off again. The menu's Copy fires `copy`
and gets the manager's clipboard text. Search, Look Up and Translate read the
spans' text as it is, so a word hyphenated across lines keeps its hyphen
there.

**Who owns the native selection.**

- The manager remembers the boundary points it last wrote or took over.
- A `selectionchange` that leaves both ends of the native selection in a
  mirror is **taken over**: mapped back through `caretOf`, it becomes the
  manager's anchor and focus and is painted. That covers:
  - the word Chrome selects under a right-click on macOS;
  - a find-in-page match, which Chrome selects when its bar closes;
  - Shift+arrows from a mirrored selection, which move the native selection
    through the spans.
- A `selectionchange` that leaves it anywhere else means someone else took
  it, and the manager drops its own selection. That someone could be:
  - a tool calling `removeAllRanges()`;
  - a selection in an input.
- When a page builds or drops its text layer (render, release), the page
  calls `onTextLayerChanged`. The manager rewrites the native selection
  before the browser's `selectionchange` can arrive, so scrolling never drops
  a selection.
- An endpoint on a page whose mirror isn't built moves inward to the nearest
  page that has one.

### 2.6 What the rest of the app sees

`AnnotationHost` exposes `getSelection()`, `hasSelection()`,
`clearSelection()` and `getSelectionClientRect()`.

- `getSelection()` returns one `TextSelectionRecord` per page:
  - `rects` are in text-layer CSS px. Rects lying wholly in the page margins
    are dropped (arXiv banner, running heads, page numbers), as before.
  - `text` is that page's slice, prepared as for the clipboard.
- `getSelectionClientRect()` is the first painted rect in the viewport. The
  annotation toolbar anchors to it.

---

## 3. Known limits (v0)

- **No auto-scroll** while a drag reaches the pane's edge. Chrome's PDF
  viewer and EmbedPDF don't have it either.
- **No keyboard selection of its own** (Shift+arrows). From a mirrored
  selection, the browser moves the native selection through the spans and
  the manager follows it, but by DOM order and span layout, not char
  geometry. Starting one needs a selection first, as there's no caret.
- **Rotated text** (vertical axis labels, the arXiv side banner) becomes one
  line per char. It selects and highlights char by char, and double-click
  picks a single char.
- **Right-to-left text** works through nearest-char hit-testing, but the
  caret side within a char assumes left to right.
- **Touch** has no selection handles. A touch drag scrolls and cancels the
  gesture.
- **Selection is off while the pane is rotated**, as before.
- **Context-menu text** for Search, Look Up and Translate comes from the
  spans, so it keeps line-break hyphens and covers only pages with a built
  mirror. Copy is unaffected.

---

## 4. Testing

- `test/engine/selection_chars.test.ts`: on every fixture, the chars are
  index-aligned with `FPDFText_GetText` (U+FFFE aside), and the boxes are
  well-formed and on the page.
- `test/char_geometry.test.ts`: line building (break chars, superscripts,
  columns, leading box-less chars), hit-testing (char halves, past a short
  line, between bands, gutters), words (including CJK), rects and copy text,
  on hand-built pages. That includes the flicker cases: a column gap whose
  height another column's line shares, a rotated banner beside the body, and
  the space between paragraphs.

Drag feel isn't covered by any test; check it by hand in the built
extension.
