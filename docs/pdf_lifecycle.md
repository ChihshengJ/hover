# The Lifecycle of a PDF in Hover

How a PDF gets in, what it becomes while it is open, how edits are applied, and
what happens when it goes away.

Everything below is derived from the code as of `0.10.4`. File references are
`path:line`-ish and point at the function that owns the behaviour.

---

## 0. Vocabulary

| Term                 | Meaning                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| **Park**             | Write PDF bytes into the pending store so a _future_ viewer tab can pick them up.                            |
| **Drain**            | Read-and-delete the pending record. Destructive by design (`consumePendingPdf`).                             |
| **Pending store**    | IndexedDB `hover-pending-pdf` / store `data` / key `"pending"`. One record, overwritten each time.           |
| **Viewer**           | `index.html` + `src/main.ts`, running on the extension origin.                                               |
| **Document**         | The one open PDF: `PdfiumDocument` (`src/pdf/document.ts`), over Hover's own PDFium bindings.                |
| **Bindings**         | `PdfiumBindings` (`src/pdf/pdfium_module.ts`): every PDFium function Hover calls, on one shared wasm module. |

The single contract every entry point converges on is the `PendingRecord`:

```ts
interface PendingRecord {
  data: ArrayBuffer; // the raw PDF bytes
  name: string; // display name, e.g. "2501.19393.pdf"
  url: string | null; // provenance; null for local-file ingests
}
```

`src/platform/ingest.ts` is deliberately the _only_ module that knows this
contract — both the writing half (`parkPdfBytes`, `ingestFile`) and the reading
half (`resolvePdfSource`). The background script re-implements the same three
IndexedDB calls by hand, because it is emitted as a standalone classic script
and cannot `import` shared modules (see the header comment in `background.ts`).

---

## 1. Storage substrates

Nothing about a document is durable except annotations you explicitly **Save**,
and the trail graph. Here is every place bytes or state live:

| Store             | Backend                                        | Key(s)                                                      | Lifetime                             | Holds                                       |
| ----------------- | ---------------------------------------------- | ----------------------------------------------------------- | ------------------------------------ | ------------------------------------------- |
| Pending PDF       | IndexedDB `hover-pending-pdf`                  | `"pending"`                                                 | Until the next viewer load drains it | `PendingRecord` (ArrayBuffer)               |
| Document          | PDFium WASM heap                               | —                                                           | Tab lifetime                         | Parsed document + annotation edits          |
| Low-level handle  | PDFium WASM heap (`filePtr`, `docPtr`)         | —                                                           | Tab lifetime                         | A second copy of the same bytes             |
| Rendered pixels   | `<canvas>` 2D contexts                         | per `PageView`                                              | Until re-render/scroll               | `ImageData` from `renderPage`               |
| Extension prefs   | `chrome.storage.local`                         | `hoverEnabled`, onboarding key, `hover-pending-connections` | Permanent                            | Toggles, trail hand-offs                    |
| Config            | `chrome.storage.local` + `localStorage` mirror | per-setting                                                 | Permanent                            | Theme, wallpaper, night-mode                |
| Onboarding detour | `sessionStorage`                               | `INTENDED_URL_KEY`                                          | Tab session                          | The URL you actually wanted on first launch |
| Trails            | IndexedDB `hover-trails`                       | per trail                                                   | Permanent (capped at 8)              | Reading-graph nodes                         |
| Saved output      | User's filesystem                              | —                                                           | Permanent                            | `document.save()` bytes via `<a download>`  |

> **The PDF file itself is never persisted by Hover.** The pending record is
> consumed on first read, and the in-memory document dies with the tab.

---

## 2. The four entry points

All four converge on the same two-part hand-off: _park bytes (or a URL) →
navigate to `index.html` → viewer drains_. They differ only in **who acquires
the bytes** and **whether bytes exist at navigation time**.

