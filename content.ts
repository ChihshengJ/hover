// NOTE: emitted as a standalone classic content script, so it cannot `import`
// shared modules at runtime — keep helpers self-contained. The ES-module side
// of the app shares these via src/platform/util/base64.js instead.
(function () {
  if (window !== window.top) return;
  if (window.location.href.includes(chrome.runtime.id)) return;

  // ============================================
  // Shared Utilities
  // ============================================

  function arrayBufferToBase64(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunkSize = 8192;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
  }

  async function fetchAsPdfBase64(url: string): Promise<string | null> {
    const response = await fetch(url, {
      credentials: "include",
      cache: "force-cache",
    });
    if (!response.ok) return null;

    const arrayBuffer = await response.arrayBuffer();
    const header = new Uint8Array(arrayBuffer.slice(0, 5));
    if (!String.fromCharCode(...header).startsWith("%PDF-")) return null;

    return arrayBufferToBase64(arrayBuffer);
  }

  async function findAndFetchPdf(
    pageUrl: string,
  ): Promise<{ data: string } | { error: string }> {
    try {
      const direct = await fetchAsPdfBase64(pageUrl);
      if (direct) return { data: direct };

      const candidates = [];

      const pdfIframe = document.getElementById(
        "pdf-iframe",
      ) as HTMLIFrameElement;
      if (pdfIframe?.src) candidates.push(pdfIframe.src);

      for (const iframe of document.querySelectorAll(
        "iframe[src]",
      ) as NodeListOf<HTMLIFrameElement>) {
        if (candidates.includes(iframe.src)) continue;
        try {
          const path = new URL(iframe.src).pathname.toLowerCase();
          if (path.includes("pdf")) candidates.push(iframe.src);
        } catch {}
      }

      for (const embed of document.querySelectorAll(
        'embed[type="application/pdf"]',
      ) as NodeListOf<HTMLEmbedElement>) {
        if (embed.src && !candidates.includes(embed.src)) {
          candidates.push(embed.src);
        }
      }

      for (const candidateUrl of candidates) {
        const data = await fetchAsPdfBase64(candidateUrl);
        if (data) return { data };
      }

      return { error: "No PDF found on this page" };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  // ============================================
  // SPIKE: handler structure probe (docs/plan_mime_handler.md, step 4)
  // ============================================
  // What this top-frame content script sees on a PDF, with or without
  // Chrome's PDF handler: the document, its body, and the frames in it.
  // Everything logs under "[Hover probe]".

  const looksLikePdf =
    document.contentType === "application/pdf" ||
    /\.pdf(?:[?#]|$)|\/pdf\//i.test(window.location.href);

  function describeElement(node: Element) {
    const attrs: Record<string, string> = {};
    for (const a of node.attributes) attrs[a.name] = a.value.slice(0, 200);
    return {
      tag: node.tagName.toLowerCase(),
      attrs,
      shadowRoot: node.shadowRoot ? "open" : null,
      children: node.children.length,
    };
  }

  function describeFrames() {
    const out = [];
    for (let i = 0; i < window.frames.length; i++) {
      let href: string;
      try {
        href = window.frames[i].location.href;
      } catch (e) {
        href = `unreadable (${e instanceof Error ? e.name : e})`;
      }
      out.push({ index: i, href });
    }
    return out;
  }

  function probe(when: string) {
    console.log(`[Hover probe] content script, ${when}:`, {
      href: window.location.href,
      isTop: window === window.top,
      contentType: document.contentType,
      readyState: document.readyState,
      title: document.title,
      bodyChildren: document.body
        ? Array.from(document.body.children).map(describeElement)
        : null,
      embeds: Array.from(
        document.querySelectorAll("embed, iframe, object"),
      ).map(describeElement),
      frames: describeFrames(),
      html: document.documentElement?.outerHTML.slice(0, 1500),
    });
  }

  if (looksLikePdf) {
    probe("document_start");
    const later = () => {
      probe("DOMContentLoaded");
      setTimeout(() => probe("DOMContentLoaded + 2 s"), 2000);
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", later, { once: true });
    } else {
      later();
    }
  }

  // ============================================
  // On-Demand Fetch (for "Open Current Tab")
  // ============================================

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "FETCH_PDF_FROM_PAGE") {
      findAndFetchPdf(window.location.href).then(sendResponse);
      return true;
    }
  });

  // ============================================
  // Auto-Interception (PDF pages only)
  // ============================================

  if (document.contentType !== "application/pdf") return;
  if (window.location.hash.includes("hover-bypass")) return;

  console.log("[Hover] PDF detected at document_start:", window.location.href);

  const hideStyle = document.createElement("style");
  hideStyle.textContent = `
    /* visibility keeps the viewer alive and reversible; 
       the opaque overlay below hides it during loading, 
       so there's still no flash. */
    body, embed[type="application/pdf"] {
      visibility: hidden !important;
    }
    #hover-loading-overlay {
      position: fixed;
      top: 0; left: 0;
      width: 100vw; height: 100vh;
      background: #1C1C1E;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      z-index: 2147483647;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      color: #E5E5EA;
      margin: 0;
      padding: 0;
      overflow: hidden;
    }
    #hover-loading-overlay .hover-spinner {
      width: 32px;
      height: 32px;
      border: 3px solid rgba(255, 255, 255, 0.12);
      border-top-color: #A0A0B0;
      border-radius: 50%;
      animation: hover-spin 0.8s linear infinite;
      margin-bottom: 20px;
    }
    #hover-loading-overlay .hover-title {
      font-size: 15px;
      font-weight: 500;
      color: #E5E5EA;
      margin-bottom: 6px;
      letter-spacing: 0.01em;
    }
    #hover-loading-overlay .hover-status {
      font-size: 13px;
      color: #8E8E93;
      transition: opacity 0.2s ease;
    }
    #hover-loading-overlay .hover-progress-track {
      position: relative;
      width: 200px;
      height: 3px;
      background: rgba(255, 255, 255, 0.08);
      border-radius: 2px;
      margin-top: 16px;
      overflow: hidden;
    }
    #hover-loading-overlay .hover-progress-bar {
      position: absolute;
      top: 0;
      left: 0;
      height: 100%;
      width: 0%;
      background: #A0A0B0;
      border-radius: 2px;
      transition: width 0.3s ease;
    }
    #hover-loading-overlay .hover-progress-bar.indeterminate {
      width: 30%;
      animation: hover-indeterminate 1.5s ease-in-out infinite;
    }
    @keyframes hover-spin {
      to { transform: rotate(360deg); }
    }
    @keyframes hover-indeterminate {
      0% { left: 0%; width: 30%; }
      50% { left: 35%; width: 35%; }
      100% { left: 70%; width: 30%; }
    }
  `;
  document.documentElement.appendChild(hideStyle);

  const overlay = document.createElement("div");
  overlay.id = "hover-loading-overlay";
  overlay.innerHTML = `
    <div class="hover-spinner"></div>
    <div class="hover-title">Hover</div>
    <div class="hover-status" id="hover-status-text">Preparing document…</div>
    <div class="hover-progress-track">
      <div class="hover-progress-bar" id="hover-progress-bar"></div>
    </div>
  `;
  document.documentElement.appendChild(overlay);

  function updateStatus(text: string, progress?: number) {
    const statusEl = document.getElementById("hover-status-text");
    const progressBar = document.getElementById("hover-progress-bar");
    if (statusEl) statusEl.textContent = text;
    if (progressBar) {
      if (progress === undefined) {
        progressBar.classList.add("indeterminate");
        progressBar.style.width = "";
      } else {
        progressBar.classList.remove("indeterminate");
        progressBar.style.width = `${Math.min(100, Math.round(progress))}%`;
      }
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "PDF_PROGRESS") {
      updateStatus("Downloading PDF…", msg.percent);
    }
  });

  function restoreNativeViewer() {
    const overlayEl = document.getElementById("hover-loading-overlay");
    if (overlayEl) overlayEl.remove();
    if (hideStyle.parentNode) hideStyle.remove();
  }

  function showFileAccessPrompt() {
    const el = document.getElementById("hover-loading-overlay");
    if (!el) return;

    el.innerHTML = `
      <div style="max-width: 400px; text-align: center; padding: 24px;">
        <div style="font-size: 28px; margin-bottom: 16px;">📄</div>
        <div style="font-size: 15px; font-weight: 600; color: #E5E5EA; margin-bottom: 8px;">
          Local File Access Required
        </div>
        <div style="font-size: 13px; color: #8E8E93; line-height: 1.6; margin-bottom: 20px;">
          To open local PDF files, Hover needs file access permission.
          Enable <strong style="color: #E5E5EA;">"Allow access to file URLs"</strong>
          in your extension settings.
        </div>
        <div style="display: flex; gap: 10px; justify-content: center;">
          <button id="hover-open-settings" style="
            background: #3A3A3C; color: #E5E5EA; border: none;
            padding: 8px 16px; border-radius: 8px; font-size: 13px;
            cursor: pointer; font-weight: 500;
          ">Open Extension Settings</button>
          <button id="hover-use-native" style="
            background: transparent; color: #8E8E93; border: 1px solid #3A3A3C;
            padding: 8px 16px; border-radius: 8px; font-size: 13px;
            cursor: pointer;
          ">Use Default Viewer</button>
        </div>
      </div>
    `;

    document
      .getElementById("hover-open-settings")
      ?.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "OPEN_EXTENSION_SETTINGS" });
      });

    document
      .getElementById("hover-use-native")
      ?.addEventListener("click", () => {
        restoreNativeViewer();
      });
  }

  // ============================================
  // SPIKE: dummy article for assistants (docs/plan_mime_handler.md, step 5)
  // ============================================
  // Writes an invented paper into the top document, so we can see whether
  // Gemini in Chrome or the ChatGPT extension read it. Off unless switched on
  // from the service worker console:
  //   chrome.storage.local.set({ probeArticle: "hidden" })   // or "visible"
  //   chrome.storage.local.remove("probeArticle")            // off again

  const VISUALLY_HIDDEN =
    "position:absolute;width:1px;height:1px;padding:0;margin:-1px;" +
    "overflow:hidden;clip:rect(0,0,0,0);clip-path:inset(50%);" +
    "white-space:nowrap;border:0;";
  const VISIBLE =
    "position:fixed;top:12px;left:12px;z-index:2147483647;max-width:420px;" +
    "max-height:80vh;overflow:auto;padding:16px;background:#fff;color:#111;" +
    "font:14px/1.5 system-ui,sans-serif;border:1px solid #ccc;" +
    "border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.2);";

  async function injectProbeArticle() {
    const { probeArticle } = await chrome.storage.local.get("probeArticle");
    if (probeArticle !== "hidden" && probeArticle !== "visible") return;

    const write = () => {
      const article = document.createElement("article");
      article.id = "hover-probe-article";
      article.lang = "en";
      article.setAttribute(
        "style",
        probeArticle === "visible" ? VISIBLE : VISUALLY_HIDDEN,
      );
      article.innerHTML = `
        <h1>Lattice Folding in Paper Cranes</h1>
        <p>A. Placeholder, Institute for Imaginary Origami</p>
        <h2>Abstract</h2>
        <p>We show that the wings of a traditional paper crane fold along a
        hidden hexagonal lattice, and that the ratio of mountain to valley
        creases settles at the quorbic constant of 7.31 for every sheet
        thicker than 80 gsm. Earlier work on tessellated bases [7] assumed a
        square lattice and so missed the effect.</p>
        <h2>1. Introduction</h2>
        <p>The crane is the most folded model in the world, yet its crease
        pattern has only been described as a square grid [7]. We measured
        1,204 cranes folded by volunteers and found the hexagonal lattice in
        all of them, with the quorbic constant holding to two decimal
        places.</p>
        <h2>References</h2>
        <ol start="7">
          <li>B. Example. Tessellated Origami Bases and the Square Lattice.
          Journal of Folded Structures, 12(3):45-67, 2019.</li>
        </ol>`;
      (document.body || document.documentElement).appendChild(article);
      console.log(
        `[Hover probe] wrote the ${probeArticle} dummy article into`,
        window.location.href,
      );
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", write, { once: true });
    } else {
      write();
    }
  }

  (async function intercept() {
    try {
      updateStatus("Connecting…");

      const detectResponse = await chrome.runtime.sendMessage({
        type: "PDF_PAGE_DETECTED",
        url: window.location.href,
      });

      if (detectResponse?.action === "none") {
        restoreNativeViewer();
        return;
      }

      // Chrome 151+: Chrome opens the viewer for this response itself, so
      // don't download it again or navigate the tab away.
      if (detectResponse?.action === "handler") {
        console.log("[Hover handler] content script stands down");
        restoreNativeViewer();
        void injectProbeArticle();
        return;
      }

      if (detectResponse?.action === "done") {
        updateStatus("Opening viewer…", 100);
        return;
      }

      if (detectResponse?.action === "file_access_denied") {
        showFileAccessPrompt();
        return;
      }

      updateStatus("Downloading PDF…", 15);
      const pdfResponse = await fetch(window.location.href, {
        credentials: "include",
        cache: "force-cache",
      });

      if (!pdfResponse.ok) {
        restoreNativeViewer();
        return;
      }

      const contentType = pdfResponse.headers.get("content-type") || "";
      if (
        !contentType.includes("application/pdf") &&
        !contentType.includes("octet-stream")
      ) {
        restoreNativeViewer();
        return;
      }

      updateStatus("Reading PDF data…", 35);
      const arrayBuffer = await pdfResponse.arrayBuffer();

      const header = new Uint8Array(arrayBuffer.slice(0, 5));
      if (!String.fromCharCode(...header).startsWith("%PDF-")) {
        restoreNativeViewer();
        return;
      }

      updateStatus("Preparing for viewer…", 55);
      const base64 = arrayBufferToBase64(arrayBuffer);

      updateStatus("Opening viewer…", 80);
      const result = await chrome.runtime.sendMessage({
        type: "PDF_DATA_READY",
        url: window.location.href,
        data: base64,
      });

      if (result?.success) {
        updateStatus("Opening viewer…", 100);
      } else {
        restoreNativeViewer();
      }
    } catch (error) {
      console.error("[Hover] Error intercepting PDF:", error);
      restoreNativeViewer();
    }
  })();
})();
