/**
 * Chrome 151+: the viewer as Chrome's PDF handler.
 *
 * With `mime_types_handler` in the manifest, Chrome answers a PDF response by
 * loading index.html in a frame of the tab, and hands it the bytes it already
 * received through a stream URL that can be fetched once. The PDF's URL stays
 * in the address bar and the file is downloaded only once.
 *
 * The tab's top document is then a wrapper at the PDF's URL, owned by Chrome,
 * with the viewer as a cross-origin frame inside it. So whatever reaches past
 * the frame (the tab title, navigating the tab) goes through `chrome.tabs`
 * here rather than through `document` or `window.location`.
 *
 * Before Chrome 151, and in the Firefox and Safari builds,
 * `chrome.mimeHandler` is undefined, `initHandlerMode()` resolves null and
 * everything below falls back to what the viewer does in its own tab.
 */

type StreamInfo = chrome.mimeHandler.StreamInfo;

/** Set once `initHandlerMode()` finds that Chrome opened us as the handler. */
let handlerStream: StreamInfo | null = null;
let handlerCheck: Promise<StreamInfo | null> | null = null;

/** How long to wait for `getStreamInfo()` before deciding we aren't the handler. */
const STREAM_INFO_TIMEOUT_MS = 2000;

/**
 * Ask Chrome whether this page was opened as the PDF handler. Memoized: the
 * answer can't change for the life of the page. A viewer in its own tab is
 * the top document, which the handler frame never is, so it doesn't ask.
 */
export function initHandlerMode(): Promise<StreamInfo | null> {
  handlerCheck ??= (async () => {
    if (__TARGET__ !== "chrome") return null;
    if (window.top === window) return null;
    if (typeof chrome === "undefined" || !chrome.mimeHandler?.getStreamInfo) {
      return null;
    }
    try {
      const info = await Promise.race([
        chrome.mimeHandler.getStreamInfo(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("getStreamInfo() timed out")),
            STREAM_INFO_TIMEOUT_MS,
          ),
        ),
      ]);
      if (!info?.streamUrl) return null;
      handlerStream = info;
      reloadWhenSwitchedOff(info.tabId);
      return info;
    } catch {
      return null;
    }
  })();
  return handlerCheck;
}

/**
 * Switching hover off in the popup sends the active viewer tab back to the
 * PDF. The popup finds a viewer tab by its index.html URL, which a handler
 * tab doesn't have, so the handler frame hears the switch itself and reloads
 * its tab, which Chrome's viewer then opens.
 */
function reloadWhenSwitchedOff(tabId: number): void {
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== "TOGGLE_HOVER" || message.enabled) return;
    void chrome.tabs.get(tabId).then((tab) => {
      if (tab.active) void chrome.tabs.reload(tabId);
    });
  });
}

/** The stream Chrome handed us, once `initHandlerMode()` has found one. */
export function getHandlerStream(): StreamInfo | null {
  return handlerStream;
}

/**
 * Hand the document back to Chrome's own viewer. Chrome tears this frame down
 * after the call, so the promise never resolves when that works; it rejects if
 * the page is still here a few seconds later.
 */
export async function fallBackToNativeViewer(reason: string): Promise<never> {
  console.warn("[Hover] Handing the PDF back to Chrome's viewer:", reason);
  await chrome.mimeHandler.abortAndFallbackToNativeHandler();
  await new Promise((resolve) => setTimeout(resolve, 3000));
  throw new Error(`Chrome did not take the document back (${reason})`);
}

/**
 * Whether this load is "View original" (the `#hover-bypass` marker, or a URL
 * the File menu registered with BYPASS_NEXT) and belongs to Chrome's viewer.
 */
export async function isBypassed(originalUrl: string): Promise<boolean> {
  if (originalUrl.includes("hover-bypass")) return true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "CONSUME_BYPASS",
      url: originalUrl,
    });
    return Boolean(res?.bypass);
  } catch (e) {
    console.warn("[Hover] CONSUME_BYPASS failed:", e);
    return false;
  }
}

/**
 * Set the tab's title. In handler mode `document.title` names only the frame,
 * so the content script in the wrapper document sets the tab's.
 */
export function setTabTitle(title: string): void {
  document.title = title;
  if (!handlerStream) return;
  chrome.tabs
    .sendMessage(
      handlerStream.tabId,
      { type: "SET_TAB_TITLE", title },
      { frameId: 0 },
    )
    .catch((e) => console.warn("[Hover] Could not set the tab title:", e));
}

/**
 * Navigate the tab. In handler mode `window.location` is the frame's, and
 * navigating it would leave the viewer inside a tab still showing the PDF's
 * URL.
 */
export function navigateTab(url: string): void {
  if (!handlerStream) {
    window.location.href = url;
    return;
  }
  void chrome.tabs.update(handlerStream.tabId, { url });
}

/** Reopen the viewer with nothing in the URL, to drain the pending store. */
export function reopenViewer(): void {
  navigateTab(
    handlerStream
      ? chrome.runtime.getURL("index.html")
      : window.location.pathname,
  );
}