```mermaid
flowchart TD
    subgraph A["① Auto-detection / interception"]
        A1["Chrome/Safari: content.ts at document_start<br/>document.contentType === application/pdf"]
        A2["Firefox: webRequest.onHeadersReceived<br/>(blocking, main_frame, content-type: application/pdf)"]
    end

    subgraph B["② Local file (file:// or Downloads)"]
        B1["file: URL navigation<br/>→ content.ts detects, or popup 'Open Current Tab'"]
    end

    subgraph C["③ Popup"]
        C1["popup.ts: 'Open Local PDF'<br/>&lt;input type=file&gt;"]
        C2["popup.ts: 'Open Current Tab'<br/>FETCH_TAB_AS_PDF"]
    end

    subgraph D["④ In-viewer File menu"]
        D1["file_menu.ts Import<br/>&lt;input type=file&gt;"]
        D2["empty_state.ts 'Choose PDF…'"]
    end

    A1 -->|"PDF_PAGE_DETECTED"| BG
    A2 -->|"302 → index.html?url=…"| VIEWER
    B1 -->|"PDF_PAGE_DETECTED / FETCH_TAB_AS_PDF"| BG
    C1 -->|"ingestFile → parkInPage"| IDB
    C2 -->|"FETCH_TAB_AS_PDF"| BG
    D1 -->|"ingestFile → parkInPage"| IDB
    D2 -->|"ingestFile → parkInPage"| IDB

    BG["background.ts<br/>parks the web-page-origin captures"]
    BG -->|"storePendingPdf"| IDB[("IndexedDB<br/>hover-pending-pdf<br/>key: pending")]
    BG -->|"tabs.update → index.html?url=…"| VIEWER
    C1 -->|"tabs.create → index.html"| VIEWER
    D1 -->|"location.href = pathname (reload)"| VIEWER
    D2 -->|"location.href = pathname (reload)"| VIEWER

    VIEWER["index.html + src/main.ts"]
    IDB -.->|"consumePendingPdf"| VIEWER
```

### ① Background auto-detection — two strategies

**Chrome / Safari (`content.ts`)**

The content script runs at `document_start` on `<all_urls>`. It bails unless
`document.contentType === "application/pdf"`, then immediately injects a
`visibility: hidden` style + a full-screen dark overlay so the native viewer
never flashes. It messages `PDF_PAGE_DETECTED` and acts on the reply:

| Reply `action`       | Meaning                                    | Content script does                                                               |
| -------------------- | ------------------------------------------ | --------------------------------------------------------------------------------- |
| `none`               | Toggle off, or a bypass URL                | `restoreNativeViewer()` — strips overlay, unhides body                            |
| `done`               | Background fetched + parked + navigated    | Show "Opening viewer… 100%" and wait for navigation                               |
| `file_access_denied` | `file:` URL without file-scheme permission | Render the "Local File Access Required" prompt                                    |
| `content_fetch`      | Background's fetch failed or wasn't a PDF  | Fetch it **itself** with `credentials: include`, base64 it, send `PDF_DATA_READY` |

The `content_fetch` fallback exists for cookie/session-gated PDFs the service
worker's credential-less `fetch` can't reach. The cost is base64: bytes cross
the message boundary as a string (`arrayBufferToBase64` → `base64ToArrayBuffer`).

**Firefox (`background.ts`, the `chrome.webRequest?.onHeadersReceived` block)**

Firefox never injects content scripts into its built-in pdf.js viewer, so the
content-script takeover cannot fire at all. Instead a _blocking_ `webRequest`
listener inspects main-frame response headers and returns
`{ redirectUrl: index.html?url=… }`. Three constraints are load-bearing:

- The listener **must be synchronous**. On Firefox's non-persistent background,
  a Promise-returning blocking listener races event-page wake-up against the
  pdf.js stream hand-off and the redirect is silently dropped. Hence
  `hoverEnabledCache` is kept in memory and refreshed via `storage.onChanged`.
