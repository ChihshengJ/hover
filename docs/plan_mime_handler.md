# Plan: Chrome PDF takeover through `mime_types_handler` (spike)

Branch: `cjin/feat/mime-handler-takeover`, from `main` at 1700911. This is a
spike: the aim is to answer two questions, not to ship. The code may be thrown
away. The findings are what we keep.

## The two questions

**Q1. Takeover.** Can Chrome's `mime_types_handler` (Chrome 151+) and
`chrome.mimeHandler` replace the content-script takeover on Chrome?

Today, `content.ts` sees `document.contentType === "application/pdf"` at
`document_start` and downloads the PDF again with `fetch`. It sends the bytes
to the background as base64 (`PDF_DATA_READY`), and the background parks them
and navigates the tab to `chrome-extension://…/index.html?url=…`.

With a handler, Chrome would load `index.html` with the response it already
received (`getStreamInfo().streamUrl`, fetchable once), and the original URL
stays in the address bar.

**Q2. Assistants.** Does the tab then have a top-level document at the
PDF's https URL that hover can write into and that Gemini in Chrome and the
ChatGPT extension read? If so, a visually hidden semantic copy of the paper
written there would reach them. Nothing in hover's UI would change.

Out of scope: Firefox and Safari (keep their current takeover), the real
semantic layer, WebMCP, `contextMenus`, and any visible AI feature. Also
embedded PDFs: hover has no embedded viewer and won't get one, as it doesn't
fit the design, so `can_embed` stays false. "Open current tab" on pages that
embed a PDF may be worth doing later, but not here.

## What we know (Chrome docs)

- Manifest: `"mime_types_handler": { "application/pdf": { "handler_url": "index.html", "can_embed": false } }`.
  `application/pdf` is the only type public handlers may claim.
- `chrome.mimeHandler.getStreamInfo()` returns `{ streamUrl, originalUrl, responseHeaders, tabId, embedded, mimeType }`.
  It works only from the handler page. `streamUrl` can be fetched once, from
  the extension origin.
- `abortAndFallbackToNativeHandler()` hands the document back to Chrome's
  viewer, from its buffer if the whole response has already arrived.
- `get/setMimeHandlerOptions("application/pdf", { enabled, canEmbed })` sets
  the options at runtime (`canEmbed` needs Chrome 157+).
- Before Chrome 151, the key is ignored and `chrome.mimeHandler` is
  undefined.
- When several extensions register as the handler, the one installed most
  recently wins.
- The docs say `file://` works without "Allow access to file URLs".
- Not documented: whether the handler page is a frame inside a wrapper
  document at the original URL (Q2 depends on this), Content-Disposition
  attachments, Edge and Brave.

## Steps

### 0. Setup
- Check that Chrome is version 151 or later.
- Turn off alphaXiv while testing, since it registers the same handler. Test
  the conflict separately in step 6.
- The base `manifest.json` is the Chrome manifest, and `scripts/package.mjs`
  deep-merges `manifests/firefox.json` and `manifests/safari.json` over it. Add
  `"mime_types_handler": null` to both overlays so the key stays Chrome-only.
  Check that the merge drops null keys, as it does for
  `background.service_worker`.

### 1. Register the handler
- Add the manifest key with `handler_url: "index.html"` and `can_embed: false`
  for now.

### 2. Viewer: read the stream
In `src/platform/ingest.ts`:
- Add a first source to `resolvePdfSource()`: if `chrome.mimeHandler` exists
  and `getStreamInfo()` resolves, fetch `streamUrl` once and check for
  `%PDF-`. Return `{ data, name: nameFromUrl(originalUrl), url: originalUrl }`.
- If that fails, call `abortAndFallbackToNativeHandler()`.

`getIntendedUrl()` must return `originalUrl` in handler mode. Its callers read
`?url=` directly today, and need to go through one helper:
- `src/ui/trail/trail_linker.ts:119`, `:234`
- `src/ui/controls/file_menu.ts:553`
- `src/ui/controls/share/share_modal.ts:70`

