import { getSharedCitationPopup } from "../controls/citation_popup.js";
import { navigateTab } from "../../platform/pdf_handler.js";
import type { SplitWindowManager } from "../../viewer/window_manager.js";
import type { FileMenu } from "../controls/file_menu.js";
import type { FloatingToolbar } from "../controls/floating_toolbar/index.js";

/**
 * Onboarding Walkthrough for Hover PDF Viewer
 *
 * @typedef {SplitWindowManager} SplitWindowManager
 * @typedef {FloatingToolbar} FloatingToolbar
 * @typedef {FileMenu} FileMenu
 */

export interface SpotlightConfig {
  /** X coordinate (left edge) */
  x: number;
  /** Y coordinate (top edge) */
  y: number;
  /** Width of spotlight area */
  width: number;
  /** Height of spotlight area */
  height: number;
  /** Border radius for rounded corners; defaults to 8. */
  borderRadius?: number;
}

export interface TooltipConfig {
  /** Main tooltip text */
  text: string;
  /** Secondary smaller text */
  subtext?: string;
  /** Position relative to spotlight; defaults to "bottom". */
  position?: "top" | "bottom" | "left" | "right" | "center";
  /** X offset from the default position; defaults to 0. */
  offsetX?: number;
  /** =0] - Y offset from default position */
  offsetY?: number;
  /** =false] - Show a "Next" button */
  showNextButton?: boolean;
  /** =true] - Show skip button */
  showSkipButton?: boolean;
  /** ='Next'] - Custom text for next button */
  nextButtonText?: string;
}

export interface StepConfig {
  /** Unique step identifier */
  id: string;
  /** Step type: 'message' | 'highlight' | 'action' | 'interactive' */
  type: string;
  /** Spotlight configuration (null for full overlay or no overlay) */
  spotlight?: SpotlightConfig;
  /** Tooltip configuration */
  tooltip: TooltipConfig;
  /** Event/state to wait for before auto-advancing */
  waitFor?: string;
  /** Callback when entering this step */
  onEnter?: Function;
  /** Callback when exiting this step */
  onExit?: Function;
  /** Auto-advance after delay (ms) */
  autoAdvanceDelay?: number;
  /** =false] - If true, hide the overlay for this step */
  noOverlay?: boolean;
}

const STORAGE_KEY = "hover_onboarding_completed";
const INTENDED_URL_KEY = "hover_onboarding_intended_url";
const DEFAULT_PAPER_URL = "https://arxiv.org/pdf/2501.19393";

export class OnboardingWalkthrough {
  wm: SplitWindowManager;
  fileMenu: FileMenu;
  toolbar: FloatingToolbar | null;
  currentStepIndex: number;
  isActive: boolean;
  steps: StepConfig[];
  overlayContainer: HTMLDivElement | null;
  spotlight: HTMLDivElement | null;
  fullOverlay: HTMLDivElement | null;
  tooltip: HTMLDivElement | null;
  skipButton: HTMLButtonElement | null;
  indicatorContainer: HTMLDivElement | null;
  activeListeners: Map<any, any>;
  autoAdvanceTimer: ReturnType<typeof setTimeout> | null;