- `Content-Disposition: attachment` responses are skipped, for parity with
  Chrome where attachments never render and so are never intercepted.
- The whole block is gated on `chrome.webRequest?.onHeadersReceived` existing;
  Chrome/Safari builds don't request the permission, so it is inert there.

A redirect gives a URL but **no body** — so the viewer lands with nothing
parked, and `resolvePdfSource` asks the background to `FETCH_URL_TO_PENDING`.
That deliberately routes Firefox back through the same pending store, so there
is exactly one viewer code path across all three browsers.

### ② Local files

Local PDFs are special because **nothing except the viewer page can read them**:

- `fetch()` rejects the `file:` scheme in both the service worker and content scripts.
- The service worker has no `XMLHttpRequest`.
- An extension _page_ does have XHR, and may use it once the user has granted
  "Allow access to file URLs".

So the background never parks a local PDF. `openLocalPdfInViewer()` checks
`chrome.extension.isAllowedFileSchemeAccess()` (Chrome-only; Safari doesn't
implement it, so `hasFileSchemeAccess()` optimistically returns `true` and lets
the read itself fail), then just navigates to `index.html?url=file://…`. The
viewer's `readFileUrl()` does the actual read via XHR with
`responseType: "arraybuffer"` — note it treats `status === 0` as success, which
is what a successful `file:` read reports.

`resolvePdfSource` explicitly skips the background hand-off for `file:` URLs to
avoid a pointless round trip.

### ③ Popup (`popup.ts`)

Two buttons, and one browser quirk:

- **Open Local PDF** — Chrome/Safari pick inline (`fileInput.click()` →
  `ingestFile` → `tabs.create(index.html)`). **Firefox destroys the toolbar
  popup the instant a native file dialog steals focus**, so its `change` event
  never fires; the Firefox build instead opens a bare viewer tab and lets
  `EmptyState` host the picker in a tab that survives the dialog. Branch is
  `__TARGET__ === "firefox"` at build time.
- **Open Current Tab** — `FETCH_TAB_AS_PDF` asks the content script to
  `findAndFetchPdf()`: try the page URL itself, then `#pdf-iframe`, then any
  `iframe[src]` whose path contains "pdf", then `embed[type=application/pdf]`.
  First candidate whose first five bytes are `%PDF-` wins.

### ④ In-viewer File menu / empty state

`FileMenu.load(file)` and `EmptyState`'s input both call `ingestFile(file)`
(type-checked against `application/pdf`) and then **reload the viewer** with
`window.location.href = window.location.pathname` — dropping `?url=` so the
reloaded viewer drains the freshly parked record instead of re-fetching the old
URL.

---

## 3. Resolution: what am I opening?

`resolvePdfSource()` (`src/platform/ingest.ts`) is the viewer's only question,
and it has a strict precedence order.

```mermaid
flowchart TD
    START([main.ts → loadPdf]) --> FIRST{First launch<br/>AND ?url= present?}
    FIRST -->|"yes"| ONB["runOnboarding()<br/>sessionStorage ← intended URL<br/>load tutorial paper instead"]
    FIRST -->|"no"| EXT{isExtensionContext?}

    EXT -->|"yes"| P1["1 · consumePendingPdf()"]
    P1 --> HIT1{record?}
    HIT1 -->|"yes"| RET([PendingRecord])
    HIT1 -->|"no"| P2{"?url= present<br/>and not file:?"}
    P2 -->|"yes"| BG2["2 · FETCH_URL_TO_PENDING<br/>→ consumePendingPdf()"]
    BG2 --> HIT2{record?}
    HIT2 -->|"yes"| RET
    HIT2 -->|"no"| P3
    P2 -->|"no"| P3{"?url= present?"}
    P3 -->|"yes"| FETCH["3 · viewer-side fetchPdfFromUrl()<br/>http(s) → fetch, file: → XHR"]
    FETCH --> RET
    P3 -->|"no"| NULL([null → EmptyState])

    EXT -->|"no (dev server)"| D1{"?file= / ?url= ?"}
    D1 -->|"yes"| DFETCH["fetchPdfFromUrl()"] --> RET
    D1 -->|"no"| D2["consumePendingPdf()"]
    D2 --> D3{record?}
    D3 -->|"yes"| RET
    D3 -->|"no"| DEF["DEV_DEFAULT_PDF_URL<br/>arxiv.org/pdf/2501.19393"] --> RET

    ONB --> RET
```