### 3. Content script: stop the old takeover
- When the handler is registered, `content.ts` must not also intercept and
  navigate the tab away. First record what it sees on a handled PDF: whether it
  runs at all, `document.contentType`, and the DOM. Then gate the takeover on a
  signal from the background, for example
  `getMimeHandlerOptions("application/pdf").enabled`.

### 4. Probe the structure (Q2)
Log from both sides on a handled PDF:
- In the viewer: `window.top === window`, `location.href`, `document.referrer`.
- In `content.ts` (top frame): `location.href`, `document.contentType`, the
  body's child elements (`<embed>`? `<iframe>`?), and whether the hover frame
  is reachable.
- In DevTools: the frame tree of the tab.

The outcome decides Q2. If there's no top-level document that hover's content
script can write into, Q2 fails and we stop there.

### 5. Dummy article (only if step 4 passes)
- `content.ts` writes a visually hidden `<article>` into the top document,
  using the usual visually hidden CSS, not `display:none` or `aria-hidden`.
- The text is invented, with a unique marker phrase, for example a paper on
  "Lattice Folding in Paper Cranes" by "A. Placeholder" citing "[7] B. Example,
  2019".
- The user asks Gemini in Chrome and the ChatGPT extension about the paper
  and the reference behind [7], and we record whether either quotes the marker.
- A second variant runs only if the first fails, to tell "can't read the
  document" from "drops hidden text": the same article shown visibly.

### 5b. Agent context section (Gemini only)
Replaces the dummy article (see "Decided", 2026-12-20). hover keeps one
visually hidden section in its own frame (`src/ui/agent_context.ts`),
rebuilt as its contents change. It holds a short note to the assistant on
how to use it, then:
- the section headings, with their pages;
- the paper trail: the paper this one was opened from and through which
  reference, the trail before that, and the papers opened from this one;
- the last citation popup the reader opened: its marker, its page, and the
  reference text (the end of it, if long);
- the reader's highlights, underlines and drawings: page, colour, the
  highlighted text and the note.

The page in view was dropped: Gemini already follows the scroll.

It holds no parsed text of the paper and no metadata. Nothing goes into the
top document, so the content script and messaging aren't involved.

The user checks, in one Gemini conversation:
- which section the reader is in, after scrolling to another one between
  asks;
- what the last opened citation refers to, after the popup has closed;
- what the reader highlighted or noted, before and after adding a highlight.

And once more in an `index.html?url=…` tab (the structure main has: hover
is the top-level document at a `chrome-extension://` URL, no handler), to
see whether the region depends on handler mode.

### 6. Takeover checklist (Q1)
For each case, record its behaviour against main:

| Case | Expectation to check |
|---|---|
| Plain https PDF | Opens in hover; the address bar keeps the PDF's URL |
| PDF that needs a login (cookies) | Opens; no re-fetch |
| PDF from a POST or a single-use link | Opens (fails or re-downloads on main) |
| `Content-Disposition: attachment` | Handled, or downloaded? |
| Local `file://` PDF, file access off | Opens without the permission prompt |
| Reload, back/forward | Comes back in hover; scroll position? |
| "Use default viewer" | `abortAndFallbackToNativeHandler()` replaces `bypassUrls` |
| hover switched off in the popup | `setMimeHandlerOptions({ enabled: false })` mirrors `hoverEnabled`; the active handler tab reloads into Chrome's viewer |
| Incognito | Options are per profile |
| Trails: open a cited paper, and jump to a paper from the trail | The jump finds a handler tab by the paper's own URL |
| Onboarding redirect | Navigates the tab (`navigateTab`), not the frame |
| Opening a file from the file menu or the empty state | Opens `index.html` in the tab (`reopenViewer`), not in the frame |
| Keyboard shortcuts, focus, fullscreen, drag and drop | Still work if the viewer is a frame? |
| Tab title | The paper's title, as on main (set through the content script in the wrapper) |
| Find in page | Matches only what's shown, not the agent context |
| Chrome before 151 | Falls back to the current takeover |
| alphaXiv installed after hover, and before | Who wins; hover's behaviour when it loses |

