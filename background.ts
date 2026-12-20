// ============================================
// Hover PDF Viewer - Background Script
// ============================================
// NOTE: this file is emitted as a standalone classic script (Firefox loads it
// via background.scripts, Chrome as a service worker), so it cannot `import`
// shared modules at runtime — keep its helpers self-contained. content.ts
// carries its own copy of the base64 helper for the same reason.

let bypassUrls = new Set();

// ============================================
// Pending PDF Storage (IndexedDB)
// ============================================

const PENDING_DB_NAME = "hover-pending-pdf";
const PENDING_DB_STORE = "data";

function openPendingDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PENDING_DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(PENDING_DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function storePendingPdf(record: {
  data: ArrayBuffer;
  name: string;
  url: string | null;
}): Promise<void> {
  const db = await openPendingDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PENDING_DB_STORE, "readwrite");
    tx.objectStore(PENDING_DB_STORE).put(record, "pending");
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

// ============================================
// Utilities
// ============================================

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const raw = base64.includes(",") ? base64.split(",")[1] : base64;
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function extractFilename(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const segment = pathname.split("/").pop() || "document.pdf";
    const cleaned = segment.split("?")[0];
    return cleaned.endsWith(".pdf") ? cleaned : cleaned + ".pdf";
  } catch {
    return "document.pdf";
  }
}

function hasPdfMagic(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 5) return false;
  const header = new Uint8Array(buffer.slice(0, 5));
  return String.fromCharCode(...header).startsWith("%PDF-");
}

/**
 * Fetch a URL into an ArrayBuffer, streaming download progress to a tab when
 * the content length is known. Shared by the Chrome/Safari content-script
 * capture and the Firefox viewer-triggered park.
 * @param tabId tab to receive PDF_PROGRESS messages, if any
 */
async function fetchPdfBuffer(
  url: string,
  tabId?: number,
): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const contentLength = response.headers.get("content-length");
  const total = contentLength ? parseInt(contentLength, 10) : 0;
  if (!(total > 0 && response.body)) {
    return await response.arrayBuffer();
  }

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    if (tabId != null) {
      chrome.tabs
        .sendMessage(tabId, {
          type: "PDF_PROGRESS",
          percent: Math.round((loaded / total) * 80),
        })
        .catch(() => {});
    }
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return combined.buffer;
}

/**
 * Take a URL out of `bypassUrls`, matching it with or without the
 * `#hover-bypass` marker the File menu adds for "View original".
 */
