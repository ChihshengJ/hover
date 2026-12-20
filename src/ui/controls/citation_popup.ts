import { requestThrottle } from "./request_throttle.js";
import { parseFetchedHtml } from "../../platform/parse_html.js";
import {
  buildScholarQuery,
  joinLineBreakHyphens,
  pickScholarMatch,
} from "../../analysis/scholar_query.js";

import type {
  Citation,
  CitationTarget,
} from "../../analysis/citation_builder.js";

/** Which half of the popup is showing. */
export type CitationTab = "reference" | "abstract";

/** One Google Scholar hit, as `#parseScholarResult()` reads it out of the page. */
export interface ScholarResult {
  title: string | null;
  link: string | null;
  authors: string;
  abstract: string;
  scholarUrl: string;
}

let sharedPopup: CitationPopup | null = null;

/** Scholar returned results, but none of them is the referenced paper. */
const NO_MATCH_ERROR = "Hover failed to find a paper";

/** Hears each reference the popup shows; the agent context keeps the last. */
type ReferenceShownListener = (
  citation: Citation | null,
  reference: string,
) => void;
const referenceShownListeners = new Set<ReferenceShownListener>();

export function onReferenceShown(listener: ReferenceShownListener): () => void {
  referenceShownListeners.add(listener);
  return () => referenceShownListeners.delete(listener);
}

/** The one popup every page shares, created on first use. */
export function getSharedCitationPopup(): CitationPopup {
  if (!sharedPopup) {
    sharedPopup = new CitationPopup();
  }
  return sharedPopup;
}

export class CitationPopup {
  popup: HTMLDivElement | null;
  currentAnchor: HTMLElement | null;
  isExpanded: boolean;
  closeTimer: ReturnType<typeof setTimeout> | null;
  isMouseOverPopup: boolean;
  isMouseOverAnchor: boolean;
  reference: string;
  truncatedLength: number;
  activeTab: CitationTab;
  scholarData: ScholarResult | null;
  scholarError: string | null;
  isLoadingScholar: boolean;
  citation: Citation | null;
  allTargets: CitationTarget[];
  currentTargetIndex: number;
  findCiteTextCallback:
    ((target: CitationTarget | null) => Promise<string | null>) | null;
  onNavigate: (() => void) | null;
  /** While set, the popup ignores mouse-leave and outside clicks (onboarding holds it open). */
  pinned: boolean;

  constructor() {
    this.popup = null;
    this.currentAnchor = null;
    this.isExpanded = false;
    this.closeTimer = null;
    this.isMouseOverPopup = false;
    this.isMouseOverAnchor = false;
    this.reference = "";
    this.truncatedLength = 300;

    // Tab state
    this.activeTab = "reference"; // "reference" or "abstract"
    this.scholarData = null;
    this.scholarError = null;
    this.isLoadingScholar = false;

    // Range navigation state
    this.citation = null;
    this.allTargets = [];
    this.currentTargetIndex = 0;
    this.findCiteTextCallback = null;
    this.onNavigate = null;
    this.pinned = false;

    this.init();
  }

  init() {
    this.popup = document.createElement("div");
    this.popup.className = "citation-popup";
    document.body.appendChild(this.popup);
    this.popup.style.opacity = "0";

    document.addEventListener("click", (e) => {
      if (
        !this.pinned &&
        this.popup.style.display !== "none" &&
        !this.popup.contains(e.target as Node) &&
        !this.currentAnchor?.contains(e.target as Node)
      ) {
        this.hide();
      }
    });

    this.popup.addEventListener("mouseenter", () => {
      this.isMouseOverPopup = true;
      this.cancelClose();
    });

    this.popup.addEventListener("mouseleave", () => {
      this.isMouseOverPopup = false;
      this.scheduleClose();
    });
  }

