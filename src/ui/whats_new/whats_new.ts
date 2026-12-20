/**
 * The What's New dialog: shown once after an update that has entries in
 * releases.ts, and on demand from the file menu.
 *
 * "Seen" is the version the dialog was last checked at, kept in
 * chrome.storage.local (localStorage in dev, where there is no extension).
 * Brand-new users are marked seen at install time by the onboarding path, so
 * the dialog only ever reaches people upgrading.
 */

import { RELEASES_URL, WHATS_NEW, type WhatsNewRelease } from "./releases.js";
import { releasedUpTo, unseenReleases } from "./version_gate.js";

const SEEN_KEY = "hover_whats_new_seen";
const VERSION = __APP_VERSION__;

/** The repo path of an image URL from releases.ts, whatever ref it is under. */
const RAW_IMAGE = /^https:\/\/raw\.githubusercontent\.com\/ChihshengJ\/hover\/[^/]+\/(assets\/whats-new\/.+)$/;

/**
 * Where to load an image from. The dev server serves the repo root, so there
 * the local copy is used: it shows before the tag is pushed, and while the
 * image is still being edited.
 */
function imageSrc(src: string): string {
  if (!import.meta.env.DEV) return src;
  const local = RAW_IMAGE.exec(src);
  return local ? `/${local[1]}` : src;
}

function hasExtensionStorage(): boolean {
  return typeof chrome !== "undefined" && !!chrome.storage?.local;
}

async function readSeen(): Promise<string | null> {
  if (!hasExtensionStorage()) return localStorage.getItem(SEEN_KEY);
  try {
    const result = await chrome.storage.local.get(SEEN_KEY);
    const value = result[SEEN_KEY];
    return typeof value === "string" ? value : null;
  } catch {
    return localStorage.getItem(SEEN_KEY);
  }
}

/** Record the running version as seen, so nothing up to it shows again. */
export async function markWhatsNewSeen(): Promise<void> {
  localStorage.setItem(SEEN_KEY, VERSION);
  if (!hasExtensionStorage()) return;
  try {
    await chrome.storage.local.set({ [SEEN_KEY]: VERSION });
  } catch {
    // localStorage already holds it.
  }
}

/**
 * Show the dialog if this launch follows an update with unseen entries.
 * Call only for users past onboarding, once the document is on screen.
 */
export async function maybeShowWhatsNew(): Promise<void> {
  const unseen = unseenReleases(WHATS_NEW, await readSeen(), VERSION);
  await markWhatsNewSeen();
  if (unseen.length > 0) showWhatsNew(unseen);
}

/** Open the dialog with every release up to this one (the file menu's entry). */
export function openWhatsNew(): void {
  showWhatsNew(releasedUpTo(WHATS_NEW, VERSION));
}

function showWhatsNew(releases: WhatsNewRelease[]): void {
  document.querySelector(".file-menu-modal-overlay")?.remove();

  const overlay = document.createElement("div");
  overlay.className = "file-menu-modal-overlay";
  overlay.innerHTML = `
    <div class="file-menu-modal whats-new-modal" role="dialog" aria-modal="true" aria-labelledby="whats-new-title">
      <div class="file-menu-modal-header">
        <h2 id="whats-new-title">What's new in v${VERSION}</h2>
        <button class="file-menu-modal-close" aria-label="Close">×</button>
      </div>
      <div class="file-menu-modal-content whats-new-content"></div>
      <div class="whats-new-footer">
        <a class="whats-new-notes" href="${RELEASES_URL}" target="_blank" rel="noopener">Full release notes</a>
        <button class="share-btn share-btn-primary whats-new-done">Got it</button>
      </div>
    </div>
  `;

  const content = overlay.querySelector(".whats-new-content") as HTMLDivElement;
  if (releases.length === 0) {
    const empty = document.createElement("p");
    empty.className = "whats-new-empty";
    empty.textContent = "Nothing new to show yet.";
    content.appendChild(empty);
  }
  for (const release of releases) {
    content.appendChild(renderRelease(release, releases.length > 1));
  }

  const handleEscape = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
  };
  const close = () => {
    document.removeEventListener("keydown", handleEscape);
    overlay.classList.remove("visible");
    setTimeout(() => overlay.remove(), 300);
  };

  overlay.querySelector(".file-menu-modal-close")!.addEventListener("click", close);
  overlay.querySelector(".whats-new-done")!.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  document.addEventListener("keydown", handleEscape);

  document.body.appendChild(overlay);
  requestAnimationFrame(() => {
    overlay.classList.add("visible");
    (overlay.querySelector(".whats-new-done") as HTMLButtonElement).focus({
      preventScroll: true,
    });
  });
}

/** One release's items. Text goes in through textContent, never as markup. */
function renderRelease(release: WhatsNewRelease, labelled: boolean): HTMLElement {
  const section = document.createElement("section");
  section.className = "whats-new-release";

  if (labelled) {
    const label = document.createElement("h3");
    label.className = "whats-new-version";
    label.textContent = `Version ${release.version}`;
    section.appendChild(label);
  }

  for (const item of release.items) {
    const article = document.createElement("article");
    article.className = "whats-new-item";

    const title = document.createElement("h4");
    title.className = "whats-new-title";
    title.textContent = item.title;

    const body = document.createElement("p");
    body.className = "whats-new-body";
    body.textContent = item.body;

    article.append(title, body);

    if (item.image) {
      const figure = document.createElement("figure");
      figure.className = "whats-new-figure";
      figure.style.setProperty(
        "--whats-new-ratio",
        `${item.image.width} / ${item.image.height}`,
      );

      const img = document.createElement("img");
      img.src = imageSrc(item.image.src);
      img.alt = item.image.alt;
      img.width = item.image.width;
      img.height = item.image.height;
      img.decoding = "async";
      img.addEventListener("load", () => figure.classList.add("loaded"));
      img.addEventListener("error", () => figure.remove());

      figure.appendChild(img);
      article.appendChild(figure);
    }

    section.appendChild(article);
  }

  return section;
}
