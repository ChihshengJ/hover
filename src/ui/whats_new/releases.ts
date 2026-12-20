/**
 * What's New entries, newest first.
 *
 * A release only needs an entry when it has something worth showing; a patch
 * with no entry shows no dialog, and its users still see any entry they
 * skipped over the next time a release with one lands.
 *
 * Images are loaded from GitHub rather than bundled. Commit them under
 * assets/whats-new/<version>/ (the build does not ship assets/) and point at
 * the raw file under the release's tag:
 *
 *   https://raw.githubusercontent.com/ChihshengJ/hover/v<version>/assets/whats-new/<version>/<file>.avif
 *
 * The tag pins the file, so later changes on main cannot break an installed
 * copy. The URL only resolves once the tag is pushed, and the tagged commit
 * must contain the images: commit, tag that commit, push the tag, then publish
 * to the stores. Until the tag exists the figure is dropped and the text shows
 * alone. Release assets look tempting but are served as
 * application/octet-stream attachments, not as images.
 *
 * A still or a short animated AVIF both go in `image`. Give the intrinsic
 * width and height so the dialog keeps its shape while the image loads; if it
 * fails to load (offline, say) the figure is dropped and the text stands alone.
 * The dialog scales an image to the content width (472px) or 320px tall,
 * whichever is smaller, so capture at about twice that for Retina screens.
 *
 * Under `bun run dev` these URLs are served from the local assets/ folder
 * instead (whats_new.ts), so images can be previewed before the tag exists.
 */

export interface WhatsNewImage {
  src: string;
  /** Intrinsic pixel size, used for the aspect ratio. */
  width: number;
  height: number;
  alt: string;
}

export interface WhatsNewItem {
  title: string;
  body: string;
  image?: WhatsNewImage;
}

export interface WhatsNewRelease {
  /** The manifest version this shipped in, e.g. "0.10.6". */
  version: string;
  items: WhatsNewItem[];
}

export const RELEASES_URL = "https://github.com/ChihshengJ/hover/releases";

export const WHATS_NEW: WhatsNewRelease[] = [
  {
    version: "0.11.0",
    items: [
      {
        title: "Now built on Google's PDFium alone",
        body: "We've finally dropped our dependency on EmbedPDF and switched to our own PDF backend. This lets us adopt new PDFium releases as they come out, bringing better performance and security fixes.",
      },
      {
        title: "Smoother text selection",
        body: "Selection now follows the text precisely, stays on the nearest line when you drag through the gaps between lines, and right-clicking selected text brings up the browser's menu.",
      },
      {
        title: "Better reference lists in more languages",
        body: "Citations now resolve in papers whose references are in Chinese or sit under German, French, Spanish, Portuguese and other non-English headings.",
      },
      {
        title: "In case you missed it: Liquid Glass controller",
        body: "Turn on the Apple-style Liquid Glass controller in Settings.",
        image: {
          src: "https://raw.githubusercontent.com/ChihshengJ/hover/v0.11.0/assets/whats-new/0.11.0/liquid-glass.avif",
          width: 1040,
          height: 1066,
          alt: "Dragging the Liquid Glass controller",
        },
      },
      {
        title: "In case you missed it: Save to Zotero",
        body: "Save papers straight to your Zotero library from the Zotero tab of the Save a Copy dialog.",
        image: {
          src: "https://raw.githubusercontent.com/ChihshengJ/hover/v0.11.0/assets/whats-new/0.11.0/export-to-zotero.jpeg",
          width: 580,
          height: 640,
          alt: "Save a paper to Zotero",
        },
      },
    ],
  },
];
