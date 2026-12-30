/**
 * @typedef {SplitWindowManager} SplitWindowManager
 */

import { WallpaperManager } from "./wallpaper.js";
import { BallEditor } from "./ball_editor.js";
import { ActionButton } from "../controls/action_button.js";
import { Config, GLASS_FROST_RANGE } from "./config.js";

import type { SplitWindowManager } from "../../viewer/window_manager.js";
import type { WallpaperPreset } from "./wallpaper.js";
import type { CustomWallpaper, NightModeStartup } from "./config.js";
export class Settings {
  wm: SplitWindowManager;
  showToast: Function;
  wallpaper: WallpaperManager;
  ballStyle: BallEditor;
  _overlay: HTMLElement | null;
  _editMode: boolean;
  _deleteSet: Set<any>;
  _fileInput: HTMLInputElement | null;

  /**
   * @param showToast toast function from FileMenu
   */
  constructor(wm: SplitWindowManager, showToast: Function) {
    this.wm = wm;
    this.showToast = showToast;

    this.wallpaper = new WallpaperManager(showToast);
    this.ballStyle = new BallEditor(showToast);

    this._overlay = null;
    this._editMode = false;
    /** @type {Set<string>} IDs selected for deletion */
    this._deleteSet = new Set();
    this._fileInput = null;
  }

  // ╍╍╍ Public API ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  /** Open the settings modal */
  async open() {
    try {
      await this.wallpaper.init();
      await this.ballStyle.load();
      this._editMode = false;
      this._deleteSet.clear();
      this.ballStyle.resetSelection();
      this._renderModal();
    } catch (err) {
      console.error("[Settings] Failed to open:", err);
      this.showToast("Failed to open settings");
    }
  }

  /**
   * Apply saved wallpaper on app startup.
   * Call this once after the viewer is initialized.
   */
  async applyOnStartup() {
    await this.wallpaper.applyOnStartup();
    await this.ballStyle.applyOnStartup();
  }

