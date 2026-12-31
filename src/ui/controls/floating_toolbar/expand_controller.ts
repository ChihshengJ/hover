/**
 * Handles the fan-out/fan-in animation of the top and bottom toolbar halves,
 * plus the auto-collapse timer that closes the toolbar after a period of
 * inactivity when `autoCollapse` is enabled.
 *
 * The `wrapper.dataset.state` attribute is the single source of truth for
 * the current animation phase: "collapsed" | "expanding" | "expanded" |
 * "collapsing". Other modules (e.g. the tool-button tooltip) read this.
 */
export interface ExpandOptions {
  wrapper: HTMLElement;
  toolbarTop: HTMLElement;
  toolbarBottom: HTMLElement;
  /** Whether the toolbar re-collapses on its own after a pause. */
  autoCollapse: boolean;
}

/** Button scales, from the one next to the ball outward. */
const BUTTON_SCALES = [1.05, 0.88, 0.71];
/** Gap between neighbouring buttons' circles, px. */
const BUTTON_GAP = 7;
/** Gap between the ball's circle and the first button's, px. */
const BALL_GAP = 15;
/**
 * From the ball's circle to the toolbar's ball side, px: the ball's 35px
 * radius sits 5px inside its 80px .goo-container, and .floating-toolbar-top
 * and -bottom sit 10px outside that.
 */
const BALL_TO_TOOLBAR = 15;

export class ExpandController {
  wrapper: ExpandOptions["wrapper"];
  toolbarTop: ExpandOptions["toolbarTop"];
  toolbarBottom: ExpandOptions["toolbarBottom"];
  autoCollapse: boolean;
  isExpanded: boolean;
  expandTimer: ReturnType<typeof setTimeout> | null;

  COLLAPSE_DELAY = 7000;

  constructor({
    wrapper,
    toolbarTop,
    toolbarBottom,
    autoCollapse,
  }: ExpandOptions) {
    this.wrapper = wrapper;
    this.toolbarTop = toolbarTop;
    this.toolbarBottom = toolbarBottom;
    this.autoCollapse = autoCollapse;

    this.isExpanded = false;
    this.expandTimer = null;
  }

  toggle() {
    if (this.isExpanded) this.collapse();
    else this.expand();
  }

  expand() {
    if (this.isExpanded) return;
    this.isExpanded = true;
    this.#animateButtons("expanding");

    setTimeout(() => {
      this.wrapper.dataset.state = "expanded";
    }, 300);

    this.startExpandTimer();
  }

  collapse() {
    if (!this.isExpanded || !this.autoCollapse) return;
    this.isExpanded = false;
    this.#animateButtons("collapsing");

    setTimeout(() => {
      this.wrapper.dataset.state = "collapsed";
    }, 300);
  }

  startExpandTimer() {
    if (!this.autoCollapse) return;
    this.cancelExpandTimer();
    this.expandTimer = setTimeout(() => {
      this.collapse();
    }, this.COLLAPSE_DELAY);
  }

  cancelExpandTimer() {
    if (this.expandTimer) {
      clearTimeout(this.expandTimer);
      this.expandTimer = null;
    }
  }

  setAutoCollapse(enabled: boolean) {
    this.autoCollapse = enabled;
    if (enabled) {
      if (this.isExpanded) {
        this.startExpandTimer();
      }
    } else {
      this.cancelExpandTimer();
    }
  }

  #animateButtons(state: "expanding" | "collapsing") {
    const collapsing = state === "collapsing";
    this.#fan(this.toolbarTop, -1, collapsing);
    this.#fan(this.toolbarBottom, 1, collapsing);
    this.wrapper.dataset.state = state;
  }

  /**
   * Lay one half's buttons out from the ball: each a size smaller than the
   * last, with the same gap between every pair. The flex layout only stacks
   * them; --btn-y moves each one, in screen px, from its box to where its
   * scaled circle belongs (see .tool-btn's transform).
   *
   * @param direction -1 for the half above the ball, 1 for the one below.
   * @param collapsing Stagger outermost-first instead of innermost-first.
   */
  #fan(toolbar: HTMLElement, direction: 1 | -1, collapsing: boolean) {
    // The flex order puts the first DOM child next to the ball in both halves.
    const buttons = [...toolbar.querySelectorAll<HTMLElement>(".tool-btn")];
    let edge = BALL_GAP - BALL_TO_TOOLBAR; // where the next circle starts, px from the toolbar's ball side
    buttons.forEach((btn, i) => {
      const scale = BUTTON_SCALES[i] ?? BUTTON_SCALES[BUTTON_SCALES.length - 1];
      const half = btn.offsetHeight / 2;
      // The box's centre, px from the toolbar's ball side, before transforms.
      const boxCentre =
        direction === 1
          ? btn.offsetTop + half
          : toolbar.offsetHeight - btn.offsetTop - half;
      const r = half * scale;
      const shift = edge + r - boxCentre;
      edge += 2 * r + BUTTON_GAP;

      const order = collapsing ? buttons.length - 1 - i : i;
      btn.style.setProperty("--btn-delay", `${order * 60}ms`);
      btn.style.setProperty("--btn-scale", String(scale));
      btn.style.setProperty("--btn-y", `${direction * shift}px`);
    });
  }
}