## Who does what
- I write steps 0–5 and the logging, and check what the code can check (the
  build output, the merged manifests).
- The user runs everything in Chrome (steps 4–6). I don't use the browser for
  this.
- Results go into the "Findings" section below.

## Decision at the end
1. Adopt for the takeover, and build the semantic layer on top (Q1 and Q2
   pass).
2. Adopt for the takeover only (Q1 passes, Q2 fails).
3. Drop it, and keep the content-script takeover (Q1 fails).

## Decided
- If another extension wins the handler, hover stays silent for now
  (2026-12-20).
- Reading `streamUrl` only once is enough. Annotations are written only on
  save, into a fresh copy (`AnnotationStore.writeChanges`). That copy is
  opened from the file bytes PDFium keeps for the document's whole life
  (`PdfiumDocument.fileBytes()` / `openCopy()`). Save, Print and the clean
  copy (`saveWithoutAnnotations`) never fetch the file again.
- "View original" (`file_menu.ts` `#viewOriginal`) opens the URL with
  `#hover-bypass` in a new tab. That is a new request, and the handler would
  take it over again. So in handler mode, the viewer must check `originalUrl`
  for the marker and call `abortAndFallbackToNativeHandler()`. Add this to
  the step 6 "Use default viewer" case.
- This branch becomes the PR (2026-12-20), with two parts: on Chrome, the
  handler takes PDFs over, so each is downloaded once; and in every build,
  the agent context section (step 5b). The probes and the switches that
  turned the spike's code on are gone. The paper's abstract goes into the
  agent context in a separate PR: the analysis finds where the abstract
  starts, not its text.
- Assistants: focus on Gemini in Chrome only (2026-12-20). ChatGPT finds the
  paper on its own from the URL, so a copy for it adds nothing, and nothing
  goes into the top document.
- No copy of the paper's text for assistants (2026-12-20). The region is
  static between reads and can't be queried, and the reader may open any
  PDF: one with personal details, or a whole book that the assistant would
  then read in full. Gemini already reads the pages in view from hover's
  frame.
- No metadata either (2026-12-20): it says little about the content and
  would pull the assistant off it.
- What hover gives Gemini is the reader's state, which Gemini can't see on
  its own: sections, the last opened citation, and annotations (step 5b).
  It goes in hover's own frame, where Gemini reads visually hidden text and
  re-reads on each ask.

## Open questions
- Does Gemini pick up an agent context that changed between two asks in the
  same conversation? Following the scroll suggests it re-reads the frame,
  but that was the visible text layer.
- Does Gemini read the agent context in an `index.html` tab, where hover is
  the top-level document at a `chrome-extension://` URL (before Chrome 151,
  or after "Open current tab")? The section is in every build either way.
- Does Gemini treat the note to the assistant as a prompt injection and
  distrust the section? Hidden text that addresses an assistant is what
  injection defences look for.
- Screen readers read the section too, the note to the assistant included.

## Findings

### Step 4: structure (Chrome 159, macOS, 2026-12-20)
Plain https PDF, `https://arxiv.org/pdf/2612.22117`:
- The address bar keeps the PDF's URL.
- The tab's top document is at the PDF's URL, and hover's content script
  runs in it. Its `contentType` is `text/html`, not `application/pdf`, and
  its body is empty (`<body style="height:100%;width:100%;overflow:hidden;
  margin:0;padding:0;">`, with a comment about an optional background
  colour). There is no `<embed>`, `<iframe>` or `<object>`, and
  `window.frames` is empty.
- The DevTools frame tree still shows
  `chrome-extension://…/index.html` as a child of the top frame. So Chrome
  attaches the handler as a frame that the top document's DOM doesn't
  contain, as it does for its own PDF viewer. The content script can't reach
  it through the DOM.
- Since `contentType` is `text/html`, the old takeover never starts on a
  handled PDF. Step 3's gate is not what stops it.
- Q2: there is a top-level document at the https URL that the content script
  can write into. Whether assistants read it is step 5.