  /**
   * @param wm Window manager instance
   * @param fileMenu File menu instance
   */
  constructor(wm: SplitWindowManager, fileMenu: FileMenu) {
    this.wm = wm;

    this.fileMenu = fileMenu;

    this.toolbar = wm.toolbar;

    this.currentStepIndex = -1;

    this.isActive = false;

    this.steps = this.#defineSteps();

    // DOM Elements
    this.overlayContainer = null;

    this.spotlight = null;

    this.fullOverlay = null;

    this.tooltip = null;

    this.skipButton = null;

    this.indicatorContainer = null;

    // State tracking
    this.activeListeners = new Map();

    this.autoAdvanceTimer = null;

    /** @type {HTMLElement[]} */
    this.#toolLabels = [];

    /** @type {HTMLElement|null} */
    this.#circleIndicator = null;

    /** @type {MutationObserver|null} */
    this.#mutationObserver = null;

    // Bound methods for event listeners
    this.#boundHandlers = {
      onResize: this.#handleResize.bind(this),
      onKeyDown: this.#handleKeyDown.bind(this),
    };
  }

  #boundHandlers: Record<string, any> = {};

  #toolLabels: HTMLElement[] = [];

  #circleIndicator: HTMLElement | null = null;

  #circleIndicatorFrame = 0;

  #popupSpotlightCleanup: Function | null = null;

  #mutationObserver: MutationObserver | null = null;

  #searchRangeFocusCleanup: Function | null = null;

  // Static Methods - Storage & First Launch Detection

  /**
   * Check if this is the first launch (onboarding not yet completed)
   */
  static async isFirstLaunch(): Promise<boolean> {
    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.storage?.local) {
        // Fallback for development (use localStorage)
        const completed = localStorage.getItem(STORAGE_KEY);
        resolve(!completed);
        return;
      }

      chrome.storage.local.get([STORAGE_KEY], (result) => {
        if (chrome.runtime.lastError) {
          // Fallback to localStorage
          const completed = localStorage.getItem(STORAGE_KEY);
          resolve(!completed);
          return;
        }
        resolve(!result[STORAGE_KEY]);
      });
    });
  }

  /**
   * Mark onboarding as completed
   */
  static async markCompleted(): Promise<void> {
    return new Promise((resolve) => {
      // Always set localStorage as backup
      localStorage.setItem(STORAGE_KEY, "true");

      if (typeof chrome === "undefined" || !chrome.storage?.local) {
        resolve();
        return;
      }

      chrome.storage.local.set({ [STORAGE_KEY]: true }, () => {
        resolve();
      });
    });
  }

  /**
   * Reset onboarding state (for testing or re-showing tutorial)
   */
  static async reset(): Promise<void> {
    return new Promise((resolve) => {
      localStorage.removeItem(STORAGE_KEY);

      if (typeof chrome === "undefined" || !chrome.storage?.local) {
        resolve();
        return;
      }

      chrome.storage.local.remove([STORAGE_KEY], () => {
        resolve();
      });
    });
  }

  /**
   * Save the user's intended URL before forcing default paper
   */
  static saveIntendedUrl(url: string) {
    if (url && url !== DEFAULT_PAPER_URL) {
      sessionStorage.setItem(INTENDED_URL_KEY, url);
    }
  }

  /**
   * Get and clear the saved intended URL
   */
  static getAndClearIntendedUrl(): string | null {
    const url = sessionStorage.getItem(INTENDED_URL_KEY);
    sessionStorage.removeItem(INTENDED_URL_KEY);
    return url;
  }

  /**
   * Get the default paper URL for onboarding
   */
  static getDefaultPaperUrl(): string {
    return DEFAULT_PAPER_URL;
  }

  // Step Definitions

  /**
   * Define all onboarding steps
   */
  #defineSteps(): StepConfig[] {
    return [
      // Step 0: Welcome message (full overlay)
      {
        id: "welcome",
        type: "message",
        spotlight: null,
        tooltip: {
          text: "Hello, welcome to Hover!",
          subtext: "Let's take a quick tour of the core features",
          position: "center",
          showNextButton: true,
          nextButtonText: "Get Started",
        },
        onEnter: () => this.#onWelcomeEnter(),
        onExit: () => this.#onWelcomeExit(),
      },

      // Step 1: Progress bar highlight
      {
        id: "progress-bar",
        type: "highlight",
        spotlight: null,
        tooltip: {
          text: "This is the progress bar",
          subtext: "The ticks show the sections of this paper.",
          position: "right",
          showNextButton: true,
        },
        onEnter: () => this.#onProgressBarEnter(),
        onExit: () => this.#onProgressBarExit(),
      },

      // Step 2: File menu button highlight
      {
        id: "file-menu-button",
        type: "action",
        spotlight: null,
        tooltip: {
          text: "This is the file menu",
          subtext: "Click to open it",
          position: "top",
        },
        waitFor: "fileMenuOpened",
        onEnter: () => this.#onFileMenuButtonEnter(),
        onExit: () => this.#onFileMenuButtonExit(),
      },

      // Step 3: File menu expanded
      {
        id: "file-menu-expanded",
        type: "highlight",
        spotlight: null,
        tooltip: {
          text: "Access file management tools like import, print, save, and more",
          subtext: "You can also start this tutorial from here anytime",
          position: "top",
          showNextButton: true,
        },
        onEnter: () => this.#onFileMenuExpandedEnter(),
        onExit: () => this.#onFileMenuExpandedExit(),
      },

      // Step 4: Citation link highlight
      {
        id: "citation-link",
        type: "action",
        spotlight: null,
        tooltip: {
          text: "Hover over citation links",
          subtext: "Try hovering on this citation",
          position: "top",
        },
        waitFor: "citationPopupShown",
        onEnter: () => this.#onCitationLinkEnter(),
        onExit: () => this.#onCitationLinkExit(),
      },

      // Step 5: Citation popup - reference tab
      {
        id: "citation-reference",
        type: "action",
        spotlight: null,
        tooltip: {
          text: "The extracted reference appears here",
          subtext:
            "Click the Abstract button to see the abstract from Google Scholar",
          position: "left",
        },
        waitFor: "abstractTabClicked",
        onEnter: () => this.#onCitationReferenceEnter(),
        onExit: () => this.#onCitationReferenceExit(),
      },

      // Step 6: Citation popup - abstract tab
      {
        id: "citation-abstract",
        type: "highlight",
        spotlight: null,
        tooltip: {
          text: "Google Scholar abstract loaded",
          subtext:
            "Now you can preview paper abstracts without leaving the paper",
          position: "left",
          showNextButton: true,
        },
        onEnter: () => this.#onCitationAbstractEnter(),
        onExit: () => this.#onCitationAbstractExit(),
      },

      // Step 7: Floating ball - vertical drag instruction
      {
        id: "ball-vertical-drag",
        type: "action",
        spotlight: null,
        tooltip: {
          text: "This is the navigation ball",
          subtext: "Drag it vertically to scroll the document",
          position: "left",
        },
        waitFor: "ballDraggedVertically",
        autoAdvanceDelay: 10000,
        onEnter: () => this.#onBallVerticalDragEnter(),
        onExit: () => this.#onBallVerticalDragExit(),
      },

      // Step 8: Jump indicators
      {
        id: "jump-indicators",
        type: "highlight",
        spotlight: null,
        tooltip: {
          text: "Drag the ball to the bottom arrow",
          subtext:
            "These two arrows help you jump to the top and bottom quickly",
          position: "left",
          showNextButton: true,
        },
        onEnter: () => this.#onJumpIndicatorsEnter(),
        onExit: () => this.#onJumpIndicatorsExit(),
      },

      // Step 9: Drag ball left to open outline (NO OVERLAY from here)
      {
        id: "ball-drag-left",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "Drag the ball to the left",
          subtext: "This opens the paper outline",
          position: "left",
        },
        waitFor: "outlineOpened",
        onEnter: () => this.#onBallDragLeftEnter(),
        onExit: () => this.#onBallDragLeftExit(),
      },

      // Step 10: Outline explanation with pin indicator
      {
        id: "outline-explanation",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "Hover over the sections and click an arrow to pin the expansion",
          subtext:
            "This is the outline of the paper, you can also use it for quick navigation",
          position: "right",
        },
        waitFor: "outlinePinClicked",
        onEnter: () => this.#onOutlineExplanationEnter(),
        onExit: () => this.#onOutlineExplanationExit(),
      },

      // Step 11: Drag ball right to close outline
      {
        id: "ball-drag-right",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "Now let's drag the ball to the right",
          subtext: "This closes the outline",
          position: "left",
        },
        waitFor: "outlineClosed",
        onEnter: () => this.#onBallDragRightEnter(),
        onExit: () => this.#onBallDragRightExit(),
      },

      // Step 12: Double-click ball
      {
        id: "ball-double-click",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "Double click the ball",
          subtext: "Press the jump button to go to the top",
          position: "top",
        },
        waitFor: "ballDoubleClicked",
        onEnter: () => this.#onBallDoubleClickEnter(),
        onExit: () => this.#onBallDoubleClickExit(),
      },

      // Step 13: Right-click ball to expand tools
      {
        id: "ball-expand-tools",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "Right-click the ball",
          subtext: "This expands the tool buttons",
          position: "left",
        },
        waitFor: "toolsExpanded",
        onEnter: () => this.#onBallExpandToolsEnter(),
        onExit: () => this.#onBallExpandToolsExit(),
      },

      // Step 14: Tool buttons explanation (all at once)
      {
        id: "tool-buttons",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "Tool Buttons",
          subtext: "Click the split button to try split mode",
          position: "left",
        },
        waitFor: "splitModeEntered",
        onEnter: () => this.#onToolButtonsEnter(),
        onExit: () => this.#onToolButtonsExit(),
      },

      // Step 15: Exit split mode
      {
        id: "exit-split-mode",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "You're now in split mode!",
          subtext:
            "Expand the toolbar (right click the ball) and click the split button again to exit",
          position: "left",
        },
        waitFor: "splitModeExited",
        onEnter: () => this.#onExitSplitModeEnter(),
        onExit: () => this.#onExitSplitModeExit(),
      },

      // Step 16: Open search mode
      {
        id: "open-search",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: this.#isMac() ? "Press ⌘F" : "Press Ctrl+F",
          subtext: "This opens the search bar, try to type some words in it",
          position: "bottom",
        },
        waitFor: "searchOpened",
        onEnter: () => this.#onOpenSearchEnter(),
        onExit: () => this.#onOpenSearchExit(),
      },

      // Step 17: Search range explanation
      {
        id: "search-range",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "Search Range",
          subtext:
            'Use these fields to limit search. Try "+2" in the "to" field for next 2 pages.',
          position: "top",
          showNextButton: true,
        },
        onEnter: () => this.#onSearchRangeEnter(),
        onExit: () => this.#onSearchRangeExit(),
      },

      //step 18: Close search
      {
        id: "close-search",
        type: "interactive",
        spotlight: null,
        noOverlay: true,
        tooltip: {
          text: "Press ESC to quit search mode",
          subtext: "This is the last step of the tutorial.",
          position: "top",
        },
        waitFor: "searchClosed",
        onEnter: () => this.#onCloseSearchEnter(),
        onExit: () => this.#onCloseSearchExit(),
      },

      // Step 19: Finale - thank you message
      {
        id: "finale",
        type: "message",
        spotlight: null,
        noOverlay: false,
        tooltip: {
          text: "Thank you for choosing Hover",
          subtext: "Hope it helps you enjoy reading papers more.",
          position: "center",
          showNextButton: true,
          nextButtonText: "Start Reading",
          showSkipButton: false,
        },
        onEnter: () => this.#onFinaleEnter(),
        onExit: () => this.#onFinaleExit(),
      },
    ];
  }

  // Public API

  /**
   * Start the onboarding walkthrough
   */
  async start(): Promise<void> {
    if (this.isActive) return;

    this.isActive = true;
    this.currentStepIndex = -1;
    // Steps cache the spotlight they measured; a rerun must measure afresh.
    this.steps = this.#defineSteps();

    this.#createDOM();
    this.#attachGlobalListeners();

    await this.#goToStep(0);
  }

  /**
   * Skip/end the onboarding
   */
  async skip(): Promise<void> {
    await this.#cleanup();
    await OnboardingWalkthrough.markCompleted();
    this.#handlePostOnboarding();
  }

  /**
   * Advance to the next step
   */
  async nextStep(): Promise<void> {
    if (!this.isActive) return;

    const nextIndex = this.currentStepIndex + 1;
    if (nextIndex >= this.steps.length) {
      await this.#complete();
    } else {
      await this.#goToStep(nextIndex);
    }
  }

  /**
   * Set custom spotlight coordinates for a specific step
   */
  setStepSpotlight(stepId: string, config: SpotlightConfig) {
    const step = this.steps.find((s) => s.id === stepId);
    if (step) {
      step.spotlight = config;
    }
  }

  /**
   * Create all DOM elements for the onboarding UI
   */
  #createDOM() {
    // Container for all onboarding elements
    this.overlayContainer = document.createElement("div");
    this.overlayContainer.className = "onboarding-container";
    this.overlayContainer.style.cssText =
      "position:fixed;inset:0;z-index:10000;pointer-events:none;";

    // Full overlay (for message steps)
    this.#createFullOverlay();

    // Spotlight (for highlight/action steps)
    this.#createSpotlight();

    // Tooltip
    this.#createTooltip();

    // Skip button
    this.#createSkipButton();

    // Indicator container
    this.indicatorContainer = document.createElement("div");
    this.indicatorContainer.className = "onboarding-indicators";
    this.overlayContainer.appendChild(this.indicatorContainer);

    document.body.appendChild(this.overlayContainer);
  }

  /**
   * Create the full overlay for message steps
   */
  #createFullOverlay() {
    this.fullOverlay = document.createElement("div");
    this.fullOverlay.className = "onboarding-full-overlay";
    this.overlayContainer.appendChild(this.fullOverlay);
  }

  /**
   * Create the spotlight element
   */
  #createSpotlight() {
    this.spotlight = document.createElement("div");
    this.spotlight.className = "onboarding-spotlight";
    this.overlayContainer.appendChild(this.spotlight);
  }

  /**
   * Create the tooltip element
   */
  #createTooltip() {
    this.tooltip = document.createElement("div");
    this.tooltip.className = "onboarding-tooltip";
    this.tooltip.innerHTML = `
      <p class="onboarding-tooltip-text"></p>
      <p class="onboarding-tooltip-subtext"></p>
      <div class="onboarding-tooltip-buttons"></div>
    `;
    this.overlayContainer.appendChild(this.tooltip);
  }

  /**
   * Create the skip button
   */
  #createSkipButton() {
    this.skipButton = document.createElement("button");
    this.skipButton.className = "onboarding-skip-btn";
    this.skipButton.textContent = "Skip Tutorial";
    this.skipButton.addEventListener("click", () => this.skip());
    this.overlayContainer.appendChild(this.skipButton);
  }

  // Step Navigation

  /**
   * Navigate to a specific step
   */
  async #goToStep(index: number) {
    // Exit current step
    const currentStep = this.steps[this.currentStepIndex];
    if (currentStep) {
      if (currentStep.waitFor) {
        this.#removeWaitForListener(currentStep.waitFor);
      }
      if (currentStep.onExit) {
        await currentStep.onExit();
      }
    }

    // Clear timers
    if (this.autoAdvanceTimer) {
      clearTimeout(this.autoAdvanceTimer);
      this.autoAdvanceTimer = null;
    }

    // this.tooltip.classList.remove("visible");

    // Update index
    this.currentStepIndex = index;
    const step = this.steps[index];

    // Handle overlay visibility
    // A spotlight step whose target is measured in onEnter keeps the previous
    // spotlight up until then, so it slides to the new target. Falling back to
    // the full overlay in between made the spotlight collapse and re-expand,
    // and the overlay swallowed the pointer, firing mouseleave on whatever was
    // under it (the citation popup closed itself that way).
    if (step.noOverlay) {
      this.#hideOverlay();
    } else if (step.type === "message") {
      this.#showFullOverlay();
    } else if (step.spotlight) {
      this.#showSpotlightOverlay(step.spotlight);
    }

    // Update tooltip content and position (will show if spotlight is available)
    this.#updateTooltip(step.tooltip, step.spotlight, step.noOverlay);

    if (step.tooltip.showSkipButton === false) {
      this.skipButton.classList.remove("visible");
    } else {
      this.skipButton.classList.add("visible");
    }

    if (step.waitFor) {
      this.#setupWaitForListener(step.waitFor);
    }

    // Setup auto-advance timer
    if (step.autoAdvanceDelay) {
      this.autoAdvanceTimer = setTimeout(() => {
        this.nextStep();
      }, step.autoAdvanceDelay);
    }

    // Call onEnter - this may position and show the tooltip if spotlight was null
    if (step.onEnter) {
      await step.onEnter();
    }
  }

  /**
   * Complete the onboarding
   */
  async #complete() {
    const currentStep = this.steps[this.currentStepIndex];
    if (currentStep?.onExit) {
      await currentStep.onExit();
    }

    await this.#cleanup();
    await OnboardingWalkthrough.markCompleted();
    this.#handlePostOnboarding();
  }

  /**
   * Handle post-onboarding (reload with intended URL if exists)
   */
  #handlePostOnboarding() {
    const intendedUrl = OnboardingWalkthrough.getAndClearIntendedUrl();
    if (intendedUrl) {
      // Match any extension origin — chrome-extension:, moz-extension:
      // (Firefox), and safari-web-extension: all end in "-extension:".
      // Gating only on "chrome-extension:" sent Firefox down the dev-mode
      // branch below, which reloads with ?file= (the viewer only reads ?url=
      // in the extension), leaving it on the empty "open local PDF" page.
      if (window.location.protocol.endsWith("-extension:")) {
        // In extension context, navigate to the original PDF URL.
        // The extension's interception (or Chrome's PDF handler) will kick
        // in and reload the viewer with the correct PDF data.
        navigateTab(intendedUrl);
      } else {
        // Dev mode â€" use the ?file= parameter
        window.location.href =
          window.location.pathname + "?file=" + encodeURIComponent(intendedUrl);
      }
    }
  }

  /**
   * Cleanup all onboarding elements
   */
  async #cleanup() {
    this.isActive = false;

    // Clear timers
    if (this.autoAdvanceTimer) {
      clearTimeout(this.autoAdvanceTimer);
      this.autoAdvanceTimer = null;
    }

    // Remove listeners
    this.#removeGlobalListeners();
    this.activeListeners.forEach((_, key) => {
      this.#removeWaitForListener(key);
    });

    this.#releaseCitationPopup();
    this.#removeCircleIndicator();

    // Remove mutation observer
    if (this.#mutationObserver) {
      this.#mutationObserver.disconnect();
      this.#mutationObserver = null;
    }

    // Animate out
    this.fullOverlay?.classList.remove("visible");
    this.spotlight?.classList.remove("visible");
    this.tooltip?.classList.remove("visible");
    this.skipButton?.classList.remove("visible");

    // Remove DOM after animation
    await new Promise((resolve) => setTimeout(resolve, 400));
    this.overlayContainer?.remove();
  }

  // Overlay Control

  /**
   * Show full overlay (no spotlight)
   */
  #showFullOverlay() {
    this.spotlight.classList.remove("visible");
    this.fullOverlay.classList.add("visible");
    this.overlayContainer.style.pointerEvents = "auto";
  }

  /**
   * Show spotlight overlay
   */
  #showSpotlightOverlay(config: SpotlightConfig) {
    this.fullOverlay.classList.remove("visible");
    this.#updateSpotlight(config);
    this.spotlight.classList.add("visible");
    this.spotlight.style.pointerEvents = "none";
    // Allow clicks to pass through to elements below the spotlight
    this.overlayContainer.style.pointerEvents = "none";
  }

  /**
   * Hide all overlays (for interactive steps)
   */
  #hideOverlay() {
    this.fullOverlay.classList.remove("visible");
    this.spotlight.classList.remove("visible");
    this.overlayContainer.style.pointerEvents = "none";
  }

  /**
   * Update spotlight position and size
   */
  #updateSpotlight(config: SpotlightConfig) {
    if (!config) return;

    const padding = 8;
    this.spotlight.style.left = `${config.x - padding}px`;
    this.spotlight.style.top = `${config.y - padding}px`;
    this.spotlight.style.width = `${config.width + padding * 2}px`;
    this.spotlight.style.height = `${config.height + padding * 2}px`;
    this.spotlight.style.borderRadius = `${config.borderRadius || 8}px`;
  }

  /**
   * Get spotlight config from an element
   * @param padding =0]
   */
  #getSpotlightFromElement(
    element: HTMLElement,
    padding: number = 0,
  ): SpotlightConfig {
    return this.#getSpotlightFromRect(element.getBoundingClientRect(), padding);
  }

  /**
   * Get spotlight config from a viewport rect
   * @param padding =0]
   */
  #getSpotlightFromRect(rect: DOMRect, padding: number = 0): SpotlightConfig {
    return {
      x: rect.left - padding,
      y: rect.top - padding,
      width: rect.width + padding * 2,
      height: rect.height + padding * 2,
      borderRadius: 8,
    };
  }

  /**
   * Viewport rect of `el` with its own transform ignored, i.e. where it will
   * sit once a scale/slide-in animation finishes. Assumes the offset parent
   * itself is not transformed.
   */
  #getUntransformedRect(el: HTMLElement): DOMRect {
    const parent = el.offsetParent as HTMLElement | null;
    let x = el.offsetLeft;
    let y = el.offsetTop;
    if (parent && parent !== document.body) {
      const p = parent.getBoundingClientRect();
      x += p.left + parent.clientLeft - parent.scrollLeft;
      y += p.top + parent.clientTop - parent.scrollTop;
    } else {
      x -= window.scrollX;
      y -= window.scrollY;
    }
    return new DOMRect(x, y, el.offsetWidth, el.offsetHeight);
  }

  /**
   * Resolve once `el` has held still for `frames` consecutive frames (a smooth
   * scroll or slide has finished), or after `timeout` ms regardless.
   */
  #waitForSettle(
    el: Element,
    frames: number = 6,
    timeout: number = 1500,
  ): Promise<void> {
    return new Promise((resolve) => {
      const deadline = performance.now() + timeout;
      let last = el.getBoundingClientRect();
      let still = 0;
      const tick = () => {
        const rect = el.getBoundingClientRect();
        const moved =
          rect.left !== last.left ||
          rect.top !== last.top ||
          rect.width !== last.width ||
          rect.height !== last.height;
        still = moved ? 0 : still + 1;
        last = rect;
        if (still >= frames || performance.now() >= deadline) {
          resolve();
        } else {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    });
  }

  /**
   * Whether the walkthrough is still on `stepIndex` (after an await)
   */
  #isOnStep(stepIndex: number): boolean {
    return this.isActive && this.currentStepIndex === stepIndex;
  }

  // Tooltip Management

  /**
   * Update tooltip content and position
   */
  #updateTooltip(
    config: TooltipConfig,
    spotlightConfig: SpotlightConfig | null,
    isFloating: boolean = false,
  ) {
    // Update content
    const textEl = this.tooltip.querySelector(".onboarding-tooltip-text");
    const subtextEl = this.tooltip.querySelector(
      ".onboarding-tooltip-subtext",
    ) as HTMLElement;
    const buttonsEl = this.tooltip.querySelector(".onboarding-tooltip-buttons");

    textEl.textContent = config.text;
    subtextEl.textContent = config.subtext || "";
    subtextEl.style.display = config.subtext ? "block" : "none";

    // Update buttons
    buttonsEl.innerHTML = "";
    if (config.showNextButton) {
      const nextBtn = document.createElement("button");
      nextBtn.className = "onboarding-btn-primary";
      nextBtn.textContent = config.nextButtonText || "Next";
      nextBtn.addEventListener("click", () => this.nextStep());
      buttonsEl.appendChild(nextBtn);
    }

    // Update classes
    this.tooltip.classList.toggle("floating", isFloating);
    this.tooltip.classList.toggle("centered", config.position === "center");

    // If no spotlight config and not centered, onEnter will handle positioning and visibility
    if (!spotlightConfig && config.position !== "center") {
      return;
    }

    // Position the tooltip
    if (config.position === "center") {
      this.tooltip.style.left = "50%";
      this.tooltip.style.top = "50%";
    } else {
      this.#positionTooltip(
        config.position,
        spotlightConfig,
        config.offsetX || 0,
        config.offsetY || 0,
      );
    }

    this.tooltip.classList.add("visible");
  }

  /**
   * Position tooltip relative to spotlight or element
   * @param position 'center' takes the default (bottom) arm
   */
  #positionTooltip(
    position: "top" | "bottom" | "left" | "right" | "center",
    spotlightConfig: SpotlightConfig | null,
    offsetX: number = 0,
    offsetY: number = 0,
  ) {
    // If no spotlight config provided, don't position - let onEnter handle it
    if (!spotlightConfig) {
      return;
    }

    // Layout size, not getBoundingClientRect: a hidden tooltip is scaled to
    // 0.95 and would measure short, landing it past the clamp once shown.
    const tooltipRect = {
      width: this.tooltip.offsetWidth,
      height: this.tooltip.offsetHeight,
    };
    const gap = 16;

    let x, y;

    const spotX = spotlightConfig.x;
    const spotY = spotlightConfig.y;
    const spotW = spotlightConfig.width;
    const spotH = spotlightConfig.height;

    switch (position) {
      case "top":
        x = spotX + spotW / 2 - tooltipRect.width / 2;
        y = spotY - tooltipRect.height - gap;
        break;
      case "bottom":
        x = spotX + spotW / 2 - tooltipRect.width / 2;
        y = spotY + spotH + gap;
        break;
      case "left":
        x = spotX - tooltipRect.width - gap;
        y = spotY + spotH / 2 - tooltipRect.height / 2;
        break;
      case "right":
        x = spotX + spotW + gap;
        y = spotY + spotH / 2 - tooltipRect.height / 2;
        break;
      default:
        x = spotX + spotW / 2 - tooltipRect.width / 2;
        y = spotY + spotH + gap;
    }

    // Centered above/below a target near a side of the viewport, the tooltip
    // would overhang it and get clamped flush against that side (the file
    // menu button in the corner). Line it up with the target's edge instead.
    if (position !== "left" && position !== "right") {
      if (x + tooltipRect.width > window.innerWidth - 16) {
        x = spotX + spotW - tooltipRect.width;
      } else if (x < 16) {
        x = spotX;
      }
    }

    // Apply offsets
    x += offsetX;
    y += offsetY;

    // Keep within viewport
    x = Math.max(16, Math.min(x, window.innerWidth - tooltipRect.width - 16));
    y = Math.max(16, Math.min(y, window.innerHeight - tooltipRect.height - 16));

    this.tooltip.style.left = `${x}px`;
    this.tooltip.style.top = `${y}px`;
  }

  // Event Listeners

  /**
   * Attach global event listeners
   */
  #attachGlobalListeners() {
    window.addEventListener("resize", this.#boundHandlers.onResize);
    document.addEventListener("keydown", this.#boundHandlers.onKeyDown);
  }

  /**
   * Remove global event listeners
   */
  #removeGlobalListeners() {
    window.removeEventListener("resize", this.#boundHandlers.onResize);
    document.removeEventListener("keydown", this.#boundHandlers.onKeyDown);
  }

  /**
   * Handle resize
   */
  #handleResize() {
    const step = this.steps[this.currentStepIndex];
    if (step?.spotlight) {
      this.#updateSpotlight(step.spotlight);
    }
    if (step?.tooltip) {
      this.#positionTooltip(
        step.tooltip.position,
        step.spotlight,
        step.tooltip.offsetX || 0,
        step.tooltip.offsetY || 0,
      );
    }
  }

  /**
   * Handle keydown (but NOT ESC - that's for search)
   */
  #handleKeyDown(e: KeyboardEvent) {
    // Enter to advance if next button is shown
    if (e.key === "Enter") {
      const step = this.steps[this.currentStepIndex];
      if (step?.tooltip.showNextButton) {
        e.preventDefault();
        this.nextStep();
      }
    }
  }

  /**
   * Setup listener for waitFor event
   */
  #setupWaitForListener(eventName: string) {
    const advance = () => this.nextStep();

    switch (eventName) {
      case "fileMenuOpened": {
        // Watch for file menu open state
        const checkOpen = () => {
          if (this.fileMenu.isOpen) {
            advance();
          }
        };
        const observer = new MutationObserver(() => checkOpen());
        observer.observe(this.fileMenu.container, {
          attributes: true,
          attributeFilter: ["class"],
        });
        this.activeListeners.set(eventName, () => observer.disconnect());
        break;
      }

      case "citationPopupShown": {
        // Watch for citation popup
        const observer = new MutationObserver((mutations) => {
          const popup = document.querySelector(
            ".citation-popup",
          ) as HTMLElement;
          if (
            popup &&
            popup.style.display !== "none" &&
            popup.style.opacity !== "0"
          ) {
            advance();
          }
        });
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
        });
        this.activeListeners.set(eventName, () => observer.disconnect());
        break;
      }

      case "abstractTabClicked": {
        // Watch for abstract tab click
        // Only the popup's own tab: a textContent match also fired on the
        // paper's "Abstract" heading, and that click closed the popup.
        const handler = (e: Event) => {
          if (
            (e.target as Element).closest(
              '.citation-popup [data-tab="abstract"]',
            )
          ) {
            document.removeEventListener("click", handler, true);
            // Small delay to let abstract load
            setTimeout(advance, 500);
          }
        };
        document.addEventListener("click", handler, true);
        this.activeListeners.set(eventName, () =>
          document.removeEventListener("click", handler, true),
        );
        break;
      }

      case "ballDraggedVertically": {
        // Watch for ball drag
        let hasDragged = false;
        const mousedownHandler = () => {
          const moveHandler = () => {
            if (
              this.toolbar.isDragging &&
              this.toolbar.dragMode === "vertical" &&
              !hasDragged
            ) {
              hasDragged = true;
              document.removeEventListener("pointermove", moveHandler);
              advance();
            }
          };
          document.addEventListener("pointermove", moveHandler);

          const mouseupHandler = () => {
            document.removeEventListener("poinermove", moveHandler);
            document.removeEventListener("pointerup", mouseupHandler);
          };
          document.addEventListener("pointerup", mouseupHandler);
        };

        this.toolbar.ball.addEventListener("pointerdown", mousedownHandler);
        this.activeListeners.set(eventName, () => {
          this.toolbar.ball.removeEventListener(
            "pointerdown",
            mousedownHandler,
          );
        });
        break;
      }

      case "outlineOpened": {
        // Watch for navigation tree visibility
        const check = () => {
          if (
            this.toolbar.isTreeOpen ||
            this.toolbar.navigationTree?.isVisible
          ) {
            clearInterval(interval);
            advance();
          }
        };
        const interval = setInterval(check, 100);
        this.activeListeners.set(eventName, () => clearInterval(interval));
        break;
      }

      case "outlinePinClicked": {
        // Watch for pin/arrow click in outline
        const handler = (e: Event) => {
          if (
            (e.target as Element).closest(".nav-tree-toggle") ||
            (e.target as Element).closest(".tree-toggle") ||
            (e.target as Element).closest(".nav-node-toggle") ||
            (e.target as Element).tagName === "svg" ||
            (e.target as Element).closest("svg")
          ) {
            document.removeEventListener("click", handler, true);
            advance();
          }
        };
        document.addEventListener("click", handler, true);
        this.activeListeners.set(eventName, () =>
          document.removeEventListener("click", handler, true),
        );
        break;
      }

      case "outlineClosed": {
        // Watch for tree close - start checking after brief delay
        let started = false;
        const startCheck = () => {
          if (started) return;
          started = true;

          const check = () => {
            if (
              !this.toolbar.isTreeOpen &&
              !this.toolbar.navigationTree?.isVisible
            ) {
              clearInterval(interval);
              advance();
            }
          };
          const interval = setInterval(check, 100);
          this.activeListeners.set(eventName, () => clearInterval(interval));
        };

        setTimeout(startCheck, 500);
        break;
      }

      case "ballDoubleClicked": {
        // Watch for double-click on ball
        const handler = () => {
          this.toolbar.jumpPopup.topBtn.removeEventListener("click", handler);
          advance();
        };
        this.toolbar.jumpPopup.topBtn.addEventListener("click", handler);
        this.activeListeners.set(eventName, () =>
          this.toolbar.jumpPopup.topBtn.removeEventListener("click", handler),
        );
        break;
      }

      case "toolsExpanded": {
        // Watch for toolbar expansion
        const check = () => {
          if (this.toolbar.isExpanded) {
            clearInterval(interval);
            advance();
          }
        };
        const interval = setInterval(check, 100);
        this.activeListeners.set(eventName, () => clearInterval(interval));
        break;
      }

      case "splitModeEntered": {
        // Watch for split mode
        const check = () => {
          if (this.wm.isSplit) {
            clearInterval(interval);
            advance();
          }
        };
        const interval = setInterval(check, 100);
        this.activeListeners.set(eventName, () => clearInterval(interval));
        break;
      }

      case "splitModeExited": {
        // Watch for split mode exit - start after brief delay
        let started = false;
        const startCheck = () => {
          if (started) return;
          started = true;

          const check = () => {
            if (!this.wm.isSplit) {
              clearInterval(interval);
              advance();
            }
          };
          const interval = setInterval(check, 100);
          this.activeListeners.set(eventName, () => clearInterval(interval));
        };

        setTimeout(startCheck, 300);
        break;
      }

      case "searchOpened": {
        // Watch for search bar
        const check = () => {
          const searchBar = document.querySelector(".search-bar.visible");
          if (searchBar) {
            clearInterval(interval);
            advance();
          }
        };
        const interval = setInterval(check, 100);
        this.activeListeners.set(eventName, () => clearInterval(interval));
        break;
      }

      case "searchClosed": {
        // Watch for search bar close - start after delay
        let started = false;
        const startCheck = () => {
          if (started) return;
          started = true;

          const check = () => {
            const searchBar = document.querySelector(".search-bar.visible");
            if (!searchBar) {
              clearInterval(interval);
              advance();
            }
          };
          const interval = setInterval(check, 100);
          this.activeListeners.set(eventName, () => clearInterval(interval));
        };

        setTimeout(startCheck, 500);
        break;
      }
    }
  }

  /**
   * Remove waitFor listener
   */
  #removeWaitForListener(eventName: string) {
    const cleanup = this.activeListeners.get(eventName);
    if (cleanup) {
      cleanup();
      this.activeListeners.delete(eventName);
    }
  }

  // Indicator Helpers

  /**
   * Show a pulsing circle indicator on an element
   */
  #showCircleIndicator(element: HTMLElement): HTMLElement {
    this.#removeCircleIndicator();

    const indicator = document.createElement("div");
    indicator.className = "onboarding-indicator onboarding-circle-indicator";

    this.indicatorContainer.appendChild(indicator);
    this.#circleIndicator = indicator;

    // Center on the element using the indicator's real size, and keep
    // following it: the ball can still be sliding or scaling when this shows.
    const halfW = indicator.offsetWidth / 2;
    const halfH = indicator.offsetHeight / 2;
    const follow = () => {
      const rect = element.getBoundingClientRect();
      indicator.style.left = `${rect.left + rect.width / 2 - halfW}px`;
      indicator.style.top = `${rect.top + rect.height / 2 - halfH}px`;
      this.#circleIndicatorFrame = requestAnimationFrame(follow);
    };
    follow();

    return indicator;
  }

  /**
   * Remove circle indicator
   */
  #removeCircleIndicator() {
    cancelAnimationFrame(this.#circleIndicatorFrame);
    if (this.#circleIndicator) {
      this.#circleIndicator.remove();
      this.#circleIndicator = null;
    }
  }

  /**
   * Show labels for all tool buttons
   */
  #showToolButtonLabels(): HTMLElement[] {
    const labels: HTMLElement[] = [];
    const buttonConfigs = [
      { action: "horizontal-spread", text: "Spread Mode" },
      { action: "split-screen", text: "Split View" },
      { action: "rotate", text: "Rotation" },
      { action: "fit-width", text: "Fit Width/Height" },
      { action: "zoom-in", text: "Zoom In" },
      { action: "zoom-out", text: "Zoom Out" },
    ];

    const wrapperRect = this.toolbar.wrapper.getBoundingClientRect();
    const gap = 12;

    buttonConfigs.forEach((item, index) => {
      const btn = this.toolbar.wrapper.querySelector(
        `[data-action="${item.action}"]`,
      );
      if (!btn) return;

      const rect = btn.getBoundingClientRect();

      const label = document.createElement("div");
      label.className = "onboarding-tool-label";
      label.textContent = item.text;
      // Position labels to the left of the wrapper, aligned by their right edge
      // For position:absolute elements, right is distance from right edge of positioned ancestor
      label.style.right = `${window.innerWidth - wrapperRect.left + gap}px`;
      label.style.top = `${rect.top + rect.height / 2 - 12}px`;

      this.indicatorContainer.appendChild(label);
      labels.push(label);

      // Stagger animation
      setTimeout(() => {
        label.classList.add("visible");
      }, index * 80);
    });

    this.#toolLabels = labels;
    return labels;
  }

  /**
   * Remove tool button labels
   */
  #removeToolButtonLabels() {
    this.#toolLabels.forEach((label) => {
      label.classList.remove("visible");
      setTimeout(() => label.remove(), 300);
    });
    this.#toolLabels = [];
  }

  // Utility

  /**
   * Check if running on Mac
   */
  #isMac(): boolean {
    return navigator.platform.toLowerCase().includes("mac");
  }

  // Step-Specific Callbacks

  // --- Step 0: Welcome ---
  #onWelcomeEnter() {
    // Full overlay shown automatically
  }
  #onWelcomeExit() {
    // Nothing to clean up
  }

  // --- Step 1: Progress Bar ---
  #onProgressBarEnter() {
    const progressBar = this.wm.progressBar?.container;
    if (progressBar) {
      const config = this.#getSpotlightFromElement(progressBar, 8);
      this.steps[1].spotlight = config;
      this.#showSpotlightOverlay(config);
      this.#updateTooltip(this.steps[1].tooltip, config);
    }
  }
  #onProgressBarExit() {
    // Nothing to clean up
  }

  // --- Step 2: File Menu Button ---
  #onFileMenuButtonEnter() {
    const button = this.fileMenu.button;
    if (button) {
      const config = this.#getSpotlightFromElement(button, 8);
      this.steps[2].spotlight = config;
      this.#showSpotlightOverlay(config);
      this.#updateTooltip(this.steps[2].tooltip, config);
    }
  }
  #onFileMenuButtonExit() {
    // Nothing to clean up
  }

  // --- Step 3: File Menu Expanded ---
  #onFileMenuExpandedEnter() {
    const container = this.fileMenu.menuList;
    if (container) {
      // The menu is mid scale-in (with overshoot) right now; spotlight the
      // size it lands at so the spotlight grows with it in one motion.
      const config = this.#getSpotlightFromRect(
        this.#getUntransformedRect(container),
        8,
      );
      this.steps[3].spotlight = config;
      this.#showSpotlightOverlay(config);
      this.#updateTooltip(this.steps[3].tooltip, config);
    }
  }
  #onFileMenuExpandedExit() {
    // Close file menu
    this.fileMenu.closeMenu();
  }

  // --- Step 4: Citation Link ---
  async #onCitationLinkEnter() {
    const step = this.steps[4];
    const link = document.querySelectorAll<HTMLElement>("span.citation-rect")[3];
    if (!link) {
      this.#showFullOverlay();
      return;
    }
    link.scrollIntoView({ block: "center", behavior: "smooth" });
    this.tooltip.classList.remove("visible");
    // Measure only once the smooth scroll lands. Measuring right away caught
    // the pre-scroll position, so the spotlight sat as far from the link as
    // the scroll moved it, in the opposite direction.
    await this.#waitForSettle(link);
    if (!this.#isOnStep(4)) return;
    step.spotlight = this.#getSpotlightFromElement(link, 4);
    this.#showSpotlightOverlay(step.spotlight);
    this.#updateTooltip(step.tooltip, step.spotlight);
  }
  #onCitationLinkExit() {
    // Nothing to clean up
  }

  // --- Step 5: Citation Reference Tab ---
  #onCitationReferenceEnter() {
    this.overlayContainer.style.pointerEvents = "none";
    // Hold the popup open: otherwise it closes as soon as the pointer leaves
    // it or the citation, leaving the spotlight on an empty spot.
    getSharedCitationPopup().pinned = true;
    this.#spotlightCitationPopup(5);
  }
  #onCitationReferenceExit() {
    this.#popupSpotlightCleanup?.();
    this.#popupSpotlightCleanup = null;
  }

  // --- Step 6: Citation Abstract Tab ---
  #onCitationAbstractEnter() {
    this.overlayContainer.style.pointerEvents = "none";
    this.#spotlightCitationPopup(6);
  }
  #onCitationAbstractExit() {
    this.#releaseCitationPopup();
    getSharedCitationPopup().hide(true);
  }

  /**
   * Spotlight the citation popup, re-measuring whenever it resizes (the
   * reference and the Scholar abstract both load in after it opens)
   */
  #spotlightCitationPopup(stepIndex: number) {
    this.#popupSpotlightCleanup?.();
    const popup = getSharedCitationPopup().popup;
    const step = this.steps[stepIndex];
    const place = () => {
      if (!this.#isOnStep(stepIndex) || popup.style.display === "none") return;
      // Untransformed: the popup may still be scaling in.
      step.spotlight = this.#getSpotlightFromRect(
        this.#getUntransformedRect(popup),
        10,
      );
      this.#showSpotlightOverlay(step.spotlight);
      this.#updateTooltip(step.tooltip, step.spotlight);
    };
    // Fires once on observe, then on every size change.
    const observer = new ResizeObserver(place);
    observer.observe(popup);
    this.#popupSpotlightCleanup = () => observer.disconnect();
  }

  /**
   * Stop tracking the citation popup and let it close normally again
   */
  #releaseCitationPopup() {
    this.#popupSpotlightCleanup?.();
    this.#popupSpotlightCleanup = null;
    getSharedCitationPopup().pinned = false;
  }

  // --- Step 7: Ball Vertical Drag ---
  #onBallVerticalDragEnter() {
    // Vertically expanded spotlight around the ball
    const wrapper = this.toolbar.wrapper;
    if (wrapper) {
      const rect = wrapper.getBoundingClientRect();
      const config = {
        x: rect.left - 20,
        y: rect.top - 150,
        width: rect.width + 40,
        height: 300 + rect.height,
        borderRadius: 40,
      };
      this.steps[7].spotlight = config;
      this.#showSpotlightOverlay(config);
      this.#updateTooltip(this.steps[7].tooltip, config);
    }
  }
  #onBallVerticalDragExit() {
    // Nothing to clean up
  }

  // --- Step 8: Jump Indicators ---
  #onJumpIndicatorsEnter() {
    // Focus on jump indicators area
    const wrapper = this.toolbar.wrapper;
    if (wrapper) {
      const rect = wrapper.getBoundingClientRect();
      // Jump indicators are positioned around the ball
      const config = {
        x: rect.left - 20,
        y: rect.top - 225,
        width: rect.width + 60,
        height: 450 + rect.height,
        borderRadius: 20,
      };
      this.steps[8].spotlight = config;
      this.#showSpotlightOverlay(config);
      this.#updateTooltip(this.steps[8].tooltip, config);
    }
  }
  #onJumpIndicatorsExit() {
    // Nothing to clean up
  }

  // --- Step 9: Ball Drag Left  ---
  #onBallDragLeftEnter() {
    // Position tooltip near the ball
    const wrapper = this.toolbar.wrapper;
    if (wrapper) {
      const rect = wrapper.getBoundingClientRect();
      const tooltipConfig = {
        x: rect.left - 20,
        y: rect.top,
        width: rect.width + 20,
        height: rect.height,
      };
      this.#positionTooltip("left", tooltipConfig, -50, 0);
      this.tooltip.classList.add("visible");
    }
  }
  #onBallDragLeftExit() {
    // Nothing to clean up
  }

  // --- Step 10: Outline Explanation ---
  #onOutlineExplanationEnter() {
    // Show blue circle on first toggle arrow after a delay
    setTimeout(() => {
      const toggle = document.querySelector(
        ".nav-tree-toggle, .tree-toggle, .nav-node-toggle",
      ) as HTMLElement;
      if (toggle) {
        this.#showCircleIndicator(toggle);
      }

      // Position tooltip to the right of the tree
      const tree = this.toolbar.navigationTree?.container;
      if (tree) {
        const rect = tree.getBoundingClientRect();
        const tooltipConfig = {
          x: rect.left - 450,
          y: rect.top - 200,
          width: rect.width - 20,
          height: rect.height,
        };
        this.#positionTooltip("right", tooltipConfig, 0, 0);
        this.tooltip.classList.add("visible");
      }
    }, 300);
  }
  #onOutlineExplanationExit() {
    this.#removeCircleIndicator();
  }

  // --- Step 11: Ball Drag Right ---
  #onBallDragRightEnter() {
    // Position tooltip near the ball
    const wrapper = this.toolbar.wrapper;
    if (wrapper) {
      const rect = wrapper.getBoundingClientRect();
      const tooltipConfig = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      };
      this.#positionTooltip("left", tooltipConfig, -50, 0);
      this.tooltip.classList.add("visible");
    }
  }
  #onBallDragRightExit() {
    // Nothing to clean up
  }

  // --- Step 12: Ball Double Click ---
  async #onBallDoubleClickEnter() {
    // Show circle indicator on ball
    const ball = this.toolbar.ball;
    if (ball) {
      this.#showCircleIndicator(ball);

      // The ball is still sliding home from the outline; anchor the tooltip
      // to where it stops.
      await this.#waitForSettle(ball);
      if (!this.#isOnStep(12)) return;

      const rect = ball.getBoundingClientRect();
      const tooltipConfig = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      };
      this.#positionTooltip("top", tooltipConfig, -50, 0);
      this.tooltip.classList.add("visible");
    }
  }
  #onBallDoubleClickExit() {
    this.#removeCircleIndicator();
  }

  // --- Step 13: Ball Expand Tools ---
  #onBallExpandToolsEnter() {
    // Position tooltip near ball
    const wrapper = this.toolbar.wrapper;
    if (wrapper) {
      const rect = wrapper.getBoundingClientRect();
      const tooltipConfig = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      };
      this.#positionTooltip("left", tooltipConfig, -50, 0);
      this.tooltip.classList.add("visible");
    }
  }
  #onBallExpandToolsExit() {
    // Nothing to clean up
  }

  // --- Step 14: Tool Buttons ---
  #onToolButtonsEnter() {
    // Show all tool button labels
    setTimeout(() => {
      this.#showToolButtonLabels();
    }, 300);

    // Position tooltip
    const wrapper = this.toolbar.wrapper;
    if (wrapper) {
      const rect = wrapper.getBoundingClientRect();
      const tooltipConfig = {
        x: rect.left,
        y: rect.top - 100,
        width: rect.width,
        height: rect.height + 200,
      };
      this.#positionTooltip("left", tooltipConfig, -50, 0);
      this.tooltip.classList.add("visible");
    }
  }
  #onToolButtonsExit() {
    this.#removeToolButtonLabels();
  }

  // --- Step 15: Exit Split Mode ---
  #onExitSplitModeEnter() {
    // Position tooltip - need to account for split view changing layout
    setTimeout(() => {
      const splitBtn = document.querySelector('[data-action="split-screen"]');
      if (splitBtn) {
        const rect = splitBtn.getBoundingClientRect();
        const tooltipConfig = {
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
        };
        this.#positionTooltip("left", tooltipConfig, -200, 0);
        this.tooltip.classList.add("visible");
      }
    }, 300);
  }
  #onExitSplitModeExit() {
    // Nothing to clean up
  }

  // --- Step 16: Open Search ---
  #onOpenSearchEnter() {
    // Position tooltip in center-bottom area
    this.tooltip.style.left = "50%";
    this.tooltip.style.top = "60%";
    this.tooltip.style.transform = "translateX(-50%)";
    this.tooltip.classList.add("visible");
  }
  #onOpenSearchExit() {
    this.tooltip.style.transform = "";
  }

  // --- Step 17: Search Range ---
  #onSearchRangeEnter() {
    setTimeout(() => {
      const rangeSection = document.querySelector(".search-range");
      const searchBar = document.querySelector(".search-bar");

      if (rangeSection) {
        const rect = rangeSection.getBoundingClientRect();
        const baseTooltipConfig = {
          x: rect.left,
          y: rect.top - 20,
          width: rect.width,
          height: rect.height,
        };
        this.#positionTooltip("top", baseTooltipConfig, 0, -10);
        this.tooltip.classList.add("visible");

        const fromInput = rangeSection.querySelector(
          ".search-range-field:first-child .search-range-input",
        );
        const toInput = rangeSection.querySelector(
          ".search-range-field:last-child .search-range-input",
        );

        const shiftTooltip = () => {
          this.#positionTooltip("top", baseTooltipConfig, -300, -10);
        };
        const resetTooltip = () => {
          this.#positionTooltip("top", baseTooltipConfig, 0, -10);
        };

        fromInput?.addEventListener("focus", shiftTooltip);
        fromInput?.addEventListener("blur", resetTooltip);
        toInput?.addEventListener("focus", shiftTooltip);
        toInput?.addEventListener("blur", resetTooltip);

        // Store cleanup function
        this.#searchRangeFocusCleanup = () => {
          fromInput?.removeEventListener("focus", shiftTooltip);
          fromInput?.removeEventListener("blur", resetTooltip);
          toInput?.removeEventListener("focus", shiftTooltip);
          toInput?.removeEventListener("blur", resetTooltip);
        };
      } else if (searchBar) {
        const rect = searchBar.getBoundingClientRect();
        this.tooltip.style.left = `${rect.left + rect.width / 2 - 150}px`;
        this.tooltip.style.top = `${rect.top - 120}px`;
        this.tooltip.classList.add("visible");
      }
    }, 200);
  }
  #onSearchRangeExit() {
    // Clean up focus listeners
    if (this.#searchRangeFocusCleanup) {
      this.#searchRangeFocusCleanup();
      this.#searchRangeFocusCleanup = null;
    }
  }

  // --- Step 18: Close Search ---
  #onCloseSearchEnter() {
    this.tooltip.style.left = "50%";
    this.tooltip.style.top = "60%";
    this.tooltip.style.transform = "translateX(-50%)";
    this.tooltip.classList.add("visible");
  }
  #onCloseSearchExit() {
    this.tooltip.style.transform = "";
  }

  // --- Step 19: Finale ---
  #onFinaleEnter() {
    // Full overlay returns for the finale message
  }
  #onFinaleExit() {
    // Nothing to clean up
  }
}