  /**
   * Show the citation popup
   * @param anchor The citation element being hovered
   * @param citation Full citation object with allTargets
   * @param findCiteTextCallback Callback to find reference text
   * @param initialTargetIndex If set, start at this target (for per-number overlays)
   */
  async show(
    anchor: HTMLElement,
    citation: Citation,
    findCiteTextCallback: (
      target: CitationTarget | null,
    ) => Promise<string | null>,
    initialTargetIndex: number | null = null,
    onNavigate: (() => void) | null = null,
  ) {
    if (this.currentAnchor === anchor && this.popup.style.display === "block") {
      this.cancelClose();
      return;
    }

    if (this.currentAnchor && this.currentAnchor !== anchor) {
      this.hide(true);
    }

    this.currentAnchor = anchor;
    this.isExpanded = false;
    this.isMouseOverAnchor = true;
    this.activeTab = "reference";
    this.scholarData = null;
    this.scholarError = null;
    this.isLoadingScholar = false;

    // Store citation and range navigation state
    this.citation = citation;
    this.allTargets = citation?.allTargets || [];
    this.currentTargetIndex = initialTargetIndex ?? 0;
    this.findCiteTextCallback = findCiteTextCallback;
    this.onNavigate = onNavigate;

    this.cancelClose();

    this.popup.style.display = "block";
    this.popup.style.transform = "translateY(-10px) scale(0.95)";
    this.positionPopup();
    this.popup.offsetHeight;
    this.popup.style.opacity = "1";
    this.popup.style.transform = "translateY(0) scale(1)";

    await this.#loadCurrentReference();
  }

