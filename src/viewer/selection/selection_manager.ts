/**
 * TextSelectionManager: one pane's text selection, computed and painted by
 * Hover rather than by the browser.
 *
 * The selection is an anchor and a focus, each a (page, caret) pair over
 * PDFium's char indices. Pointer gestures hit-test against the chars' loose
 * boxes (char_geometry.ts), the highlight is painted into each page's
 * selection layer, and after each gesture the selection is written onto the
 * text-layer mirror (text_mirror.ts) as a native selection, for the browser
 * and the OS to read. The browser never decides where a drag lands; a native
 * selection it makes inside the mirror (the word under a right-click on
 * macOS, find-in-page) is taken over as the manager's own.
 *
 * See docs/text_selection.md.
 */

import {
  beginCustomSelectionGesture,
  isPointerToolActive,
} from "../pointer_gesture.js";
import {
  caretAt,
  clipboardText,
  isOverText,
  lineRange,
  pageGeometry,
  rangeRects,
  rangeText,
  wordRange,
} from "./char_geometry.js";

import type { PDFDocumentModel } from "../../model/doc.js";
import type { PageView } from "../page.js";
import type { PageGeometry } from "./char_geometry.js";

/** A rect in text-layer-local CSS pixels. */
export interface SelectionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * One page's worth of a selection: the text, and where it sits on that page
 * in layer-local CSS pixels.
 */
export interface TextSelectionRecord {
  /** 1-based. */
  pageNumber: number;
  text: string;
  rects: SelectionRect[];
  /** The pane scale the rects were measured at. */
  scale: number;
}

/** What the manager needs from its pane. */
export interface TextSelectionHost {
  doc: PDFDocumentModel;
  getScroller(): HTMLElement;
  getPages(): PageView[];
  /** Pages in or near the viewport. */
  getVisiblePages(): Iterable<PageView>;
  /** False in hand mode and while the pane is rotated. */
  canSelect(): boolean;
}

/** A caret on a page: `page` is 0-based. */
interface Position {
  page: number;
  caret: number;
}

type Unit = "char" | "word" | "line";

/** Pointerdowns that never start a selection. */
const EXCLUDED_TARGETS =
  "a, button, input, textarea, select, [contenteditable], .pane-controls";

/** A second pointerdown within this time and distance counts as a multi-click. */
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 5;

/**
 * Rects lying wholly in these bands of the page are left out of annotation
 * rects: arXiv banners, running heads and page numbers, which a selection
 * across a page break picks up.
 */
const MARGIN_TOP = 0.07;
const MARGIN_BOTTOM = 0.92;
const MARGIN_LEFT = 0.06;

/** On macOS, Ctrl+click opens the context menu, as a right-click does. */
const MAC_CONTEXT_CLICK = /mac/i.test(
  navigator.userAgentData?.platform ?? navigator.platform,
);

const compare = (a: Position, b: Position) => a.page - b.page || a.caret - b.caret;

function isEditable(el: Element | null): boolean {
  return !!el?.closest("input, textarea, select, [contenteditable]");
}

/** Every pane's manager; a pointerdown in one clears the others. */
const managers = new Set<TextSelectionManager>();
/** The manager whose pane took the last pointerdown: shortcuts go to it. */
let activeManager: TextSelectionManager | null = null;

/** The boundary points of the native selection, to tell ours from another's. */
interface NativeState {
  startContainer: Node | null;
  startOffset: number;
  endContainer: Node | null;
  endOffset: number;
}

function nativeState(): NativeState {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return { startContainer: null, startOffset: 0, endContainer: null, endOffset: 0 };
  }
  const range = selection.getRangeAt(0);
  return {
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
  };
}

function sameState(a: NativeState, b: NativeState): boolean {
  return (
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  );
}

interface Hit {
  position: Position;
  char: number;
  geometry: PageGeometry;
}

export class TextSelectionManager {
  #host: TextSelectionHost;
  #abort: AbortController | null = null;

  #anchor: Position | null = null;
  #focus: Position | null = null;

