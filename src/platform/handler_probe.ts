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
}