  /**
   * Load reference text for the current target
   */
  async #loadCurrentReference() {
    try {
      const target = this.allTargets[this.currentTargetIndex];
      let result = null;

      if (this.findCiteTextCallback) {
        result = await this.findCiteTextCallback(target);
      }

      if (result === "invalid location") {
        this.showError("Click to see the reference (Invalid Location Error)");
        return;
      }

      if (!result) {
        this.showError("Reference not found");
        return;
      }

      this.renderContent(result);
      this.positionPopup();
    } catch (error) {
      console.error("Error loading citation:", error);
      this.showError("Failed to load reference");
    }
  }

  /**
   * Navigate to previous reference in range
   */
  #navigatePrev() {
    if (this.allTargets.length <= 1) return;

    // Wrap around
    if (this.currentTargetIndex === 0) {
      this.currentTargetIndex = this.allTargets.length - 1;
    } else {
      this.currentTargetIndex--;
    }

    this.#onTargetChanged();
  }

  /**
   * Navigate to next reference in range
   */
  #navigateNext() {
    if (this.allTargets.length <= 1) return;

    // Wrap around
    if (this.currentTargetIndex === this.allTargets.length - 1) {
      this.currentTargetIndex = 0;
    } else {
      this.currentTargetIndex++;
    }

    this.#onTargetChanged();
  }

  /**
   * Called when target changes - reset state and reload
   */
  async #onTargetChanged() {
    // Reset scholar data for new reference
    this.scholarData = null;
    this.scholarError = null;
    this.isLoadingScholar = false;
    this.isExpanded = false;
    this.activeTab = "reference";

    // Update dots indicator
    this.#updateDotsIndicator();

    // Reload reference content
    await this.#loadCurrentReference();
  }

  /**
   * Update the indicator to reflect current position
   */
  #updateDotsIndicator() {
    const container = this.popup.querySelector(".citation-nav-indicators");
    if (!container) return;

    const indicators = container.querySelectorAll(".citation-nav-indicator");
    indicators.forEach((ind, index) => {
      ind.classList.toggle("active", index === this.currentTargetIndex);
    });
  }

  async showWithText(anchor: HTMLElement, text: string) {
    // Create a minimal citation object for backward compatibility
    const fakeCitation = {
      allTargets: [{ refIndex: 0, refKey: null, location: null }],
    } as Citation;
    await this.show(anchor, fakeCitation, async () => text);
  }

  positionPopup() {
    if (!this.currentAnchor) return;

    const anchorRect = this.currentAnchor.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    // Get popup dimensions (it needs to be displayed to measure)
    const popupRect = this.popup.getBoundingClientRect();
    const popupWidth = popupRect.width;
    const popupHeight = popupRect.height;

    const MARGIN = 16; // Margin from viewport edges
    const ANCHOR_OFFSET = 6; // Distance from anchor

    let finalX, finalY;
    let positionedAbove = false;

    // === HORIZONTAL POSITIONING ===
    // Default: center popup under anchor with slight left offset
    let preferredX = anchorRect.left - 25;

    // Check if popup would overflow right edge
    if (preferredX + popupWidth + MARGIN > viewportWidth) {
      // Try aligning popup's right edge with some margin
      preferredX = viewportWidth - popupWidth - MARGIN;

      // If popup is wider than viewport or anchor is very close to right edge
      // Position popup to the LEFT of the anchor instead
      if (preferredX < MARGIN || anchorRect.right > viewportWidth - 100) {
        preferredX = anchorRect.left - popupWidth - ANCHOR_OFFSET;

        // Make sure it doesn't go off the left edge
        if (preferredX < MARGIN) {
          preferredX = MARGIN;
        }
      }
    }

    // Ensure popup doesn't go off left edge
    if (preferredX < MARGIN) {
      preferredX = MARGIN;
    }

    finalX = preferredX;

    // === VERTICAL POSITIONING ===
    // Default: position below anchor
    let preferredY = anchorRect.bottom + ANCHOR_OFFSET;

    // Check space below and above anchor
    const spaceBelow = viewportHeight - anchorRect.bottom - ANCHOR_OFFSET;
    const spaceAbove = anchorRect.top - ANCHOR_OFFSET;

    // If not enough space below, check if there's more space above
    if (spaceBelow < popupHeight + MARGIN) {
      if (spaceAbove > spaceBelow && spaceAbove >= popupHeight + MARGIN) {
        // Position above anchor
        preferredY = anchorRect.top - popupHeight - ANCHOR_OFFSET;
        positionedAbove = true;
      } else if (spaceBelow < popupHeight + MARGIN) {
        // Not enough space either way - position below but allow scrolling
        // Or position to use the larger space available
        if (spaceAbove > spaceBelow) {
          // Use space above, may need scrolling
          preferredY = Math.max(
            MARGIN,
            anchorRect.top - popupHeight - ANCHOR_OFFSET,
          );
          positionedAbove = true;
        } else {
          // Use space below, may need scrolling
          preferredY = anchorRect.bottom + ANCHOR_OFFSET;

          // If it would go off bottom, adjust upward but keep some visible
          if (preferredY + popupHeight > viewportHeight - MARGIN) {
            preferredY = Math.max(
              anchorRect.bottom + ANCHOR_OFFSET,
              viewportHeight - popupHeight - MARGIN,
            );
          }
        }
      }
    }

    // Ensure popup top is not above viewport
    if (preferredY < MARGIN) {
      preferredY = MARGIN;
    }

    finalY = preferredY;

    // Apply final position
    this.popup.style.left = `${finalX}px`;
    this.popup.style.top = `${finalY}px`;

    // Store positioning info for debugging if needed
    this.popup.dataset.positionedAbove = String(positionedAbove);
  }

  renderContent(rawText: string) {
    // Every source of reference text joins PDF lines with a space, which
    // leaves a word hyphenated at a line break as `faithful ness`.
    const text = joinLineBreakHyphens(rawText);
    this.popup.className = "citation-popup";
    this.reference = text;
    this.popup.dataset.reference = text;
    for (const listener of referenceShownListeners) {
      listener(this.citation, text);
    }

    this.popup.innerHTML = "";

    // Create tab header with navigation (arrows + dots) if this is a range
    const isRange = this.allTargets.length > 1;
    const header = this.#createTabHeader(isRange);
    this.popup.appendChild(header);

    // Create content container
    const content = document.createElement("div");
    content.className = "citation-popup-content";
    this.popup.appendChild(content);

    // Render reference tab content
    this.#renderReferenceContent(content, text);
  }

  #createTabHeader(showNavigation = false) {
    const header = document.createElement("div");
    header.className = "citation-popup-header";

    const tabs = document.createElement("div");
    tabs.className = "citation-popup-tabs";

    // Reference tab
    const refTab = document.createElement("button");
    refTab.className = "citation-tab active";
    refTab.dataset.tab = "reference";
    refTab.textContent = "Reference";
    refTab.addEventListener("click", () => this.#switchTab("reference"));

    const sep = document.createElement("div");
    sep.className = "sep-line";

    // Abstract tab
    const absTab = document.createElement("button");
    absTab.className = "citation-tab";
    absTab.dataset.tab = "abstract";
    absTab.textContent = "Abstract";
    absTab.addEventListener("click", () => this.#switchTab("abstract"));

    tabs.appendChild(refTab);
    tabs.appendChild(sep);
    tabs.appendChild(absTab);
    header.appendChild(tabs);

    // Add navigation (arrows + dots) if this is a range
    if (showNavigation && this.allTargets.length > 1) {
      const navContainer = document.createElement("div");
      navContainer.className = "citation-nav-container";

      // Previous arrow
      const prevArrow = document.createElement("button");
      prevArrow.className = "citation-nav-arrow prev";
      prevArrow.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
  <path d="M10 12L6 8L10 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
      prevArrow.title = "Previous reference";
      prevArrow.addEventListener("click", (e) => {
        e.stopPropagation();
        this.#navigatePrev();
      });
      navContainer.appendChild(prevArrow);

      // Numbered indicators (replacing dots)
      const indicatorsContainer = document.createElement("div");
      indicatorsContainer.className = "citation-nav-indicators";

      for (let i = 0; i < this.allTargets.length; i++) {
        const target = this.allTargets[i];
        const indicator = document.createElement("button");
        indicator.className = "citation-nav-indicator";
        if (i === this.currentTargetIndex) {
          indicator.classList.add("active");
        }

        // Show ref index if available, otherwise sequential number
        indicator.textContent = String(
          target.refIndex != null ? target.refIndex : i + 1,
        );
        indicator.title = `Reference ${indicator.textContent}`;
        indicator.addEventListener("click", (e) => {
          e.stopPropagation();
          this.currentTargetIndex = i;
          this.#onTargetChanged();
        });
        indicatorsContainer.appendChild(indicator);
      }
      navContainer.appendChild(indicatorsContainer);

      // Next arrow
      const nextArrow = document.createElement("button");
      nextArrow.className = "citation-nav-arrow next";
      nextArrow.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
  <path d="M6 12L10 8L6 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
      nextArrow.title = "Next reference";
      nextArrow.addEventListener("click", (e) => {
        e.stopPropagation();
        this.#navigateNext();
      });
      navContainer.appendChild(nextArrow);

      header.appendChild(navContainer);
    }

    return header;
  }

  #switchTab(tabName: CitationTab) {
    if (this.activeTab === tabName) return;

    this.activeTab = tabName;

    // Update tab button states
    const tabs = this.popup.querySelectorAll<HTMLElement>(".citation-tab");
    tabs.forEach((tab: HTMLElement) => {
      tab.classList.toggle("active", tab.dataset.tab === tabName);
    });

    const content = this.popup.querySelector<HTMLElement>(
      ".citation-popup-content",
    )!;

    if (tabName === "reference") {
      this.#renderReferenceContent(content, this.reference);
    } else if (tabName === "abstract") {
      this.#renderAbstractContent(content);
    }

    this.positionPopup();
  }

  #renderReferenceContent(container: HTMLElement, text: string) {
    container.innerHTML = "";
    container.className = "citation-popup-content";

    const needsCollapse = text.length > 250;

    const textElement = document.createElement("span");
    textElement.className = "citation-popup-text";

    if (needsCollapse) {
      // Start collapsed - show truncated text with inline "..." button
      const truncatedText = text.substring(0, this.truncatedLength);
      this.renderTextWithLinks(textElement, truncatedText);

      const toggleBtn = document.createElement("button");
      toggleBtn.className = "citation-popup-toggle";
      toggleBtn.textContent = "...";
      toggleBtn.title = "Show more";
      toggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.isExpanded = !this.isExpanded;
        this.#updateTextDisplay(
          text,
          textElement,
          toggleBtn,
          this.renderTextWithLinks,
        );
        // this.positionPopup();
      });

      container.appendChild(textElement);
      container.appendChild(toggleBtn);
    } else {
      this.renderTextWithLinks(textElement, text);
      container.appendChild(textElement);
    }
    if (this.onNavigate) {
      const jumpLink = document.createElement("a");
      jumpLink.className = "citation-jump-link";
      jumpLink.textContent = "Jump to reference ⏎";
      jumpLink.href = "#";
      jumpLink.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onNavigate();
        this.hide(true);
      });
      container.appendChild(jumpLink);
    }
  }

  #updateTextDisplay(
    data: string,
    textElement: HTMLElement,
    toggleBtn: HTMLElement,
    callback: (el: HTMLElement, text: string) => void,
  ) {
    if (this.isExpanded) {
      callback(textElement, data);
      toggleBtn.textContent = "-";
      toggleBtn.title = "Show less";
      toggleBtn.classList.add("expanded");
    } else {
      const truncatedText = data.substring(0, this.truncatedLength);
      callback(textElement, truncatedText);
      toggleBtn.textContent = "...";
      toggleBtn.title = "Show more";
      toggleBtn.classList.remove("expanded");
    }
  }

  async #renderAbstractContent(container: HTMLElement) {
    container.innerHTML = "";
    container.className = "citation-popup-content citation-popup-abstract";

    // If we already have data, render it
    if (this.scholarData) {
      this.#renderScholarData(container, this.scholarData);
      return;
    }

    // If we had an error, show error with retry button
    if (this.scholarError) {
      this.#renderScholarError(container, this.scholarError);
      return;
    }

    // If not loading yet, start loading
    if (!this.isLoadingScholar) {
      this.isLoadingScholar = true;
      this.#renderLoadingSkeleton(container);

      try {
        // Check if we're in extension context
        if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
          // Search by the title, not the whole entry: authors and venue
          // crowd it out of the words Scholar reads.
          const { query, title } = buildScholarQuery(this.reference);
          // Use requestThrottle to deduplicate and rate-limit requests
          const response = await requestThrottle.fetch(
            `abstract:${query}`,
            async () => {
              return chrome.runtime.sendMessage({
                type: "FETCH_SCHOLAR",
                query,
              });
            },
            (r) => r?.success && r?.data,
          );

          if (response.success && response.data) {
            const results = this.#parseScholarResults(
              response.data.html,
              response.data.query,
            );
            // Scholar's top hit is not necessarily the cited paper, so show
            // only a result whose title the reference actually contains.
            const match = pickScholarMatch(results, this.reference, title);
            if (match) {
              this.scholarData = match;
              this.#renderScholarData(container, match);
            } else {
              // No results at all is usually Scholar's CAPTCHA page.
              this.scholarError = results.length
                ? NO_MATCH_ERROR
                : "No results found";
              this.#renderScholarError(container, this.scholarError);
            }
          } else {
            this.scholarError = response.error || "No results found";
            this.#renderScholarError(container, this.scholarError);
          }
        } else {
          // Not in extension context
          this.scholarError = "Extension context required";
          this.#renderScholarError(
            container,
            "Scholar search requires the browser extension",
          );
        }
      } catch (error) {
        console.error("Scholar fetch error:", error);
        const message = error instanceof Error ? error.message : String(error);
        this.scholarError = message;
        this.#renderScholarError(container, message);
      } finally {
        this.isLoadingScholar = false;
        this.positionPopup();
      }
    } else {
      // Already loading, show skeleton
      this.#renderLoadingSkeleton(container);
    }
  }

  #renderLoadingSkeleton(container: HTMLElement) {
    container.innerHTML = `
      <div class="citation-skeleton">
        <div class="skeleton-bar skeleton-title"></div>
        <div class="skeleton-bar skeleton-authors"></div>
        <div class="skeleton-bar skeleton-abstract"></div>
        <div class="skeleton-bar skeleton-abstract"></div>
        <div class="skeleton-bar skeleton-abstract short"></div>
      </div>
    `;
  }

  #renderScholarData(container: HTMLElement, data: ScholarResult) {
    container.innerHTML = "";

    // Title (linked to paper)
    const titleEl = document.createElement("a");
    titleEl.className = "scholar-title";
    titleEl.textContent = data.title || "Unknown Title";
    titleEl.href = data.link || data.scholarUrl;
    titleEl.target = "_blank";
    titleEl.rel = "noopener noreferrer";
    container.appendChild(titleEl);

    // Authors
    if (data.authors) {
      const authorsEl = document.createElement("div");
      authorsEl.className = "scholar-authors";
      authorsEl.textContent = data.authors;
      container.appendChild(authorsEl);
    }

    const needsCollapse = data.abstract.length > 300;
    function renderAbstract(abstractEl: HTMLElement, abstract: string) {
      abstractEl.innerHTML = "";
      abstractEl.textContent = abstract;
    }

    // Abstract
    if (data.abstract) {
      const abstractEl = document.createElement("div");
      abstractEl.className = "scholar-abstract";

      if (needsCollapse) {
        const truncatedText = data.abstract.substring(0, this.truncatedLength);
        const toggleBtn = document.createElement("button");
        toggleBtn.className = "citation-popup-toggle";
        toggleBtn.textContent = "...";
        toggleBtn.title = "Show more";
        toggleBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.isExpanded = !this.isExpanded;
          this.#updateTextDisplay(
            data.abstract,
            abstractEl,
            toggleBtn,
            renderAbstract,
          );
          this.positionPopup();
        });
        abstractEl.textContent = truncatedText;
        container.appendChild(abstractEl);
        container.appendChild(toggleBtn);
      } else {
        abstractEl.textContent = data.abstract;
        container.appendChild(abstractEl);
      }
    } else {
      const noAbstract = document.createElement("div");
      noAbstract.className = "scholar-no-abstract";
      noAbstract.textContent = "Abstract not available in search results";
      container.appendChild(noAbstract);
    }
  }

  #renderScholarError(container: HTMLElement, errorMessage: string) {
    container.innerHTML = "";

    const errorWrapper = document.createElement("div");
    errorWrapper.className = "scholar-error";

    const errorText = document.createElement("div");
    errorText.className = "scholar-error-text";
    errorText.textContent =
      errorMessage === NO_MATCH_ERROR
        ? "Hover failed to find a paper, please click the button below to search for it."
        : "Could not fetch abstract, please click the button below to do a reCAPTCHA.";
    errorWrapper.appendChild(errorText);

    // Search on Google Scholar button
    const searchBtn = document.createElement("a");
    searchBtn.className = "scholar-search-btn";
    searchBtn.textContent = "Search on Google Scholar";
    const { query } = buildScholarQuery(this.reference);
    searchBtn.href = `https://scholar.google.com/scholar?q=${encodeURIComponent(query)}&hl=en`;
    searchBtn.target = "_blank";
    searchBtn.rel = "noopener noreferrer";
    errorWrapper.appendChild(searchBtn);

    container.appendChild(errorWrapper);
  }

  renderTextWithLinks(element: HTMLElement, text: string) {
    const urlRegex = /https?:\/\/[^\s]+./;
    const arxivRegex = /[aA]rXiv:\d{4}\.\d{4,5}/;
    const combinedRegex = new RegExp(
      `(${urlRegex.source}|${arxivRegex.source})`,
    );
    const parts = text.split(combinedRegex);
    const processedArxivIds = new Set();

    element.innerHTML = "";

    parts.forEach((part: string) => {
      if (part && part.match(urlRegex)) {
        const link = document.createElement("a");
        link.href = part;
        link.textContent = part;
        link.target = "_blank";
        link.style.color = "#1a73e8";
        link.style.textDecoration = "none";
        link.style.borderBottom = "1px solid transparent";
        link.addEventListener("mouseenter", () => {
          link.style.borderBottom = "1px solid #1a73e8";
        });
        link.addEventListener("mouseleave", () => {
          link.style.borderBottom = "1px solid transparent";
        });
        element.appendChild(link);
        const arxivMatch = part.match(
          "/[aA]rxiv\.org\/abs\/(\d{4}\.\d{4,5})/i",
        );
        if (arxivMatch) {
          processedArxivIds.add(arxivMatch[1]);
        }
      } else if (part && part.match(arxivRegex)) {
        const arxivId = part.replace("arXiv:", "");
        if (!processedArxivIds.has(arxivId)) {
          const link = document.createElement("a");
          link.href = `https://arxiv.org/abs/${arxivId}`;
          link.textContent = part;
          link.target = "_blank";
          link.style.color = "#1a73e8";
          link.style.textDecoration = "none";
          link.style.borderBottom = "1px solid transparent";
          link.addEventListener("mouseenter", () => {
            link.style.borderBottom = "1px solid #1a73e8";
          });
          link.addEventListener("mouseleave", () => {
            link.style.borderBottom = "1px solid transparent";
          });
          element.appendChild(link);
          processedArxivIds.add(arxivId);
        }
      } else if (part) {
        element.appendChild(document.createTextNode(part));
      }
    });
  }

  /** Every result on a Scholar search page, in Scholar's order. */
  #parseScholarResults(html: string, query: string): ScholarResult[] {
    const doc = parseFetchedHtml(html);
    return [...doc.querySelectorAll(".gs_ri")].map((result) =>
      this.#parseScholarResult(result, query),
    );
  }

  #parseScholarResult(result: Element, query: string): ScholarResult {
    // Extract title and link from gs_rt. A citation-only entry has no link,
    // and its title follows a [CITATION] tag that isn't part of it.
    const titleEl = result.querySelector(".gs_rt a") as HTMLAnchorElement;
    let title = titleEl?.textContent?.trim() || null;
    if (!title) {
      const heading = result.querySelector(".gs_rt")?.cloneNode(true) as
        | Element
        | undefined;
      heading
        ?.querySelectorAll("[class^='gs_ct']")
        .forEach((tag) => tag.remove());
      title =
        heading?.textContent?.replace(/^(?:\s*\[[A-Z]+\])+/, "").trim() || null;
    }
    const link = titleEl?.href || null;

    // Extract authors from gs_a (contains authors, journal, year)
    const authorsText = [...result.querySelectorAll(".gs_fmaa a")]
      .map((a) => a.textContent?.trim())
      .filter(Boolean)
      .join(", ");

    // Extract abstract/snippet
    const abstract1 = result.querySelector(".gsh_csp")?.textContent || "";
    const abstract2 = result.querySelector(".gs_fma_snp")?.textContent || "";
    const abstract =
      abstract1.length >= abstract2.length ? abstract1 : abstract2;

    // Build scholar search URL
    const scholarUrl = `https://scholar.google.com/scholar?q=${encodeURIComponent(query)}&hl=en`;

    return {
      title,
      link,
      authors: authorsText,
      abstract,
      scholarUrl,
    };
  }

  showError(message: string) {
    this.popup.className = "citation-popup error";
    this.popup.innerHTML = `${message}`;
  }

  scheduleClose() {
    this.cancelClose();
    if (this.pinned) return;
    this.closeTimer = setTimeout(() => {
      if (!this.isMouseOverPopup && !this.isMouseOverAnchor) {
        this.hide();
      }
    }, 400);
  }

  cancelClose() {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  // Called when anchor mouse enter happens
  onAnchorEnter() {
    this.isMouseOverAnchor = true;
    this.cancelClose();
  }

  // Called when anchor mouse leave happens
  onAnchorLeave() {
    this.isMouseOverAnchor = false;
    this.scheduleClose();
  }

  hide(immediate = false) {
    this.cancelClose();

    if (immediate) {
      this.popup.style.display = "none";
      this.popup.style.opacity = "0";
      this.currentAnchor = null;
      this.isExpanded = false;
      this.isMouseOverAnchor = false;
      this.isMouseOverPopup = false;
      this.reference = "";
      this.scholarData = null;
      this.scholarError = null;
      this.isLoadingScholar = false;
      this.activeTab = "reference";
      // Reset range navigation state
      this.citation = null;
      this.allTargets = [];
      this.currentTargetIndex = 0;
      this.findCiteTextCallback = null;
      this.onNavigate = null;
      return;
    }

    this.popup.style.opacity = "0";
    this.popup.style.transform = "translateY(-10px) scale(0.95)";
    setTimeout(() => {
      this.popup.style.display = "none";
      this.currentAnchor = null;
      this.isExpanded = false;
      this.isMouseOverAnchor = false;
      this.isMouseOverPopup = false;
      this.reference = "";
      this.scholarData = null;
      this.scholarError = null;
      this.isLoadingScholar = false;
      this.activeTab = "reference";
      // Reset range navigation state
      this.citation = null;
      this.allTargets = [];
      this.currentTargetIndex = 0;
      this.findCiteTextCallback = null;
      this.onNavigate = null;
    }, 300);
  }
}