  // ╍╍╍ Modal Rendering ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  _renderModal() {
    const existing = document.querySelector(".file-menu-modal-overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.className = "file-menu-modal-overlay";
    this._overlay = overlay;
    this.ballStyle.setOverlay(overlay);

    overlay.innerHTML = `
      <div class="file-menu-modal settings-modal">
        <div class="file-menu-modal-header">
          <h2>Settings</h2>
          <button class="file-menu-modal-close">×</button>
        </div>
        <div class="file-menu-modal-content settings-content">

          <!-- ─── Wallpaper Section ─── -->
          <div class="settings-section">
            <div class="settings-section-header">
              <h3 class="settings-section-title">Wallpaper</h3>
              <div class="settings-section-actions">
                <button class="settings-edit-btn" title="Edit wallpapers">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                  </svg>
                </button>
                <button class="settings-delete-confirm-btn" style="display:none" title="Delete selected">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="3 6 5 6 21 6"/>
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                  </svg>
                  <span class="delete-count"></span>
                </button>
              </div>
            </div>

            <div class="wallpaper-grid" id="wallpaper-grid"></div>

            <div class="wallpaper-url-input-area" id="wallpaper-url-area" style="display:none">
              <input type="text" class="wallpaper-url-input" id="wallpaper-url-input"
                     placeholder="Paste image URL (https://...)" spellcheck="false">
              <button class="wallpaper-url-confirm" id="wallpaper-url-confirm">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5">
                  <polyline points="20 6 9 17 4 12"/>
                </svg>
              </button>
              <button class="wallpaper-url-cancel" id="wallpaper-url-cancel">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5">
                  <line x1="18" y1="6" x2="6" y2="18"/>
                  <line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            </div>
          </div>

          <!-- ─── Floating Ball Section ─── -->
          <div class="settings-section">
            <div class="settings-section-header">
              <h3 class="settings-section-title">Controller</h3>
            </div>
            <div class="ball-style-editor" id="ball-style-editor">

              <!-- Preview Ball -->
              <div class="ball-style-editor-preview">
                <div class="ball-preview-container">
                  <div class="ball-preview-page-display">
                    <span class="ball-preview-current">42</span>
                    <span class="ball-preview-page-divider">—</span>
                    <span class="ball-preview-total">87</span>
                  </div>
                </div>
              </div>

              <!-- Controls -->
              <div class="ball-style-editor-controls">

                <!-- Gradient Editor -->
                <div class="ball-control-group">
                  <span class="ball-control-label">Controller Color</span>
                  <div class="gradient-editor" id="gradient-editor">

                    <!-- Gradient bar with stops -->
                    <div class="gradient-bar-wrapper">
                      <div class="gradient-bar" id="gradient-bar">
                        <div class="gradient-bar-inner"></div>
                        <!-- Stop markers inserted by JS -->
                      </div>
                    </div>

                    <!-- Actions -->
                    <div class="gradient-actions">
                      <!-- Selected stop detail -->
                      <div class="gradient-stop-detail" id="gradient-stop-detail">
                        <!-- Populated by JS -->
                      </div>
                      <button class="gradient-action-btn" id="gradient-add-stop" title="Add color stop">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <line x1="12" y1="5" x2="12" y2="19"/>
                          <line x1="5" y1="12" x2="19" y2="12"/>
                        </svg>
                        Add Stop
                      </button>
                      <button class="gradient-action-btn" id="gradient-reset" title="Reset to default">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="1 4 1 10 7 10"/>
                          <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>
                        </svg>
                        Reset
                      </button>
                    </div>


                    <!-- Direction slider -->
                    <div class="styled-slider-row">
                      <span class="styled-slider-label">Direction</span>
                      <input type="range" class="styled-slider" id="gradient-direction"
                             min="0" max="360" step="1">
                      <span class="styled-slider-value" id="gradient-direction-value">120°</span>
                    </div>


                  </div>
                </div>

                <!-- Page Number Color -->
                <div class="ball-control-group" id="page-color-group">
                  <span class="ball-control-label">Page Number Color</span>
                  <div class="page-color-row">
                    <div class="page-color-swatch" id="page-color-swatch">
                      <input type="color" class="page-color-native-input" id="page-color-input">
                    </div>
                    <input type="text" class="page-color-hex" id="page-color-hex"
                           placeholder="#000000" spellcheck="false" maxlength="7">
                  </div>
                  <span class="page-color-adaptive-note">*Adaptive when the liquid glass effect is on</span>
                </div>

              </div>
            </div>
          </div>

          <!-- ─── Configs Section ─── -->
          <div class="settings-section">
            <div class="settings-section-header">
              <h3 class="settings-section-title">Configs</h3>
            </div>

            <div class="settings-subsection">
              <div class="settings-subsection-header">
                <span class="settings-subsection-title">Display</span>
                <span class="settings-subsection-rule"></span>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Progress Bar</span>
                  <span class="settings-toggle-description">Show reading progress on the side</span>
                </div>
                <label class="settings-toggle-switch">
                  <input type="checkbox" class="progress-bar-toggle">
                  <span class="settings-toggle-slider"></span>
                  <span class="settings-toggle-knob"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Auto-collapse Toolbar</span>
                  <span class="settings-toggle-description">Automatically collapse tool buttons after a delay</span>
                </div>
                <label class="settings-toggle-switch">
                  <input type="checkbox" class="auto-collapse-toggle">
                  <span class="settings-toggle-slider"></span>
                  <span class="settings-toggle-knob"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Liquid Glass Controller</span>
                  <span class="settings-toggle-description">Render the controller and buttons as liquid glass (experimental, Chrome is recommended for the full experience)</span>
                </div>
                <label class="settings-toggle-switch">
                  <input type="checkbox" class="liquid-glass-toggle">
                  <span class="settings-toggle-slider"></span>
                  <span class="settings-toggle-knob"></span>
                </label>
              </div>
              <div class="settings-toggle-row settings-slider-row liquid-glass-frost-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Glass Frost</span>
                  <span class="settings-toggle-description">How much the glass blurs the page behind it</span>
                  <span class="settings-toggle-locked-note">*Turn on the liquid glass effect to adjust</span>
                </div>
                <div class="settings-slider-control">
                  <input type="range" class="styled-slider liquid-glass-frost-slider"
                         min="${GLASS_FROST_RANGE.min}" max="${GLASS_FROST_RANGE.max}" step="0.25"
                         aria-label="Glass frost">
                </div>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Theme-colored Buttons</span>
                  <span class="settings-toggle-description">Tint tool buttons with the controller's dominant color</span>
                  <span class="settings-toggle-locked-note">*Overridden while the liquid glass effect is on</span>
                </div>
                <label class="settings-toggle-switch">
                  <input type="checkbox" class="ball-theme-buttons-toggle">
                  <span class="settings-toggle-slider"></span>
                  <span class="settings-toggle-knob"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Persist Split Window</span>
                  <span class="settings-toggle-description">Restore the last split layout (direction and ratio) on launch</span>
                </div>
                <label class="settings-toggle-switch">
                  <input type="checkbox" class="split-persist-toggle">
                  <span class="settings-toggle-slider"></span>
                  <span class="settings-toggle-knob"></span>
                </label>
              </div>
            </div>

            <div class="settings-subsection">
              <div class="settings-subsection-header">
                <span class="settings-subsection-title">Night Mode</span>
                <span class="settings-subsection-rule"></span>
              </div>
              <div class="settings-select-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Startup Mode</span>
                  <span class="settings-toggle-description">Which theme to use when Hover launches</span>
                </div>
                <select class="settings-select night-mode-startup-select">
                  <option value="day">Light</option>
                  <option value="night">Dark</option>
                  <option value="persist">Remember last</option>
                </select>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Persist Wallpaper</span>
                  <span class="settings-toggle-description">Keep the custom wallpaper in night mode instead of the default dark background</span>
                </div>
                <label class="settings-toggle-switch">
                  <input type="checkbox" class="wallpaper-night-persist-toggle">
                  <span class="settings-toggle-slider"></span>
                  <span class="settings-toggle-knob"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Persist Controller Style</span>
                  <span class="settings-toggle-description">Keep the custom controller style in night mode instead of the default dark style</span>
                </div>
                <label class="settings-toggle-switch">
                  <input type="checkbox" class="ball-night-persist-toggle">
                  <span class="settings-toggle-slider"></span>
                  <span class="settings-toggle-knob"></span>
                </label>
              </div>
            </div>

            <div class="settings-subsection">
              <div class="settings-subsection-header">
                <span class="settings-subsection-title">Action Tool</span>
                <span class="settings-subsection-rule"></span>
              </div>
              <div class="settings-select-row">
                <div class="settings-toggle-info">
                  <span class="settings-toggle-label">Default Action</span>
                  <span class="settings-toggle-description">First tool shown in the action button</span>
                </div>
                <select class="settings-select default-tool-select">
                  <option value="search">Search</option>
                  <option value="drawing">Drawing</option>
                  <option value="crop">Crop</option>
                  <option value="translation">Translation</option>
                </select>
              </div>
            </div>
          </div>

        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    this._fileInput = document.createElement("input");
    this._fileInput.type = "file";
    this._fileInput.accept = "image/jpeg,image/png,image/webp";
    this._fileInput.style.display = "none";
    overlay.appendChild(this._fileInput);

    // Animate in
    requestAnimationFrame(() => overlay.classList.add("visible"));

    // Wire up events
    this._setupModalEvents(overlay);
    this.ballStyle.setupEvents(overlay);

    // Populate grids & previews
    this._refreshGrid();
    this.ballStyle.refreshEditor();
  }

  // ╍╍╍ Modal Events ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  _setupModalEvents(overlay: HTMLElement) {
    const close = () => {
      overlay.classList.remove("visible");
      setTimeout(() => {
        overlay.remove();
        this._overlay = null;
        this.ballStyle.setOverlay(null);
      }, 300);
    };

    overlay
      .querySelector(".file-menu-modal-close")!
      .addEventListener("click", close);

    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (this._editMode) {
          this._toggleEditMode();
        } else {
          close();
          document.removeEventListener("keydown", handleEscape);
        }
      }
    };
    document.addEventListener("keydown", handleEscape);

    // Edit button
    overlay
      .querySelector(".settings-edit-btn")
      .addEventListener("click", () => this._toggleEditMode());

    // Delete confirm button
    overlay
      .querySelector(".settings-delete-confirm-btn")
      .addEventListener("click", () => {
        if (this._deleteSet.size > 0) {
          this.wallpaper.deleteCustom(this._deleteSet).then(() => {
            this._deleteSet.clear();
            this._toggleEditMode();
            this._refreshGrid();
          });
        }
      });

    // File input change
    this._fileInput.addEventListener("change", (e) => {
      const file = (e.target as HTMLInputElement).files[0];
      if (file) {
        this.wallpaper.addFromFile(file).then(() => this._refreshGrid());
      }
      this._fileInput.value = "";
    });

    // URL input
    const urlArea = overlay.querySelector("#wallpaper-url-area") as HTMLElement;
    const urlInput = overlay.querySelector<HTMLInputElement>(
      "#wallpaper-url-input",
    )!;
    const urlConfirm = overlay.querySelector<HTMLButtonElement>(
      "#wallpaper-url-confirm",
    )!;
    const urlCancel = overlay.querySelector<HTMLButtonElement>(
      "#wallpaper-url-cancel",
    )!;

    urlConfirm.addEventListener("click", () => {
      const url = urlInput.value.trim();
      if (url) {
        this.wallpaper.addFromUrl(url).then(() => this._refreshGrid());
        urlInput.value = "";
        urlArea.style.display = "none";
      }
    });

    urlInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") urlConfirm.click();
    });

    urlCancel.addEventListener("click", () => {
      urlInput.value = "";
      urlArea.style.display = "none";
    });

    // Wallpaper night-mode persist toggle
    const wallpaperPersistToggle = overlay.querySelector<HTMLInputElement>(
      ".wallpaper-night-persist-toggle",
    );
    if (wallpaperPersistToggle) {
      wallpaperPersistToggle.checked = !!this.wallpaper.meta?.persistInNight;
      wallpaperPersistToggle.addEventListener("change", () => {
        this.wallpaper.setPersistInNight(wallpaperPersistToggle.checked);
      });
    }

    // Progress bar toggle
    const progressToggle = overlay.querySelector<HTMLInputElement>(
      ".progress-bar-toggle",
    );
    if (progressToggle) {
      progressToggle.checked = Config.get("progress_bar_enabled");
      progressToggle.addEventListener("change", () => {
        Config.set("progress_bar_enabled", progressToggle.checked);
        if (this.wm.progressBar) {
          if (progressToggle.checked) {
            this.wm.progressBar.show();
          } else {
            this.wm.progressBar.hide();
          }
        }
      });
    }

    // Auto-collapse toggle
    const collapseToggle = overlay.querySelector<HTMLInputElement>(
      ".auto-collapse-toggle",
    );
    if (collapseToggle) {
      collapseToggle.checked = Config.get("toolbar_auto_collapse");
      collapseToggle.addEventListener("change", () => {
        Config.set("toolbar_auto_collapse", collapseToggle.checked);
        if (this.wm.toolbar) {
          this.wm.toolbar.setAutoCollapse(collapseToggle.checked);
        }
      });
    }

    // Liquid glass toggle
    const liquidGlassToggle = overlay.querySelector<HTMLInputElement>(
      ".liquid-glass-toggle",
    );
    // Glass frost slider: previews on every input, saves once on release.
    // It only means something while glass is on, so it locks while it's off.
    const frostRow = overlay.querySelector<HTMLElement>(
      ".liquid-glass-frost-row",
    );
    const frostSlider = overlay.querySelector<HTMLInputElement>(
      ".liquid-glass-frost-slider",
    );
    const lockFrost = (glassOn: boolean) => {
      frostRow?.classList.toggle("glass-locked", !glassOn);
      if (frostSlider) frostSlider.disabled = !glassOn;
    };
    if (frostSlider) {
      frostSlider.value = String(Config.get("liquid_glass_frost"));
      lockFrost(Config.get("liquid_glass_enabled"));
      frostSlider.addEventListener("input", () => {
        this.wm.toolbar?.setGlassFrost(Number(frostSlider.value));
      });
      frostSlider.addEventListener("change", () => {
        Config.set("liquid_glass_frost", Number(frostSlider.value));
      });
    }

    if (liquidGlassToggle) {
      liquidGlassToggle.checked = Config.get("liquid_glass_enabled");
      liquidGlassToggle.addEventListener("change", () => {
        Config.set("liquid_glass_enabled", liquidGlassToggle.checked);
        if (this.wm.toolbar) {
          this.wm.toolbar.setLiquidGlass(liquidGlassToggle.checked);
        }
        // Glass drives the page-number color from the backdrop and overrides
        // the theme tint, so lock both of those controls while it's on.
        this.ballStyle.setGlassActive(liquidGlassToggle.checked);
        lockFrost(liquidGlassToggle.checked);
      });
    }

    // Default tool select
    const defaultToolSelect = overlay.querySelector<HTMLSelectElement>(
      ".default-tool-select",
    );
    if (defaultToolSelect) {
      defaultToolSelect.value = ActionButton.getDefaultTool();
      defaultToolSelect.addEventListener("change", () => {
        ActionButton.setDefaultTool(defaultToolSelect.value);
      });
    }

    // Night mode startup select
    const nightStartupSelect = overlay.querySelector<HTMLSelectElement>(
      ".night-mode-startup-select",
    );
    if (nightStartupSelect) {
      nightStartupSelect.value = Config.get("night_mode_startup");
      nightStartupSelect.addEventListener("change", () => {
        const mode = nightStartupSelect.value as NightModeStartup;
        Config.set("night_mode_startup", mode);
        // When switching INTO persist, snapshot the current state so the
        // next launch reflects what the user sees right now.
        if (mode === "persist") {
          Config.set(
            "night_mode_last",
            document.body.classList.contains("night-mode"),
          );
        }
      });
    }

    // Split-window persist toggle
    const splitPersistToggle = overlay.querySelector<HTMLInputElement>(
      ".split-persist-toggle",
    );
    if (splitPersistToggle) {
      splitPersistToggle.checked = Config.get("split_persist");
      splitPersistToggle.addEventListener("change", () => {
        const on = splitPersistToggle.checked;
        Config.set("split_persist", on);
        // When turning persist on, snapshot the current layout so it
        // gets restored next launch even if the user never re-splits.
        if (on) {
          if (this.wm.isSplit) {
            Config.set("split_state", {
              direction: this.wm.splitDirection,
              ratio: this.wm.splitRatio,
            });
          } else {
            Config.set("split_state", null);
          }
        }
      });
    }
  }

  // ╍╍╍ Wallpaper Grid ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  _toggleEditMode() {
    this._editMode = !this._editMode;
    this._deleteSet.clear();

    if (!this._overlay) return;

    const editBtn = this._overlay.querySelector(".settings-edit-btn");
    const deleteBtn = this._overlay.querySelector(
      ".settings-delete-confirm-btn",
    ) as HTMLElement;

    if (this._editMode) {
      editBtn.classList.add("active");
      deleteBtn.style.display = "";
    } else {
      editBtn.classList.remove("active");
      deleteBtn.style.display = "none";
    }

    this._refreshGrid();
  }

  _refreshGrid() {
    const grid = this._overlay?.querySelector("#wallpaper-grid");
    if (!grid) return;

    grid.innerHTML = "";
    const meta = this.wallpaper.meta;
    const activeId = meta?.activeId;

    const noneCard = this._createCardNone(activeId === null);
    grid.appendChild(noneCard);

    for (const preset of WallpaperManager.PRESETS) {
      const card = this._createCardPreset(preset, activeId === preset.id);
      grid.appendChild(card);

      if (!meta.presetThumbs?.[preset.id]) {
        this.wallpaper.ensurePresetThumbnail(preset, card);
      }
    }

    for (const entry of meta?.custom || []) {
      const card = this._createCardCustom(entry, activeId === entry.id);
      grid.appendChild(card);
    }

    if (!this._editMode) {
      const addCard = this._createCardAdd();
      grid.appendChild(addCard);
    }

    this._updateDeleteCount();
  }

  _selectWallpaper(id: string | null) {
    if (this._editMode) return;
    this.wallpaper.selectWallpaper(id).then(() => this._refreshGrid());
  }

  _createCardNone(isActive: boolean) {
    const card = document.createElement("div");
    card.className =
      "wallpaper-card wallpaper-card-none" + (isActive ? " selected" : "");
    card.innerHTML = `
      <div class="wallpaper-card-preview wallpaper-none-preview">
        <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.4">
          <circle cx="12" cy="12" r="10"/>
          <line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/>
        </svg>
      </div>
      <span class="wallpaper-card-label">None</span>
    `;
    card.addEventListener("click", () => this._selectWallpaper(null));
    return card;
  }

  _createCardPreset(preset: WallpaperPreset, isActive: boolean) {
    const card = document.createElement("div");
    card.className = "wallpaper-card" + (isActive ? " selected" : "");
    card.dataset.id = preset.id;

    const meta = this.wallpaper.meta;
    const cachedThumb = meta.presetThumbs?.[preset.id] || "";

    card.innerHTML = `
      <div class="wallpaper-card-preview">
        <img src="${cachedThumb}"
             alt="${this._escapeHtml(preset.name)}"
             loading="lazy"
             style="${cachedThumb ? "" : "display:none"}">
        <div class="wallpaper-card-loading" style="${cachedThumb ? "display:none" : ""}">
          <div class="wallpaper-spinner"></div>
        </div>
      </div>
      <span class="wallpaper-card-label">${this._escapeHtml(preset.name)}</span>
    `;

    const img = card.querySelector("img");
    const loading = card.querySelector(
      ".wallpaper-card-loading",
    ) as HTMLElement;

    img.addEventListener("load", () => {
      img.style.display = "";
      if (loading) loading.style.display = "none";
    });
    img.addEventListener("error", () => {
      if (loading) {
        loading.innerHTML = `
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.4">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/>
            <circle cx="12" cy="17" r="0.3"/>
          </svg>
        `;
      }
    });

    card.addEventListener("click", () => this._selectWallpaper(preset.id));
    return card;
  }

  _createCardCustom(entry: CustomWallpaper, isActive: boolean) {
    const card = document.createElement("div");
    card.className =
      "wallpaper-card wallpaper-card-custom" +
      (isActive ? " selected" : "") +
      (this._editMode ? " edit-mode" : "") +
      (this._deleteSet.has(entry.id) ? " marked-delete" : "");
    card.dataset.id = entry.id;

    const thumbSrc = entry.thumbnail || "";

    card.innerHTML = `
      <div class="wallpaper-card-preview">
        ${
          thumbSrc
            ? `<img src="${thumbSrc}" alt="${this._escapeHtml(entry.name)}">`
            : `<div class="wallpaper-card-placeholder">
               <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.3">
                 <rect x="3" y="3" width="18" height="18" rx="2"/>
                 <circle cx="8.5" cy="8.5" r="1.5"/>
                 <polyline points="21 15 16 10 5 21"/>
               </svg>
             </div>`
        }
        ${
          this._editMode
            ? `<div class="wallpaper-delete-check ${this._deleteSet.has(entry.id) ? "checked" : ""}">
               <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="white" stroke-width="3">
                 <polyline points="20 6 9 17 4 12"/>
               </svg>
             </div>`
            : ""
        }
      </div>
      <span class="wallpaper-card-label">${this._escapeHtml(this._truncate(entry.name, 14))}</span>
    `;

    card.addEventListener("click", () => {
      if (this._editMode) {
        if (this._deleteSet.has(entry.id)) {
          this._deleteSet.delete(entry.id);
          card.classList.remove("marked-delete");
          card
            .querySelector(".wallpaper-delete-check")
            ?.classList.remove("checked");
        } else {
          this._deleteSet.add(entry.id);
          card.classList.add("marked-delete");
          card
            .querySelector(".wallpaper-delete-check")
            ?.classList.add("checked");
        }
        this._updateDeleteCount();
      } else {
        this._selectWallpaper(entry.id);
      }
    });

    return card;
  }

  _createCardAdd() {
    const card = document.createElement("div");
    card.className = "wallpaper-card wallpaper-card-add";

    card.innerHTML = `
      <div class="wallpaper-card-preview wallpaper-add-preview">
        <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.5">
          <line x1="12" y1="5" x2="12" y2="19"/>
          <line x1="5" y1="12" x2="19" y2="12"/>
        </svg>
      </div>
      <span class="wallpaper-card-label">Add</span>
    `;

    card.addEventListener("click", (e) => {
      e.stopPropagation();
      this._showAddPopover(card);
    });

    return card;
  }

  _showAddPopover(anchorCard: HTMLElement) {
    const existing = this._overlay?.querySelector(".wallpaper-add-popover");
    if (existing) {
      existing.remove();
      return;
    }

    const popover = document.createElement("div");
    popover.className = "wallpaper-add-popover";
    popover.innerHTML = `
      <button class="wallpaper-add-option" data-type="file">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="17 8 12 3 7 8"/>
          <line x1="12" y1="3" x2="12" y2="15"/>
        </svg>
        Upload File
      </button>
      <button class="wallpaper-add-option" data-type="url">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
        </svg>
        From URL
      </button>
    `;

    anchorCard.style.position = "relative";
    anchorCard.appendChild(popover);

    requestAnimationFrame(() => popover.classList.add("visible"));

    popover
      .querySelector('[data-type="file"]')
      .addEventListener("click", (e) => {
        e.stopPropagation();
        popover.remove();
        this._fileInput?.click();
      });

    popover
      .querySelector('[data-type="url"]')
      .addEventListener("click", (e) => {
        e.stopPropagation();
        popover.remove();
        const urlArea = this._overlay?.querySelector(
          "#wallpaper-url-area",
        ) as HTMLElement;
        if (urlArea) {
          urlArea.style.display = "flex";
          urlArea.querySelector("input")?.focus();
        }
      });

    const closePopover = (e: MouseEvent) => {
      if (!popover.contains(e.target as Node) && e.target !== anchorCard) {
        popover.remove();
        document.removeEventListener("click", closePopover);
      }
    };
    setTimeout(() => document.addEventListener("click", closePopover), 0);
  }

  _updateDeleteCount() {
    const btn = this._overlay?.querySelector(
      ".settings-delete-confirm-btn",
    ) as HTMLElement;
    const span = btn?.querySelector(".delete-count") as HTMLElement;
    if (!btn || !span) return;

    const count = this._deleteSet.size;
    span.textContent = count > 0 ? `(${count})` : "";
    btn.style.opacity = count > 0 ? "1" : "0.4";
    btn.style.pointerEvents = count > 0 ? "auto" : "none";
  }

  // ╍╍╍ Utilities ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  _escapeHtml(str: string | null | undefined): string {
    if (!str) return "";
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  _truncate(str: string | null | undefined, max: number): string {
    if (!str || str.length <= max) return str || "";
    return str.substring(0, max - 1) + "…";
  }
}