function consumeBypass(url: string): boolean {
  const bare = url.replace(/[#&]hover-bypass$/, "");
  for (const candidate of [url, bare]) {
    if (bypassUrls.has(candidate)) {
      bypassUrls.delete(candidate);
      return true;
    }
  }
  return false;
}

// ============================================
// Message Handlers
// ============================================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "BYPASS_NEXT") {
    bypassUrls.add(message.url);
    setTimeout(() => bypassUrls.delete(message.url), 5000);
    sendResponse({ success: true });
    return true;
  }

  if (message.type === "CONSUME_BYPASS") {
    // Handler mode (Chrome 151+): the viewer asks whether this load is "View
    // original", since the handler takes the new request over again.
    sendResponse({ bypass: consumeBypass(message.url) });
    return true;
  }

  if (message.type === "TOGGLE_HOVER") {
    handleToggle(message.enabled)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (message.type === "PDF_PAGE_DETECTED") {
    handlePdfPageDetected(message, sender)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (message.type === "PDF_DATA_READY") {
    handlePdfDataReady(message, sender)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (message.type === "FETCH_URL_TO_PENDING") {
    handleFetchUrlToPending(message, sender)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "FETCH_SCHOLAR") {
    fetchGoogleScholar(message.query)
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.type === "FETCH_CITE") {
    fetchGoogleScholarCite(message.query)
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.type === "FETCH_WEB") {
    fetchWebsite(message.query)
      .then((result) => sendResponse({ success: true, data: result }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.type === "FETCH_TAB_AS_PDF") {
    handleFetchTabAsPdf(message)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "GET_HOVER_STATUS") {
    chrome.storage.local.get("hoverEnabled").then(({ hoverEnabled = true }) => {
      sendResponse({ enabled: hoverEnabled });
    });
    return true;
  }

  if (message.type === "OPEN_EXTENSION_SETTINGS") {
    // chrome:// URLs are Chrome-only; Firefox/Safari reject privileged URLs
    // in tabs.create, so report failure instead of throwing.
    chrome.tabs
      .create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "REFRESH_SITE_ACCESS") {
    // Safari doesn't fire permissions.onAdded/onRemoved for changes made in
    // its Settings window, so the popup asks for a recheck each time it opens.
    refreshSiteAccessBadge().then(() => sendResponse({ success: true }));
    return true;
  }

  if (message.type === "CHECK_FILE_ACCESS") {
    // Chrome-only API — Safari doesn't implement it.
    if (typeof chrome.extension?.isAllowedFileSchemeAccess !== "function") {
      sendResponse({ allowed: false });
      return true;
    }
    chrome.extension.isAllowedFileSchemeAccess().then((allowed) => {
      sendResponse({ allowed });
    });
    return true;
  }
});

// ============================================
// Firefox: Network-level PDF takeover
// ============================================
// Firefox never injects content scripts into its built-in PDF.js viewer,
// and with pdf.js disabled a PDF navigation goes straight to download —
// so the content-script takeover used on Chrome can't fire there at all.
// Instead, intercept main-frame PDF responses at the network layer
// (blocking webRequest is still supported in Firefox MV3) and redirect to
// the viewer, which then downloads the document itself via ?url=.
// Gated on the API's existence: the Chrome/Safari builds don't request the
// webRequest permission, so this block is inert there.
if (chrome.webRequest?.onHeadersReceived) {
  const headerValue = (
    headers: chrome.webRequest.HttpHeader[] | undefined,
    name: string,
  ) =>
    headers?.find(
      (h: chrome.webRequest.HttpHeader) => h.name.toLowerCase() === name,
    )?.value || "";

  // The blocking listener below MUST be synchronous: on Firefox's
  // non-persistent (event-page) background, a Promise-returning blocking
  // listener races with event-page wake-up and the PDF stream hand-off to
  // pdf.js, and the redirect silently gets dropped. So we keep hoverEnabled
  // in memory instead of awaiting storage inside the listener.
  // Defaults to true (intercept) until the first storage read resolves.
  let hoverEnabledCache = true;
  chrome.storage.local.get("hoverEnabled").then(({ hoverEnabled = true }) => {
    hoverEnabledCache = Boolean(hoverEnabled);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.hoverEnabled) {
      hoverEnabledCache = changes.hoverEnabled.newValue !== false;
    }
  });

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.statusCode !== 200) return {};
      if (!hoverEnabledCache) return {};

      const contentType = headerValue(
        details.responseHeaders,
        "content-type",
      ).toLowerCase();
      if (!contentType.includes("application/pdf")) return {};

      // Attachment responses are taken over too, unlike on Chrome where they
      // never render. Firefox by default saves them and then opens the saved
      // copy in pdf.js from a file: URL, which Hover can't read, so letting
      // the download through would only strand the reader in pdf.js.

      // "Use default viewer" flow
      if (bypassUrls.has(details.url)) {
        bypassUrls.delete(details.url);
        return {};
      }

      return { redirectUrl: viewerUrlFor(details.url) };
    },
    { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
    ["blocking", "responseHeaders"],
  );
}

// ============================================
// PDF Interception
// ============================================

/**
 * Whether the browser will let us read file: URLs at all ("Allow access to
 * file URLs" in Chrome). Browsers that don't expose the API — Safari — can't
 * be asked, so assume access and let the read itself report the failure.
 */
async function hasFileSchemeAccess(): Promise<boolean> {
  if (typeof chrome.extension?.isAllowedFileSchemeAccess !== "function") {
    return true;
  }
  return await chrome.extension.isAllowedFileSchemeAccess();
}

/** The viewer page, told which document it was opened for. */
function viewerUrlFor(url: string): string {
  return (
    chrome.runtime.getURL("index.html") + "?url=" + encodeURIComponent(url)
  );
}

/**
 * Open a local PDF by pointing the viewer at its file: URL. Nothing is parked
 * first because nothing here can read the bytes — `fetch` rejects the file:
 * scheme in both the service worker and a content script, and the worker has
 * no XMLHttpRequest. The viewer page can (see `fetchPdfFromUrl`), once the
 * user has granted "Allow access to file URLs", so the navigation is the whole
 * hand-off. Returns false when that access is missing.
 *
 * Firefox never qualifies: its "Access local files on your computer" switch
 * (Firefox 153+) only lets content scripts run on file: pages, and they are
 * never injected into its pdf.js viewer. Extension pages are still refused
 * file: loads, so the viewer would only show an error.
 */
async function openLocalPdfInViewer(
  url: string,
  tabId: number,
): Promise<boolean> {
  if (__TARGET__ === "firefox") return false;
  if (!(await hasFileSchemeAccess())) return false;
  await chrome.tabs.update(tabId, { url: viewerUrlFor(url) });
  return true;
}

/**
 * Download an http(s) PDF here in the background, park it, and send the tab to
 * the viewer. Resolves false, leaving the tab alone, when the URL turns out not
 * to serve a PDF. This leans on Hover's own host access rather than the page's
 * cookies, so it is what we use when no content script can capture the bytes.
 */
async function parkAndOpenInViewer(
  url: string,
  tabId: number,
): Promise<boolean> {
  const arrayBuffer = await fetchPdfBuffer(url, tabId);
  if (!hasPdfMagic(arrayBuffer)) return false;

  await storePendingPdf({
    data: arrayBuffer,
    url: url,
    name: extractFilename(url),
  });

  await chrome.tabs.update(tabId, { url: viewerUrlFor(url) });
  return true;
}

async function handlePdfPageDetected(
  message: { url: string },
  sender: chrome.runtime.MessageSender,
) {
  const { hoverEnabled = true } =
    await chrome.storage.local.get("hoverEnabled");
  if (!hoverEnabled) {
    return { action: "none", reason: "disabled" };
  }
  if (bypassUrls.has(message.url)) {
    bypassUrls.delete(message.url);
    return { action: "none", reason: "bypass" };
  }

  if (await isMimeHandlerActive()) {
    return { action: "handler" };
  }

  const url = message.url;

  // Local files can't be parked from here — fetchPdfBuffer() below would always
  // throw on a file: URL — so the viewer reads them itself.
  if (url.startsWith("file:")) {
    return (await openLocalPdfInViewer(url, sender.tab.id))
      ? { action: "done" }
      : { action: "file_access_denied" };
  }

  if (!(url.startsWith("http:") || url.startsWith("https:"))) {
    return { action: "content_fetch" };
  }

  try {
    return (await parkAndOpenInViewer(url, sender.tab.id))
      ? { action: "done" }
      : { action: "content_fetch" };
  } catch {
    return { action: "content_fetch" };
  }
}

/**
 * Firefox: the blocking webRequest listener redirects a PDF navigation to
 * index.html?url=… but can't capture the response body, so the viewer lands
 * with nothing parked. It calls this to have us fetch the URL into the pending
 * store, after which it consumes the bytes exactly like the Chrome/Safari
 * content-script capture — one viewer code path across all browsers.
 */
async function handleFetchUrlToPending(
  message: { url: string },
  sender: chrome.runtime.MessageSender,
) {
  const { url } = message;
  const arrayBuffer = await fetchPdfBuffer(url, sender.tab?.id);
  if (!hasPdfMagic(arrayBuffer)) {
    return { success: false, error: "Response is not a PDF" };
  }
  await storePendingPdf({
    data: arrayBuffer,
    url: url,
    name: extractFilename(url),
  });
  return { success: true };
}

async function handlePdfDataReady(
  message: { url: string; data: string },
  sender: chrome.runtime.MessageSender,
) {
  const { url, data } = message;

  const arrayBuffer = base64ToArrayBuffer(data);
  await storePendingPdf({
    data: arrayBuffer,
    url: url,
    name: extractFilename(url),
  });

  await chrome.tabs.update(sender.tab.id, { url: viewerUrlFor(url) });

  return { success: true };
}

async function handleFetchTabAsPdf(message: { url: string; tabId: number }) {
  const { url, tabId } = message;

  // A local PDF opened directly: the content script can no more fetch a file:
  // URL than we can, so hand it to the viewer instead of asking for bytes.
  // Local pages that merely *contain* a PDF still go the capture route below,
  // where the embedded document may well be an http(s) one we can read.
  if (url.startsWith("file:") && /\.pdf(?:[?#]|$)/i.test(url)) {
    return (await openLocalPdfInViewer(url, tabId))
      ? { success: true }
      : {
          success: false,
          error:
            __TARGET__ === "firefox"
              ? "Use Open Local PDF instead"
              : "Allow access to file URLs first",
        };
  }

  // Page capture first: the content script fetches with the page's own
  // cookies, so it handles login-gated PDFs and PDFs embedded in a page.
  let error = "No PDF found on this page";
  try {
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "FETCH_PDF_FROM_PAGE",
    });

    if (result?.data) {
      const arrayBuffer = base64ToArrayBuffer(result.data);
      await storePendingPdf({
        data: arrayBuffer,
        url: url,
        name: extractFilename(url),
      });

      await chrome.tabs.update(tabId, { url: viewerUrlFor(url) });

      return { success: true };
    }
    if (result?.error) error = result.error;
  } catch {
    // No content script answered. Firefox never injects one into its pdf.js
    // viewer, and Chrome has none in tabs loaded before Hover was installed or
    // reloaded, or on sites the user withheld from it. Exactly the tabs the
    // auto-interception missed, so fall through rather than give up.
  }

  // The tab's own URL is the PDF in every case above, so download it here.
  if (url.startsWith("http:") || url.startsWith("https:")) {
    try {
      if (await parkAndOpenInViewer(url, tabId)) return { success: true };
    } catch {
      error = "Couldn't download this PDF";
    }
  }

  return { success: false, error };
}

// ============================================
// Chrome 151+: PDF handler options
// ============================================
// With `mime_types_handler` registered, Chrome opens index.html for PDF
// responses itself, and the content-script takeover must stand down. Before
// Chrome 151, and in the Firefox and Safari builds, chrome.mimeHandler is
// undefined and the takeover runs as before.

const PDF_MIME = "application/pdf";

/**
 * Whether Chrome will open PDFs in hover's handler page. Says nothing about
 * whether another extension registered later wins the handler; in that case
 * hover stays silent (docs/plan_mime_handler.md, "Decided").
 */
async function isMimeHandlerActive(): Promise<boolean> {
  if (__TARGET__ !== "chrome") return false;
  if (typeof chrome.mimeHandler?.getMimeHandlerOptions !== "function") {
    return false;
  }
  try {
    const { enabled } = await chrome.mimeHandler.getMimeHandlerOptions(PDF_MIME);
    console.log("[Hover handler] handler options: enabled =", enabled);
    return enabled;
  } catch (e) {
    console.warn("[Hover handler] getMimeHandlerOptions failed:", e);
    return false;
  }
}

/** Mirror the popup's switch into the handler options. */
async function syncMimeHandler(enabled?: boolean) {
  if (__TARGET__ !== "chrome") return;
  if (typeof chrome.mimeHandler?.setMimeHandlerOptions !== "function") {
    console.log("[Hover handler] chrome.mimeHandler unavailable");
    return;
  }
  if (enabled === undefined) {
    const { hoverEnabled = true } =
      await chrome.storage.local.get("hoverEnabled");
    enabled = Boolean(hoverEnabled);
  }
  try {
    await chrome.mimeHandler.setMimeHandlerOptions(PDF_MIME, { enabled });
    console.log("[Hover handler] set handler options: enabled =", enabled);
  } catch (e) {
    console.warn("[Hover handler] setMimeHandlerOptions failed:", e);
  }
}

// ============================================
// Toggle Handler
// ============================================

async function handleToggle(enabled: boolean) {
  await chrome.storage.local.set({ hoverEnabled: enabled });
  await syncMimeHandler(enabled);

  const viewerBase = chrome.runtime.getURL("index.html");
  const tabs = await chrome.tabs.query({});

  let originalPdfUrl = null;
  let viewerTabId = null;

  for (const tab of tabs) {
    if (tab.url && tab.url.startsWith(viewerBase)) {
      try {
        const parsed = new URL(tab.url);
        originalPdfUrl =
          parsed.searchParams.get("url") ||
          parsed.searchParams.get("file") ||
          null;
        viewerTabId = tab.id;
      } catch {
        // ignore
      }
      break;
    }
  }

  return { success: true, enabled, currentPdfUrl: originalPdfUrl, viewerTabId };
}

// ============================================
// Site Access
// ============================================
// Interception needs access to every site. Firefox's webRequest listener only
// fires for hosts Hover holds, and Chrome/Safari only inject the content script
// where they're allowed to. Users can take that access back after install
// (about:addons on Firefox, "Site access" on Chrome, per-site prompts on
// Safari) and interception then quietly stops. Flag it on the toolbar badge;
// the popup explains the problem and offers the fix.

// The web schemes only: <all_urls> also covers file:, which Safari has no
// switch for, so it read as missing there even with every website allowed.
// Local files have their own check (hasFileSchemeAccess).
const ALL_SITES = { origins: ["http://*/*", "https://*/*"] };

async function refreshSiteAccessBadge() {
  let granted = true;
  try {
    granted = await chrome.permissions.contains(ALL_SITES);
  } catch {
    // Can't tell; don't nag.
  }
  try {
    await chrome.action.setBadgeText({ text: granted ? "" : "!" });
    if (!granted) {
      await chrome.action.setBadgeBackgroundColor({ color: "#D9822B" });
    }
  } catch {
    // ignore
  }
}

chrome.permissions?.onAdded?.addListener(refreshSiteAccessBadge);
chrome.permissions?.onRemoved?.addListener(refreshSiteAccessBadge);
refreshSiteAccessBadge();

// ============================================
// Initialization
// ============================================

/**
 * Purge trail pending connections older than 10 minutes.
 */
async function purgeStaleTrailConnections() {
  try {
    const key = "hover-pending-connections";
    const result = await chrome.storage.local.get(key);
    const connections = (result[key] as Array<{ timestamp: number }>) || [];
    const cutoff = Date.now() - 10 * 60 * 1000;
    const fresh = connections.filter((c) => c.timestamp > cutoff);
    if (fresh.length !== connections.length) {
      await chrome.storage.local.set({ [key]: fresh });
    }
  } catch {
    // ignore
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const { hoverEnabled } = await chrome.storage.local.get("hoverEnabled");
  if (hoverEnabled === undefined) {
    await chrome.storage.local.set({ hoverEnabled: true });
  }
  await syncMimeHandler();
  await purgeStaleTrailConnections();
  console.log("Hover PDF Viewer installed");
});

chrome.runtime.onStartup.addListener(async () => {
  await syncMimeHandler();
  await purgeStaleTrailConnections();
  console.log("Hover PDF Viewer started");
});

// ============================================
// Network Fetch Helpers
// ============================================

async function fetchGoogleScholar(query: string) {
  const searchUrl = `https://scholar.google.com/scholar?q=${encodeURIComponent(query)}&hl=en`;
  const response = await fetch(searchUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!response.ok)
    throw new Error(`Scholar request failed: ${response.status}`);
  return { html: await response.text(), query };
}

async function fetchGoogleScholarCite(paperId: string) {
  const citeUrl = `https://scholar.google.com/scholar?q=info:${paperId}:scholar.google.com/&output=cite&hl=en`;
  const response = await fetch(citeUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!response.ok)
    throw new Error(`Citation request failed: ${response.status}`);
  return { html: await response.text(), paperId };
}

async function fetchWebsite(query: string) {
  const response = await fetch(query, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!response.ok)
    throw new Error(`${query} request failed: ${response.status}`);
  return { html: await response.text(), query };
}
