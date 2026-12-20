/**
 * SPIKE (docs/plan_mime_handler.md, step 4): what the viewer page sees of
 * itself when Chrome opens it as the PDF handler. Is it the top document of
 * the tab, or a frame inside a wrapper document at the PDF's URL? Everything
 * logs under "[Hover probe]". Delete with the spike.
 */
import { initHandlerMode } from "./ingest.js";

/** Read something that may throw across origins, and say so if it does. */
function tryRead<T>(read: () => T): T | string {
  try {
    return read();
  } catch (e) {
    return `unreadable (${e instanceof Error ? e.name : e})`;
  }
}

export async function probeViewerStructure(): Promise<void> {
  if (__TARGET__ !== "chrome") return;
  const stream = await initHandlerMode();

  const report: Record<string, unknown> = {
    handlerMode: !!stream,
    href: window.location.href,
    referrer: document.referrer,
    isTop: window.top === window,
    parentIsSelf: window.parent === window,
    frameElement: tryRead(() => window.frameElement?.tagName ?? null),
    ancestorOrigins: Array.from(window.location.ancestorOrigins ?? []),
    topHref: tryRead(() => window.top?.location.href),
    historyLength: history.length,
  };

  if (stream) {
    report.stream = {
      originalUrl: stream.originalUrl,
      streamUrl: stream.streamUrl,
      mimeType: stream.mimeType,
      embedded: stream.embedded,
      tabId: stream.tabId,
      responseHeaders: stream.responseHeaders,
    };
    try {
      const tab = await chrome.tabs.get(stream.tabId);
      report.tab = { url: tab.url, pendingUrl: tab.pendingUrl, title: tab.title };
    } catch (e) {
      report.tab = `chrome.tabs.get failed: ${e}`;
    }
  }
  try {
    const current = await chrome.tabs.getCurrent();
    report.tabsGetCurrent = current
      ? { id: current.id, url: current.url }
      : "undefined (not in a tab, or in a frame Chrome doesn't count)";
  } catch (e) {
    report.tabsGetCurrent = `failed: ${e}`;
  }

  console.log("[Hover probe] viewer:", report);

  if (stream) await placeProbeArticle(stream.tabId);
}

// ============================================
// Step 5: dummy article for assistants
// ============================================
// An invented paper, to see whether Gemini in Chrome or the ChatGPT extension
// read text that hover puts in the page. Off unless switched on from the
// service worker console:
//   chrome.storage.local.set({ probeArticle: "hidden" })
// Values, for the top document at the PDF's URL (written through content.ts):
//   "hidden"    the usual visually hidden CSS (1px, clipped)
//   "visible"   a box on top of hover
//   "offscreen" laid out at full size, but 10000px off the left edge
//   "behind"    laid out at full size where hover is, but under hover's frame
// and, for hover's own frame: "viewer-hidden", "viewer-visible".
// chrome.storage.local.remove("probeArticle") turns it off.

const VISUALLY_HIDDEN =
  "position:absolute;width:1px;height:1px;padding:0;margin:-1px;" +
  "overflow:hidden;clip:rect(0,0,0,0);clip-path:inset(50%);" +
  "white-space:nowrap;border:0;";
const VISIBLE =
  "position:fixed;top:12px;left:12px;z-index:2147483647;max-width:420px;" +
  "max-height:80vh;overflow:auto;padding:16px;background:#fff;color:#111;" +
  "font:14px/1.5 system-ui,sans-serif;border:1px solid #ccc;" +
  "border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.2);";

const OFFSCREEN =
  "position:absolute;top:0;left:-10000px;width:720px;" +
  "font:14px/1.5 system-ui,sans-serif;";
// The handler iframe in body's closed shadow root is position:absolute with
// z-index auto, so a negative z-index paints this under it.
const BEHIND =
  "position:absolute;top:0;left:0;width:720px;z-index:-1;padding:16px;" +
  "background:#fff;color:#111;font:14px/1.5 system-ui,sans-serif;";

const STYLES: Record<string, string> = {
  hidden: VISUALLY_HIDDEN,
  visible: VISIBLE,
  offscreen: OFFSCREEN,
  behind: BEHIND,
  "viewer-hidden": VISUALLY_HIDDEN,
  "viewer-visible": VISIBLE,
};

const ARTICLE_HTML = `
  <h1>Lattice Folding in Paper Cranes</h1>
  <p>A. Placeholder, Institute for Imaginary Origami</p>
  <h2>Abstract</h2>
  <p>We show that the wings of a traditional paper crane fold along a hidden
  hexagonal lattice, and that the ratio of mountain to valley creases settles
  at the quorbic constant of 7.31 for every sheet thicker than 80 gsm. Earlier
  work on tessellated bases [7] assumed a square lattice and so missed the
  effect.</p>
  <h2>1. Introduction</h2>
  <p>The crane is the most folded model in the world, yet its crease pattern
  has only been described as a square grid [7]. We measured 1,204 cranes
  folded by volunteers and found the hexagonal lattice in all of them, with
  the quorbic constant holding to two decimal places.</p>
  <h2>References</h2>
  <ol start="7">
    <li>B. Example. Tessellated Origami Bases and the Square Lattice. Journal
    of Folded Structures, 12(3):45-67, 2019.</li>
  </ol>`;

async function placeProbeArticle(tabId: number): Promise<void> {
  const { probeArticle } = await chrome.storage.local.get("probeArticle");
  if (typeof probeArticle !== "string") return;
  const style = STYLES[probeArticle];
  if (!style) {
    console.warn("[Hover probe] unknown probeArticle:", probeArticle);
    return;
  }

  if (probeArticle.startsWith("viewer-")) {
    const article = document.createElement("article");
    article.id = "hover-probe-article";
    article.lang = "en";
    article.setAttribute("style", style);
    article.innerHTML = ARTICLE_HTML;
    document.body.appendChild(article);
    console.log(`[Hover probe] wrote the ${probeArticle} article into the viewer`);
    return;
  }

  try {
    const res = await chrome.tabs.sendMessage(
      tabId,
      { type: "PROBE_ARTICLE", html: ARTICLE_HTML, style },
      { frameId: 0 },
    );
    console.log(`[Hover probe] top frame answered (${probeArticle}):`, res);
  } catch (e) {
    console.warn("[Hover probe] could not reach the top frame:", e);
  }
}