  /** The gesture in progress, if any. */
  #drag: {
    pointerId: number;
    release: () => void;
    unit: Unit;
    /** The word or line the gesture started on; null for a char gesture. */
    anchorUnit: [Position, Position] | null;
  } | null = null;
  #frame = 0;
  #lastMove: { x: number; y: number } | null = null;

  #clicks = { count: 0, time: 0, x: 0, y: 0 };

  /** Pages whose selection layer has rects in it. */
  #painted = new Set<PageView>();
  #pageByWrapper = new WeakMap<Element, PageView>();
  #cursorPage: PageView | null = null;

  /**
   * The native selection this manager last wrote or took over, or null when
   * it does not own the native selection. A selectionchange that leaves it
   * different came from someone else: taken over if it lies in a mirror,
   * else it drops ours.
   */
  #mirrored: NativeState | null = null;

  /** Clears `.context-hit` once the context menu has read the selection. */
  #contextHitTimer = 0;

  constructor(host: TextSelectionHost) {
    this.#host = host;
  }

  /** Start listening; the pane's scroller must exist. */
  attach() {
    if (this.#abort) return;
    this.#abort = new AbortController();
    const { signal } = this.#abort;
    const scroller = this.#host.getScroller();
    scroller.addEventListener("pointerdown", this.#onPointerDown, { signal });
    scroller.addEventListener("pointermove", this.#onHover, { signal });
    scroller.addEventListener("pointerleave", () => this.#setCursorPage(null), {
      signal,
    });
    document.addEventListener("keydown", this.#onKeyDown, { signal });
    document.addEventListener("copy", this.#onCopy, { signal });
    document.addEventListener("contextmenu", this.#onContextMenu, { signal });
    document.addEventListener("selectionchange", this.#onSelectionChange, {
      signal,
    });
    managers.add(this);
    activeManager ??= this;
  }

  destroy() {
    this.#endDrag();
    this.#endContextHit();
    this.#abort?.abort();
    this.#abort = null;
    managers.delete(this);
    if (activeManager === this) activeManager = null;
    this.#painted.clear();
  }

  // ==========================================================================
  // Public surface
  // ==========================================================================

  hasSelection(): boolean {
    return !!this.#anchor && !!this.#focus && compare(this.#anchor, this.#focus) !== 0;
  }

  clearSelection() {
    this.#set(null, null);
    this.#mirror();
  }

  /** Select every page's text. */
  selectAll() {
    const pages = this.#host.getPages();
    if (pages.length === 0) return;
    const last = pages.length - 1;
    const layout = this.#host.doc.getPageCharLayout(last);
    this.#set({ page: 0, caret: 0 }, { page: last, caret: layout?.chars.length ?? 0 });
    this.#mirror();
  }

  /** The selection's text as it goes to the clipboard. */
  getSelectedText(): string {
    const parts: string[] = [];
    this.#forEachPage((pageIndex, from, to, geometry) => {
      parts.push(rangeText(geometry.layout, from, to));
    });
    return clipboardText(parts.join("\n"));
  }

  /**
   * The current selection, one record per page it covers, in text-layer CSS
   * pixels.
   */
  getSelection(): TextSelectionRecord[] {
    const pages = this.#host.getPages();
    const records: TextSelectionRecord[] = [];
    this.#forEachPage((pageIndex, from, to, geometry) => {
      const pageView = pages[pageIndex];
      if (!pageView) return;
      const { layout } = geometry;
      const layerWidth =
        parseFloat(pageView.textLayer.style.width) || pageView.wrapper.clientWidth;
      const layerHeight =
        parseFloat(pageView.textLayer.style.height) || pageView.wrapper.clientHeight;
      const sx = layerWidth / layout.width;
      const sy = layerHeight / layout.height;

      const rects = rangeRects(geometry, from, to)
        .map((r) => ({
          left: r.x * sx,
          top: r.y * sy,
          width: r.width * sx,
          height: r.height * sy,
        }))
        .filter(
          (r) =>
            !(
              r.top + r.height < layerHeight * MARGIN_TOP ||
              r.top > layerHeight * MARGIN_BOTTOM ||
              r.left + r.width < layerWidth * MARGIN_LEFT
            ),
        );
      if (rects.length === 0) return;
      records.push({
        pageNumber: pageIndex + 1,
        text: clipboardText(rangeText(layout, from, to)),
        rects,
        scale: pageView.scale,
      });
    });
    return records;
  }

  /**
   * A client rect of the painted selection to anchor UI to: the first one in
   * the viewport, else the first one at all; null with nothing painted.
   */
  getSelectionClientRect(): DOMRect | null {
    const pages = [...this.#painted].sort((a, b) => a.pageNumber - b.pageNumber);
    let first: DOMRect | null = null;
    for (const page of pages) {
      for (const el of page.selectionLayer.children) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        first ??= rect;
        if (
          rect.bottom > 0 &&
          rect.top < window.innerHeight &&
          rect.right > 0 &&
          rect.left < window.innerWidth
        ) {
          return rect;
        }
      }
    }
    return first;
  }

  /**
   * A page built or dropped its text layer: repaint it, and write the native
   * selection again, since its endpoints may have been in that layer.
   */
  onTextLayerChanged(page: PageView) {
    this.#paintPage(page);
    if (this.#mirrored && !this.#drag) this.#mirror();
  }

  // ==========================================================================
  // Selection state and painting
  // ==========================================================================

  #set(anchor: Position | null, focus: Position | null) {
    this.#anchor = anchor;
    this.#focus = focus;
    this.#paint();
  }

  /** [start, end] in document order, or null when nothing is selected. */
  #ordered(): [Position, Position] | null {
    if (!this.hasSelection()) return null;
    return compare(this.#anchor, this.#focus) < 0
      ? [this.#anchor, this.#focus]
      : [this.#focus, this.#anchor];
  }

  #geometry(pageIndex: number): PageGeometry | null {
    const layout = this.#host.doc.getPageCharLayout(pageIndex);
    return layout ? pageGeometry(layout) : null;
  }

  /** Visit each page the selection covers, with its slice of carets. */
  #forEachPage(
    fn: (pageIndex: number, from: number, to: number, geometry: PageGeometry) => void,
  ) {
    const range = this.#ordered();
    if (!range) return;
    const [start, end] = range;
    for (let p = start.page; p <= end.page; p++) {
      const geometry = this.#geometry(p);
      if (!geometry) continue;
      const from = p === start.page ? start.caret : 0;
      const to = p === end.page ? end.caret : geometry.layout.chars.length;
      if (from < to) fn(p, from, to, geometry);
    }
  }

  /** Repaint every page that has paint or is in view. */
  #paint() {
    const pages = new Set<PageView>(this.#painted);
    for (const page of this.#host.getVisiblePages()) pages.add(page);
    for (const page of pages) this.#paintPage(page);
  }

  #paintPage(page: PageView) {
    const range = this.#ordered();
    const p = page.pageNumber - 1;
    const layer = page.selectionLayer;
    const visible =
      page.canvas.dataset.rendered === "true" ||
      [...this.#host.getVisiblePages()].includes(page);
    if (!range || p < range[0].page || p > range[1].page || !visible) {
      if (this.#painted.has(page)) {
        layer.replaceChildren();
        this.#painted.delete(page);
      }
      return;
    }

    const geometry = this.#geometry(p);
    if (!geometry) return;
    const from = p === range[0].page ? range[0].caret : 0;
    const to = p === range[1].page ? range[1].caret : geometry.layout.chars.length;
    const { width, height } = geometry.layout;
    const rects = rangeRects(geometry, from, to).map((r) => {
      const el = document.createElement("div");
      el.style.left = `${(r.x / width) * 100}%`;
      el.style.top = `${(r.y / height) * 100}%`;
      el.style.width = `${(r.width / width) * 100}%`;
      el.style.height = `${(r.height / height) * 100}%`;
      return el;
    });
    layer.replaceChildren(...rects);
    if (rects.length > 0) this.#painted.add(page);
    else this.#painted.delete(page);
  }

  // ==========================================================================
  // Native selection mirror
  // ==========================================================================

  /**
   * Write the selection onto the text-layer mirrors as the native selection.
   * Endpoints on pages without a built mirror move inward to the nearest
   * page that has one.
   */
  #mirror() {
    const selection = document.getSelection();
    if (!selection) return;
    const range = this.#ordered();
    if (!range) {
      // Only take back a native selection this manager wrote.
      if (this.#mirrored && sameState(nativeState(), this.#mirrored)) {
        selection.removeAllRanges();
      }
      this.#mirrored = null;
      return;
    }

    const pages = this.#host.getPages();
    const [start, end] = range;
    let startPoint: { node: Text; offset: number } | null = null;
    for (let p = start.page; p <= end.page && !startPoint; p++) {
      const mirror = pages[p]?.mirror;
      if (!mirror) continue;
      startPoint = p === start.page ? mirror.point(start.caret) : mirror.bounds()?.first ?? null;
    }
    let endPoint: { node: Text; offset: number } | null = null;
    for (let p = end.page; p >= start.page && !endPoint; p--) {
      const mirror = pages[p]?.mirror;
      if (!mirror) continue;
      endPoint = p === end.page ? mirror.point(end.caret) : mirror.bounds()?.last ?? null;
    }

    if (
      startPoint &&
      endPoint &&
      (startPoint.node !== endPoint.node || startPoint.offset < endPoint.offset) &&
      !(
        startPoint.node.compareDocumentPosition(endPoint.node) &
        Node.DOCUMENT_POSITION_PRECEDING
      )
    ) {
      const domRange = document.createRange();
      domRange.setStart(startPoint.node, startPoint.offset);
      domRange.setEnd(endPoint.node, endPoint.offset);
      selection.removeAllRanges();
      selection.addRange(domRange);
    } else {
      selection.removeAllRanges();
    }
    this.#mirrored = nativeState();
  }

  #onSelectionChange = () => {
    if (this.#drag) return;
    const state = nativeState();
    if (this.#mirrored && sameState(state, this.#mirrored)) return;
    // The browser selected text in a mirror: the word under a right-click
    // on macOS, a find-in-page match, Shift+arrows. Take it as ours, so it
    // is painted (the native one is transparent) and copies as ours does.
    const adopted = this.#fromNative();
    if (adopted) {
      activeManager = this;
      this.#mirrored = state;
      this.#set(adopted[0], adopted[1]);
      return;
    }
    if (!this.#mirrored) return;
    // Someone else moved the native selection: a tool collapsing it, a
    // selection in an input. Ours no longer stands.
    this.#mirrored = null;
    this.#set(null, null);
  };

  /** The native selection as an anchor and focus, if both ends are in mirrors. */
  #fromNative(): [Position, Position] | null {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed) return null;
    const { anchorNode, focusNode } = selection;
    if (!anchorNode || !focusNode) return null;
    const anchor = this.#positionOf(anchorNode, selection.anchorOffset);
    const focus = this.#positionOf(focusNode, selection.focusOffset);
    if (!anchor || !focus || compare(anchor, focus) === 0) return null;
    return [anchor, focus];
  }

  #positionOf(node: Node, offset: number): Position | null {
    for (const page of this.#host.getPages()) {
      const caret = page.mirror?.caretOf(node, offset);
      if (caret != null) return { page: page.pageNumber - 1, caret };
    }
    return null;
  }

  // ==========================================================================
  // Pointer
  // ==========================================================================

  #pageOf(target: Element | null): PageView | null {
    const wrapper = target?.closest(".page-wrapper");
    if (!wrapper) return null;
    let page = this.#pageByWrapper.get(wrapper);
    if (!page) {
      page = this.#host.getPages().find((p) => p.wrapper === wrapper);
      if (!page) return null;
      this.#pageByWrapper.set(wrapper, page);
    }
    return page;
  }

  /** The caret a client point puts down on `page`. */
  #hitPage(page: PageView, clientX: number, clientY: number): Hit | null {
    const geometry = this.#geometry(page.pageNumber - 1);
    if (!geometry) return null;
    const rect = page.selectionLayer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const { width, height } = geometry.layout;
    const x = ((clientX - rect.left) / rect.width) * width;
    const y = ((clientY - rect.top) / rect.height) * height;
    const hit = caretAt(geometry, x, y);
    if (!hit) return null;
    return {
      position: { page: page.pageNumber - 1, caret: hit.caret },
      char: hit.char,
      geometry,
    };
  }

  /** The caret a client point puts down on the nearest page with text. */
  #hitNearest(clientX: number, clientY: number): Hit | null {
    const candidates = new Set<PageView>(this.#host.getVisiblePages());
    const anchorPage = this.#anchor && this.#host.getPages()[this.#anchor.page];
    if (anchorPage) candidates.add(anchorPage);

    let best: PageView | null = null;
    let bestDistance = Infinity;
    for (const page of candidates) {
      const rect = page.selectionLayer.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const dx = Math.max(0, rect.left - clientX, clientX - rect.right);
      const dy = Math.max(0, rect.top - clientY, clientY - rect.bottom);
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = page;
      }
    }
    return best ? this.#hitPage(best, clientX, clientY) : null;
  }

  #unitRange(hit: Hit, unit: Unit): [Position, Position] {
    const page = hit.position.page;
    if (unit === "char") return [hit.position, hit.position];
    const [s, e] =
      unit === "word" ? wordRange(hit.geometry, hit.char) : lineRange(hit.geometry, hit.char);
    return [
      { page, caret: s },
      { page, caret: e },
    ];
  }

  #countClick(e: PointerEvent): number {
    const c = this.#clicks;
    const near =
      Math.abs(e.clientX - c.x) <= MULTI_CLICK_PX &&
      Math.abs(e.clientY - c.y) <= MULTI_CLICK_PX;
    c.count = near && e.timeStamp - c.time <= MULTI_CLICK_MS ? (c.count % 3) + 1 : 1;
    c.time = e.timeStamp;
    c.x = e.clientX;
    c.y = e.clientY;
    return c.count;
  }

  #onPointerDown = (e: PointerEvent) => {
    this.#endContextHit();
    if (!e.isPrimary) return;
    const contextClick = e.button === 2 || (e.button === 0 && e.ctrlKey && MAC_CONTEXT_CLICK);
    if (e.button !== 0 && !contextClick) return;
    // Lowest of the gestures on a page: a drag tool owns the pointer
    // outright, and in hand mode the pan does. See pointer_gesture.ts.
    if (isPointerToolActive() || !this.#host.canSelect()) return;
    const target = e.target as Element;
    if (target.closest(EXCLUDED_TARGETS)) return;
    const page = this.#pageOf(target);
    if (!page) return;

    if (contextClick) {
      // The browser builds its context menu from what it hit-tests under
      // the pointer: only text inside the native selection gets Copy,
      // Search and Look Up. Let the mirror spans be hit until the menu has
      // been read. The selection itself stays as it is.
      this.#host.getScroller().classList.add("context-hit");
      return;
    }

    activeManager = this;
    for (const other of managers) {
      if (other !== this) other.clearSelection();
    }

    // Ours from here: the engine must not run a selection of its own.
    e.preventDefault();
    const release = beginCustomSelectionGesture();
    // Swallowing mousedown keeps focus where it was; a click on the page
    // should still take it off an input, as a click on plain text would.
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && isEditable(active)) active.blur();

    const count = this.#countClick(e);
    const hit = this.#hitPage(page, e.clientX, e.clientY);
    if (!hit) {
      release();
      this.clearSelection();
      return;
    }

    let unit: Unit = count === 3 ? "line" : count === 2 ? "word" : "char";
    let anchorUnit: [Position, Position] | null = null;
    if (e.shiftKey && this.#anchor) {
      unit = "char";
      this.#set(this.#anchor, hit.position);
    } else {
      const [start, end] = this.#unitRange(hit, unit);
      anchorUnit = unit === "char" ? null : [start, end];
      // Taking the native selection over: what was there is no longer shown.
      document.getSelection()?.removeAllRanges();
      this.#mirrored = null;
      this.#set(start, end);
    }

    this.#drag = { pointerId: e.pointerId, release, unit, anchorUnit };
    this.#host.getScroller().classList.add("text-selecting");
    document.addEventListener("pointermove", this.#onDragMove);
    document.addEventListener("pointerup", this.#onDragEnd);
    document.addEventListener("pointercancel", this.#onDragEnd);
    window.addEventListener("blur", this.#onDragEnd);
  };

  #onDragMove = (e: PointerEvent) => {
    if (!this.#drag || e.pointerId !== this.#drag.pointerId) return;
    e.preventDefault();
    this.#lastMove = { x: e.clientX, y: e.clientY };
    if (this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      this.#extendTo(this.#lastMove);
    });
  };

  #extendTo(point: { x: number; y: number } | null) {
    const drag = this.#drag;
    if (!drag || !point) return;
    const hit = this.#hitNearest(point.x, point.y);
    if (!hit) return;
    if (!drag.anchorUnit) {
      this.#set(this.#anchor, hit.position);
      return;
    }
    // Word and line gestures grow by whole units, keeping the one they
    // started on.
    const [unitStart, unitEnd] = this.#unitRange(hit, drag.unit);
    const [anchorStart, anchorEnd] = drag.anchorUnit;
    if (compare(unitStart, anchorStart) < 0) {
      this.#set(anchorEnd, unitStart);
    } else {
      this.#set(anchorStart, compare(unitEnd, anchorEnd) > 0 ? unitEnd : anchorEnd);
    }
  }

  #onDragEnd = (e: Event) => {
    const drag = this.#drag;
    if (!drag) return;
    if (e instanceof PointerEvent && e.pointerId !== drag.pointerId) return;
    if (this.#frame) {
      cancelAnimationFrame(this.#frame);
      this.#frame = 0;
    }
    if (e instanceof PointerEvent && e.type === "pointerup") {
      this.#extendTo({ x: e.clientX, y: e.clientY });
    }
    this.#endDrag();
    if (!this.hasSelection()) this.#set(null, null);
    this.#mirror();
  };

  #endDrag() {
    const drag = this.#drag;
    if (!drag) return;
    this.#drag = null;
    this.#lastMove = null;
    document.removeEventListener("pointermove", this.#onDragMove);
    document.removeEventListener("pointerup", this.#onDragEnd);
    document.removeEventListener("pointercancel", this.#onDragEnd);
    window.removeEventListener("blur", this.#onDragEnd);
    this.#host.getScroller()?.classList.remove("text-selecting");
    drag.release();
  }

  /** I-beam over text, the default cursor elsewhere. */
  #onHover = (e: PointerEvent) => {
    if (this.#drag || e.buttons !== 0) return;
    if (isPointerToolActive() || !this.#host.canSelect()) {
      this.#setCursorPage(null);
      return;
    }
    const page = this.#pageOf(e.target as Element);
    if (!page) {
      this.#setCursorPage(null);
      return;
    }
    const geometry = this.#geometry(page.pageNumber - 1);
    const rect = page.selectionLayer.getBoundingClientRect();
    let over = false;
    if (geometry && rect.width > 0 && rect.height > 0) {
      const { width, height } = geometry.layout;
      over = isOverText(
        geometry,
        ((e.clientX - rect.left) / rect.width) * width,
        ((e.clientY - rect.top) / rect.height) * height,
      );
    }
    this.#setCursorPage(over ? page : null);
  };

  #setCursorPage(page: PageView | null) {
    if (this.#cursorPage === page) return;
    this.#cursorPage?.rotateInner.classList.remove("over-text");
    page?.rotateInner.classList.add("over-text");
    this.#cursorPage = page;
  }

  // ==========================================================================
  // Keyboard and clipboard
  // ==========================================================================

  #onKeyDown = (e: KeyboardEvent) => {
    if (activeManager !== this) return;
    if (isEditable(e.target as Element) || isEditable(document.activeElement)) {
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
      if (!this.#host.canSelect()) return;
      e.preventDefault();
      this.selectAll();
    } else if (e.key === "Escape" && this.hasSelection()) {
      this.clearSelection();
    }
  };

  /**
   * The menu reads the selection while `contextmenu` is dispatched (after
   * the press on macOS, after the release elsewhere): spans go back to
   * taking no pointer events once it has.
   */
  #onContextMenu = () => {
    if (!this.#host.getScroller().classList.contains("context-hit")) return;
    clearTimeout(this.#contextHitTimer);
    this.#contextHitTimer = window.setTimeout(() => this.#endContextHit(), 0);
  };

  #endContextHit() {
    clearTimeout(this.#contextHitTimer);
    this.#contextHitTimer = 0;
    this.#host.getScroller()?.classList.remove("context-hit");
  }

  #onCopy = (e: ClipboardEvent) => {
    if (!this.hasSelection() || !this.#mirrored) return;
    if (isEditable(document.activeElement)) return;
    e.clipboardData?.setData("text/plain", this.getSelectedText());
    e.preventDefault();
  };
}