Step 3 is a resilience fallback: if the background hand-off produced nothing
because of a messaging hiccup or an event-page restart, the viewer still
renders by fetching directly.

Returning `null` is **normal** in the extension (a viewer tab opened with
nothing queued) and shows `EmptyState`. In dev it means every source came up
empty, which is an error.

---

## 4. From bytes to an open document

`PDFDocumentModel.load(arrayBuffer)` (`src/model/doc.ts`) opens the bytes in
PDFium **once**, as a `PdfiumDocument`, and every later read and write goes
through it:

```mermaid
flowchart LR
    AB["ArrayBuffer<br/>(PendingRecord.data)"] --> U8["this.pdfData = new Uint8Array(ab)"]
    U8 --> OPEN["PdfiumDocument.open()<br/>allocBytes → FPDF_LoadMemDocument<br/>page sizes via FPDF_GetPageSizeByIndexF"]
    OPEN --> DOC["this.document<br/>{ docPtr, filePtr, pages, extractor }"]
    U8 -.->|"this.pdfData = null"| GC["JS-side buffer released —<br/>one copy remains in the WASM heap"]

    DOC --> DIMS["pageDimensions[]"]
    DOC --> BM["bookmarks() → allNamedDests"]
    DOC --> ANN["AnnotationStore.loadFromDocument()<br/>readPageAnnotations(): links + markup"]
    ANN --> URLS["analysis.urlsByPage = indexUrls(links)"]
```

A file PDFium refuses fails here with a `PdfOpenError` carrying
`FPDF_GetLastError()`'s code (`password`, `format`, …), and the heap copy is
freed. `filePtr` is otherwise owned by the document — PDFium keeps reading the
buffer for the document's life — and is freed in `PdfiumDocument.close()`.

The WASM module itself (`pdfium.wasm`) is fetched once per page and memoised by
`initPdfium()` (`src/pdf/pdfium_module.ts`) — from
`chrome.runtime.getURL("pdfium.wasm")` in a packaged extension, or from the
page's own origin in dev; never from anywhere else. The binary and its
Emscripten glue are bblanchon/pdfium-binaries' build of Google's PDFium,
vendored in `vendor/pdfium/` (`scripts/vendor_pdfium.ts`); the build copies
the wasm to the extension root. Hover calls its raw `FPDF_*` exports through
`PdfiumBindings`.

### Load progress budget

`load()` reports a fixed percentage budget through `onProgress`, mapped to user-
facing strings by `STATUS_MESSAGES` in `main.ts`:

`5 initializing engine` → `5–20 WASM init` → `20 parsing` → `40 page
dimensions` → `45 bookmarks` → `80 annotations` → `95 complete`.

### Indexing, after first paint

`buildIndex()` runs _after_ `constructViewer()` and two `requestAnimationFrame`
ticks, so the first page is on screen before the expensive work starts. It
builds `DocumentTextIndex` over a `createPdfPageSource(...)`, then
`analyzeDocument(...)` produces the whole `DocumentAnalysis` (outline,
references, citations, cross-refs, metadata) **wholesale** — nothing writes into
`this.analysis` piecemeal. It is guarded by `indexingState` so it runs once, and
it swallows its own errors (still firing `DocEvent.INDEX_READY`) so a failed
index degrades rather than breaks the viewer. UI subtrees subscribe to
`index-ready` themselves rather than being poked by `main.ts`.

