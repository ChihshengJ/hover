/**
 * The DOM mirror of a page's text: one transparent span per selection line,
 * so that the browser and the OS have something to read the selection from
 * (screen readers, the context menu's Copy, Look Up, translation).
 *
 * The mirror takes no part in selecting: its spans get no pointer events,
 * and `TextSelectionManager` writes the native selection onto them after
 * each gesture. The one exception is a right-click, which turns the spans'
 * pointer events on so that the browser finds the selection under the
 * pointer and offers its selection menu. Its geometry only needs to be
 * close: nothing else hit-tests against it.
 *
 * Positions are percentages of the page and font sizes scale with the
 * layer's `--text-scale`, so a zoom changes one property, not every span.
 *
 * See docs/text_selection.md.
 */

import type { PageGeometry } from "./char_geometry.js";

interface MirrorLine {
  node: Text;
  /** Char index of the first char in the span. */
  start: number;
  /** UTF-16 offset of each char of the span, plus the text's length. */
  offsets: number[];
}

export class TextMirror {
  readonly geometry: PageGeometry;
  #layer: HTMLElement;
  /** By line index; null for a line with no span. */
  #lines: Array<MirrorLine | null>;
  #lineByNode: Map<Node, MirrorLine>;

  private constructor(
    geometry: PageGeometry,
    layer: HTMLElement,
    lines: Array<MirrorLine | null>,
  ) {
    this.geometry = geometry;
    this.#layer = layer;
    this.#lines = lines;
    this.#lineByNode = new Map();
    for (const line of lines) if (line) this.#lineByNode.set(line.node, line);
  }

  /**
   * Build the mirror into `layer`, which must be empty, laid out, and sized
   * to the page at `scale` CSS px per point.
   */
  static build(
    layer: HTMLElement,
    geometry: PageGeometry,
    scale: number,
  ): TextMirror {
    const { chars, width, height } = geometry.layout;
    layer.style.setProperty("--text-scale", `${scale}`);

    const fragment = document.createDocumentFragment();
    const lines: Array<MirrorLine | null> = [];
    const spans: Array<{ span: HTMLSpanElement; width: number }> = [];

    for (const line of geometry.lines) {
      if (line.lastBoxed === -1) {
        lines.push(null);
        continue;
      }
      const offsets: number[] = [];
      let text = "";
      for (let i = line.start; i <= line.lastBoxed; i++) {
        offsets.push(text.length);
        text += chars[i];
      }
      offsets.push(text.length);

      const span = document.createElement("span");
      const node = document.createTextNode(text);
      span.appendChild(node);
      const bandHeight = line.bottom - line.top;
      span.style.left = `${(line.left / width) * 100}%`;
      span.style.top = `${(line.top / height) * 100}%`;
      span.style.fontSize = `calc(var(--text-scale) * ${bandHeight.toFixed(2)}px)`;
      fragment.appendChild(span);
      spans.push({ span, width: (line.right - line.left) * scale });
      lines.push({ node, start: line.start, offsets });
    }

    layer.appendChild(fragment);

    // One layout pass for all spans: read every width, then write.
    const measured = spans.map(({ span }) => span.offsetWidth);
    spans.forEach(({ span, width: target }, k) => {
      const ratio = measured[k] > 0 ? target / measured[k] : 1;
      if (ratio > 0.1 && ratio < 10 && Math.abs(ratio - 1) > 1e-3) {
        span.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }
    });

    return new TextMirror(geometry, layer, lines);
  }

  /**
   * The DOM point for a caret, or null for a page with no spans. A caret past
   * a span's last char (a trailing generated break) sits at its end; one on a
   * line with no span moves to the start of the next span, or failing that,
   * the end of the last.
   */
  point(caret: number): { node: Text; offset: number } | null {
    const { lineOf, layout } = this.geometry;
    if (layout.chars.length === 0) return null;
    const k = lineOf[Math.max(0, Math.min(caret, layout.chars.length - 1))];
    const line = this.#lines[k];
    if (line) {
      const i = Math.max(0, Math.min(caret - line.start, line.offsets.length - 1));
      return { node: line.node, offset: line.offsets[i] };
    }
    for (let j = k + 1; j < this.#lines.length; j++) {
      const next = this.#lines[j];
      if (next) return { node: next.node, offset: 0 };
    }
    return this.bounds()?.last ?? null;
  }

  /**
   * The caret at a DOM point, or null when the point is not in this mirror.
   * The inverse of `point`: an offset inside a char (between the halves of a
   * surrogate pair) rounds up to the boundary after it. A point between spans
   * goes to the start of the next span, or the end of the last.
   */
  caretOf(node: Node, offset: number): number | null {
    const line = this.#lineByNode.get(node);
    if (line) {
      const i = line.offsets.findIndex((o) => o >= offset);
      return line.start + (i === -1 ? line.offsets.length - 1 : i);
    }
    if (!this.#layer.contains(node)) return null;
    const at = document.createRange();
    at.setStart(node, offset);
    const present = this.#lines.filter((l): l is MirrorLine => !!l);
    for (const next of present) {
      if (at.comparePoint(next.node, 0) >= 0) return next.start;
    }
    const last = present[present.length - 1];
    return last ? last.start + last.offsets.length - 1 : null;
  }

  /** The first and last DOM points the mirror holds, or null for no text. */
  bounds(): { first: { node: Text; offset: number }; last: { node: Text; offset: number } } | null {
    const present = this.#lines.filter((l): l is MirrorLine => !!l);
    if (present.length === 0) return null;
    const first = present[0];
    const last = present[present.length - 1];
    return {
      first: { node: first.node, offset: 0 },
      last: { node: last.node, offset: last.offsets[last.offsets.length - 1] },
    };
  }
}