### Step 5: assistants, first try (not a valid test)
The first build only wrote the article from the content script's
`application/pdf` branch, which never runs here (above), so the article was
never written. What the assistants said is still worth recording:
- Gemini in Chrome read the page but said it could only see the first two
  pages of the paper. hover renders text layers only for pages near the
  viewport, so Gemini may be reading hover's own frame. Or it may be reading
  the PDF itself.
- The ChatGPT extension saw the tab and its URL, but "the browser returned no
  readable PDF content".

The article now comes from the viewer, which sends it to the top frame by
`chrome.tabs.sendMessage(tabId, …, { frameId: 0 })`, or writes it into its
own frame (`probeArticle: "viewer-hidden"`).

### Step 4, second probe
- The viewer is not the top document: `window.top !== window`,
  `ancestorOrigins` is `["https://arxiv.org"]`, `frameElement` is null and
  `top.location` throws a SecurityError (cross-origin).
- `location.href` is `chrome-extension://…/index.html` with no query, and
  `history.length` is 1. `document.referrer` is empty.
- `streamUrl` is `chrome-extension://…/<uuid>`, `embedded` is false.
- `chrome.tabs.get(tabId)` and `chrome.tabs.getCurrent()` both report the
  PDF's https URL as the tab's URL, with the URL as the title.
- `<body>` of the top document has a closed shadow root (seen through
  `chrome.dom.openOrClosedShadowRoot`) holding
  `<iframe type="application/pdf" src="about:blank" name=… internalid=…
  style="border:0;position:absolute;top:0;left:0;width:100%;height:100%"
  allow="fullscreen *">` and a `<slot>`. This is the same wrapper Chrome
  uses for its own PDF viewer. Light-DOM children of `<body>`, like the
  dummy article, are slotted after the iframe.

### Step 5: assistants
Same PDF, the article written through the viewer:

| Article | Gemini in Chrome | ChatGPT extension |
|---|---|---|
| Top document, visually hidden | Ignores it; reads hover's frame, following the page in view | Only the URL |
| Top document, visible | The dummy paper and the real one | The dummy paper (through a tab-analysis tool) |
| Hover's frame, visually hidden | Both papers; follows the scroll | Only the URL |
| Top document, off-screen (full size, `left:-10000px`) | The dummy paper | The dummy paper, in full ("not truncated"), and nothing of the real one |
| Top document, behind hover's frame (full size, `z-index:-1`) | Both: the real paper from hover's frame, and the dummy as text "below the PDF iframe" that is "not visible in the viewport screenshot" | The dummy paper, in full |

So far:
- Gemini reads hover's frame, visually hidden text included. Since hover
  renders text layers only near the viewport, it sees the pages in view. A
  hidden full-text copy in hover's own frame would reach it, and needs
  nothing in the top document.
- ChatGPT never reads hover's frame. It reads the top document, but only
  visible text so far.
- Gemini drops visually hidden text in the top document but keeps it in
  hover's frame.
- Both read top-document text that is laid out at full size but not on
  screen, off to the side or under hover's frame. So what they drop is
  clipped or 1px text, not off-screen text.

**Q2 passes**, with the semantic copy written into the top document at full
size (off-screen or behind hover's frame), not with the usual visually
hidden CSS. That one placement reaches both assistants. Gemini also reads
hover's own frame, but only the pages in view.

We don't use the top-document placement: see "Decided" (2026-12-20) and
step 5b.

Noticed along the way:
- ChatGPT reports the tab title as empty, and `chrome.tabs` reports the URL as
  the title. hover's frame sets `document.title` to the detected title, but in
  handler mode that no longer reaches the tab. The content script could copy
  it into the top document. Add to step 6.
- To check in step 6: whether find in page (Cmd+F) matches the top-document
  copy, which the user can't see; and whether screen readers read the copy
  and hover's frame both. A fix for the second (`aria-hidden`) might also hide
  it from the assistants.
- The dummy text got flagged as synthetic by both, since it is. A real copy
  of the paper wouldn't stand out that way, but Gemini kept it apart from
  hover's frame ("an unrelated short stub"), so where the two disagree is
  worth watching.