Only after that does `main.ts` resolve the title and initialise the trail system
— which is wrapped in its own try/catch, since trails layer on top of an
already-rendered document.

---

## 5. Read: rendering a page

`PageView.render()` (`src/viewer/page.ts`) is the per-page read path:

1. `renderPage(document, index, scale)` (`src/pdf/renderer.ts`): a white BGRA
   bitmap, `FPDF_RenderPageBitmapWithMatrix` with `FPDF_REVERSE_BYTE_ORDER`
   so it comes out RGBA, no `FPDF_ANNOT`. The document keeps its 10 most
   recently loaded pages, so a re-render on zoom doesn't re-parse the page.
2. On macOS, darken the text in the raster (`applyTextGamma`, see
   `docs/text_rendering.md` §6).
3. In night mode, convert the raster to night colors (`applyNightTone`, see
   [Night mode](#night-mode) below).
4. Wrap the result in `new ImageData(...)` and `ctx.putImageData()` onto the
   page's canvas at its origin, then reduce it to the luminance grid the
   liquid-glass ball samples (`buildLuminanceMap`).
5. Rebuild the overlay layers: URL links, citation overlays, cross-ref overlays,
   and the text layer (from `textIndex.getPageLines()`, cached as `_cachedSpans`
   and merely rescaled on zoom).

### Render scale

`computePageLayout` (`src/viewer/page_layout.ts`) sizes the canvas backing
store per axis, as
`ceil(round(cssSize) * dpr)`, so the width and height scales
(`canvas.width / page.width`, `canvas.height / page.height`) differ by a
fraction of a pixel. PDFium renders at one uniform scale and sizes its raster
as `round(page.width * scale) × round(page.height * scale)`.

- `render()` uses the **larger** of the two scales, so the raster covers the
  canvas on both axes. The overhang on the other axis is at most a pixel or
  two, and is clipped off the right or bottom edge.
- The raster goes at the canvas origin, like the text and annotation layers,
  so the overhang never shifts the page against them.
- Every canvas pixel is overwritten, so the canvas is not cleared first.
- The backing store is resized only with the raster in hand, just before
  `putImageData`. Resizing clears it, and on the `alpha: false` context a
  cleared canvas is opaque black; a render that failed or was superseded
  after an early resize left the page black. Where a canvas holds no pixels
  at all, its CSS background (white, or white paper's night color) shows.

The smaller scale left a strip of the canvas uncovered. On the `alpha: false`
context that strip is opaque black, and night mode's `invert(1)` filter (CSS
at the time) turned it into a white seam along the left or bottom edge at some zoom levels.

### Detail rendering

PDFium renders on the main thread, and a full-page raster grows with the
square of the zoom: a Letter page at devicePixelRatio 2 is 5.6 M px at scale
1.7 and 95 M px (380 MB of RGBA) at scale 7. So past `MAX_CANVAS_PIXELS`
(2²⁴, `src/viewer/detail_region.ts`) a page renders in two parts:

- **Base.** The layout pass publishes two sizes: `fullWidth/fullHeight`, the
  store the page would have, and `canvasWidth/canvasHeight`, that capped to
  the limit with its aspect kept. The canvas's CSS box is the full size, so a
  capped store is stretched to fill it, a little soft.
- **Detail.** `PageView.renderDetail(region)` renders just `region` — whole
  device px of the full-resolution raster — with `renderRect`, into a
  second canvas (`canvas.page-detail`) placed over the base at the region's
  spot. It lives inside `.page-rotate-inner`, so the region is cut in
  unrotated page space (`unrotate`) and the rotation transform places it.
  Text gamma runs on it with the page's placement in the crop. The luminance
  grid stays the base's.

`RenderScheduler` (`src/viewer/render_scheduler.ts`) decides when each runs:

- When a page on screen needs rendering (a zoom commit, or the observer), a
  capped page renders the detail of the part in view at once, and its base
  joins the front of the render queue. So does an uncapped page with under
  `CROP_FIRST_BELOW` of it in view; its base is full resolution, so the
  region is dropped once the base lands. The render cost of the frame that
  shows the zoom follows the viewport, not the zoom or the pages it cuts
  across.
- When scrolling pauses (`DETAIL_SETTLE_MS`), any on-screen page whose
  region no longer covers the part in view gets a new one, reaching
  `DETAIL_MARGIN` of the viewport past it on each side, so a short scroll
  stays sharp. Until then the newly revealed part shows the base.
- `layoutPages` drops every region, as it was cut for the old layout; so does
  a page leaving the observer's range, or being released.

### Night mode

Night mode is baked into the pixels, not laid over them.
`src/viewer/night_tone.ts` converts each raster before it is painted, base and
detail alike, and the canvas records the tone it holds as `data-tone`. What a
canvas holds is then what the screen shows, so whatever reads the pages (the
glass ball's luminance grid, a copy of the backdrop) needs no conversion of
its own. The pages were once inverted by a CSS filter instead, and every reader
had to redo the filter to agree with the screen.

The conversion is that filter, `invert(1) hue-rotate(75deg) brightness(1.1)
contrast(0.9)`, computed as Chromium computes it (sRGB, clamped after each
step); against Chromium's own output it is off by at most rounding. A gray
takes one table read, and most of a page is gray.

The conversion can't be undone exactly (the clamps lose range), so a toggle
renders the pages again from PDFium. `watchTone` sees the class flip on body
and the pane marks every rendered page for rendering, which the scheduler then
does as for a zoom: the pages on screen at once, the rest as it reaches them.
Until a canvas's new pixels land it keeps the old ones, and viewer.css bridges
the beat with the filter (or its rough inverse) on a canvas whose `data-tone`
is not the current mode's. A base render drops a detail region of the other
tone, so a stale region never sits over a fresh base.

Note there is no `FPDF_ANNOT` — **annotations are never baked into the rendered
raster.** Hover's own are drawn as separate SVG/canvas layers
(`annotation_svg_layer.ts`, `drawing_canvas_layer.ts`), which is what makes them
interactive and re-styleable without a re-render. Nothing renders the saved
document with `FPDF_ANNOT` either: building a page's annotation list makes
PDFium stamp its private `/PDFIUM_HasGeneratedAP` on every annotation there.

---

## 6. Modify: annotations

`AnnotationStore` (`src/model/annotation_data.ts`) maintains a deliberate
two-vocabulary split, translating through `pdf/annotation_reader.ts` and
`pdf/annotation_writer.ts`:

|          | App model                                            | PDF                                                                 |
| -------- | ---------------------------------------------------- | ------------------------------------------------------------------- |
| Geometry | `RatioRect` — fractions of the page, origin top-left | Page points: `/QuadPoints`, `/InkList`, `/Rect` (`page_frame.ts`)   |
| Colour   | Names (`yellow`, `red`, …)                           | `/C` and Hover's appearance stream; nearest name on the way back    |
| Identity | `crypto.randomUUID()`                                | The same id as `/NM`, on each page's part of the annotation         |
| Comments | A `comment` field on the annotation                  | The first page's part's `/Contents`                                 |
| Rotation | `rotation`, applied when drawing                     | None: a turned drawing is saved as turned points, and loads at 0    |

Ratios rather than points is what lets the same annotation render correctly at
any zoom without recomputation.

```mermaid
 sequenceDiagram
    participant UI as AnnotationManager / toolbars
    participant AS as AnnotationStore
    participant IDX as annotationsByPage
    participant W as annotation_writer (WASM)
    participant SUB as Subscribers (panes, layers)

    UI->>AS: addAnnotation({type, color, pageRanges, strokes, comment})
    AS->>AS: id = randomUUID(), createdAt/updatedAt = now
    AS->>AS: annotations.set(id, annotation)
    AS->>IDX: addToPageIndex per pageRange
    AS->>W: createAnnotation per page, /NM = id
    AS->>SUB: notify(ANNOTATION_ADDED)

    UI->>AS: updateAnnotation(id, updates)
    AS->>AS: mutate in place, updatedAt = now
    alt type changed, or moved to different pages
        AS->>IDX: remove from old pages, add to new
        AS->>W: removeAnnotation on old pages, createAnnotation on new
    else
        AS->>W: updateAnnotation in place (found by /NM)
    end
    AS->>SUB: notify(ANNOTATION_UPDATED)

    UI->>AS: deleteAnnotation(id)
    AS->>W: removeAnnotation per page
    AS->>IDX: removeFromPageIndex
    AS->>AS: annotations.delete(id)
    AS->>SUB: notify(ANNOTATION_DELETED)
```

What the writer puts in the file, and what it leaves alone:

- Each part gets `/Rect`, `/QuadPoints` or `/InkList`, `/C` and `/CA` (via
  `FPDFAnnot_SetColor`; 0.5 for highlights), `/F` Print, `/NM`, `/M`, and
  `/Contents` only when there is a comment. Never `/T`, and never an empty
  `/Contents`: PDFKit readers (Preview, Skim) show that as a blank note.
- The appearance stream is Hover's own (`FPDFAnnot_SetAP`), so highlights are
  drawn at 50% with a Normal blend. PDFium can generate one, but only for a
  whole page at a time, stamping its private key on every annotation there.
- Only the annotation being written is touched. Updates happen in place, so
  keys Hover doesn't write survive; PDFium can't drop a quad or a key, so
  fewer segments or a cleared comment recreate the annotation instead. An
  annotation that came without `/NM` is found by its subtype and rect, and
  gets Hover's id the first time it is edited.

Two consequences worth being explicit about:

- **Edits mutate the in-WASM document immediately.** There is no separate
  annotation database — the PDFium document _is_ the store of record while the
  tab is alive.
- **Nothing is persisted until the user saves.** Close the tab and every
  annotation is gone. `exportAnnotations()` returns the in-memory array but is
  not wired to any durable sink.

Annotations already present in the incoming PDF are read back at load by
`loadFromDocument()`: `readPageAnnotations()` gives each page's links (kept in
`nativeAnnotationsByPage` for URL indexing and the analysis pipeline) and its
markup, which is translated into the app model. Parts with the same `/NM` on
different pages become one annotation again. Sticky notes are paired with the
markup they comment on — through `/EPDFCustom` for files saved by Hover 0.10,
otherwise the nearest uncommented markup — and such a note is removed when
its comment is edited, since the comment then lives in `/Contents`.

---

## 7. Save, print, and "view original"

All three are in `file_menu.ts`:

- **Save** — `docModel.saveWithAnnotations()` → `document.save()`
  (`FPDF_SaveAsCopy`, a whole new file rather than an incremental update) →
  `new Blob([...], {type:"application/pdf"})` → object URL → synthetic
  `<a download>` click → `revokeObjectURL` after 1s. Filename is
  `document.title` minus a `" - Hover PDF"` suffix, plus `.pdf`.
- **Print** — same saved bytes, but mounted into a hidden 0×0 iframe,
  `contentWindow.print()`, then torn down. Falls back to `window.print()` on
  error, which prints the _viewer chrome_ rather than the annotated document.
- **View original** — sends `BYPASS_NEXT` (background holds the URL in
  `bypassUrls` for 5s) and opens the URL with a `#hover-bypass` fragment. Both
  halves exist because the two interception strategies check different things:
  Firefox's webRequest listener consults `bypassUrls`, Chrome/Safari's content
  script checks `location.hash`.

---

## 8. Destroy

```mermaid
stateDiagram-v2
    [*] --> Parked: park bytes (entry point)
    Parked --> Drained: consumePendingPdf()<br/>(read + delete, atomic in one tx)
    Drained --> Loaded: PDFDocumentModel.load()
    Loaded --> Indexed: buildIndex()
    Indexed --> Dirty: annotation CRUD<br/>(mutates WASM doc)
    Dirty --> Indexed: (no distinction tracked)
    Indexed --> Exported: document.save() → Blob → download
    Exported --> Indexed: document stays open

    Indexed --> Gone: tab close / navigation / reload
    Dirty --> Gone: tab close — edits lost
    Gone --> [*]

    note right of Gone
        On tab close the browser reclaims
        the page. close() is called only
        when a load fails and the tab stays
        open — see the error path.
    end note
```

Three distinct "destroy" events, only one of which is code Hover runs:

1. **The pending record dies on read.** `consumePendingPdf()` does the `get` and
   the `delete` inside one `readwrite` transaction. This is intentional: bytes
   belong to exactly one viewer load, and leaving them behind would make a plain
   reload reopen a document the user already closed.
2. **Stale trail connections are purged** on `onInstalled`/`onStartup`, older
   than 10 minutes.
3. **The document is explicitly closed only on the failure path.**
   `PDFDocumentModel.close()` — close the cached pages, `FPDF_CloseDocument`,
   free `filePtr`, clear the analysis and text index — is called from
   `loadPdf`'s `catch` (and from `runOnboarding`'s, for the tutorial model) via
   the `closeQuietly()` helper in `main.ts`. That path matters because the error
   screen **leaves the tab open**: without it, a failure anywhere after
   `load()` — `constructViewer`, `buildIndex`, `getDocumentTitle` — would strand
   the PDFium document in the WASM heap for as long as the user left the failed
   tab around.

   On the success path nothing calls it, and nothing needs to: the tab going
   away reclaims the whole heap. It does mean there is still no in-place "close
   this document and open another" path — every document switch is a full page
   reload.

---

## 9. Per-browser summary

|                             | Chrome                                                    | Firefox                                 | Safari                             |
| --------------------------- | --------------------------------------------------------- | --------------------------------------- | ---------------------------------- |
| Background                  | MV3 service worker                                        | Event page (`background.scripts`)       | MV3 service worker                 |
| Auto-detect                 | Content script at `document_start`                        | Blocking `webRequest.onHeadersReceived` | Content script at `document_start` |
| Who fetches bytes           | Background (`fetchPdfBuffer`), content script on fallback | Background, on the viewer's request     | Same as Chrome                     |
| Bytes at navigation time    | Yes (parked)                                              | No (URL only)                           | Yes (parked)                       |
| Popup file picker           | Inline                                                    | Redirected to `EmptyState` in a tab     | Inline                             |
| `isAllowedFileSchemeAccess` | Available                                                 | n/a                                     | Not implemented → assume allowed   |
| Manifest                    | `manifest.json` (base)                                    | `+ manifests/firefox.json`              | `+ manifests/safari.json` (empty)  |

---

## 10. Loose threads

Two things are deliberately left as they are.

- **Base64 round-trips survive on the content-script boundary.** `PDF_DATA_READY`
  and the `FETCH_TAB_AS_PDF` reply still move whole documents through
  `chrome.runtime.sendMessage` as base64 — ~33% inflation plus an encode and a
  decode. That is inherent, not an oversight: both start on a _web page_ origin,
  and Chrome's messaging JSON-serializes, so an `ArrayBuffer` does not survive
  the hop. The page-origin paths no longer pay this (see below).
- **Image extraction stays parked.** `src/pdf/image_extractor.ts` has no live
  importer, and the call sites in `doc.ts` and `page.ts` are commented out in
  place. The module now carries a header explaining what it backed, where its
  call sites are, and the catch that got it parked — `#scanImages()` walks every
  page eagerly at index time, so a revival should make it lazy rather than
  restore the eager scan. Note this is _only_ the extraction of the PDF's own
  embedded image objects: `image_modal.ts` is live, driven by `region_select.ts`.
