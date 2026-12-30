/**
 * Config — single source of truth for user preferences.
 *
 * Backs onto chrome.storage.local (when available) with a localStorage
 * mirror so settings survive across browser restarts in both extension
 * and dev contexts. Values are cached in memory after `load()` so
 * components can read synchronously.
 *
 *   await Config.load();              // once, at app startup
 *   Config.get('night_mode_startup'); // synchronous
 *   await Config.set('split_persist', true);
 *   const unsubscribe = Config.subscribe('night_mode_last', (v) => {...});
 */

import type { SplitDirection } from "../../viewer/window_manager.js";

/** A stop in the floating ball's gradient. */
export interface GradientStop {
  color: string;
  /** Percent along the gradient. */
  position: number;
}

export interface BallStyle {
  gradient: { direction: number; stops: GradientStop[] };
  pageColor: string;
  pageWeight: number;
  persistInNight: boolean;
  useThemeButtons: boolean;
}

/** One wallpaper the user added; the bytes live in IndexedDB under `id`. */
export interface CustomWallpaper {
  id: string;
  name: string;
  /** Data URL of the small preview. */
  thumbnail: string;
}

export interface WallpaperMeta {
  activeId: string | null;
  custom: CustomWallpaper[];
  /** presetId → thumbnail data URL. */
  presetThumbs: Record<string, string>;
  persistInNight: boolean;
}

/**
 * - `day` — always launch in day mode (the file-menu toggle still works at
 *   runtime, but is not persisted)
 * - `night` — always launch in night mode, same caveat
 * - `persist` — remember the last toggled mode across launches
 */
export type NightModeStartup = "day" | "night" | "persist";

export interface SplitState {
  direction: SplitDirection;
  ratio: number;
}

/**
 * Every preference, and the type of its value.
 *
 * This is the one declaration `Config.get`/`set`/`subscribe` are generic over,
 * so a typo'd key is a compile error and a read comes back with a real type
 * rather than `any`.
 */
export interface ConfigValues {
  progress_bar_enabled: boolean;
  toolbar_auto_collapse: boolean;
  liquid_glass_enabled: boolean;
  /** Frost of the liquid glass: blur of the page behind it, CSS px. */
  liquid_glass_frost: number;
  default_tool: string;
  wallpaper_meta: WallpaperMeta;
  ball_style: BallStyle;
  night_mode_startup: NightModeStartup;
  night_mode_last: boolean;
  split_persist: boolean;
  split_state: SplitState | null;
  share_email_opening: string;
  export_include_annotations: boolean;
}

export type ConfigKey = keyof ConfigValues;

/** liquid_glass_frost's range, CSS px: the settings slider's ends. */
export const GLASS_FROST_RANGE = { min: 0, max: 5 };

/** One schema row: where the value is stored, and what it is when unset. */
type SchemaEntry<K extends ConfigKey> = {
  storageKey: string;
  default: ConfigValues[K];
};

const DEFAULT_WALLPAPER_META: WallpaperMeta = {
  activeId: null,
  custom: [],
  presetThumbs: {},
  persistInNight: false,
};

const DEFAULT_BALL_STYLE: BallStyle = {
  gradient: {
    direction: 120,
    stops: [
      { color: "#ffffff", position: 10 },
      { color: "#fafafa", position: 25 },
      { color: "#bebebe", position: 85 },
    ],
  },
  pageColor: "#000000",
  pageWeight: 300,
  persistInNight: false,
  useThemeButtons: false,
};

/**
 * Schema:
 *   key         — logical name used by components (Config.get('key'))
 *   storageKey  — actual key written to chrome.storage / localStorage
 *                 (preserved verbatim from pre-Config code so existing
 *                 stored values are not lost across upgrade)
 *   default     — value returned when the key has never been written
 */
const SCHEMA: { [K in ConfigKey]: SchemaEntry<K> } = {
  // Display
  progress_bar_enabled: {
    storageKey: "hover_progress_bar_enabled",
    default: true,
  },
  toolbar_auto_collapse: {
    storageKey: "hover_toolbar_auto_collapse",
    default: true,
  },
  // Glass is the default look; a stored false (the user switched it off)
  // still wins, so only people who never touched the toggle move over.
  liquid_glass_enabled: {
    storageKey: "hover_liquid_glass_enabled",
    default: true,
  },
  // 1px is Apple's clear glass (see REFRACTION in glass_effect.ts).
  liquid_glass_frost: {
    storageKey: "hover_liquid_glass_frost",
    default: 1,
  },
  default_tool: {
    storageKey: "hover_action_button_default_tool",
    default: "search",
  },

  // Compound blobs
  wallpaper_meta: {
    storageKey: "hover_wallpaper_meta",
    default: DEFAULT_WALLPAPER_META,
  },
  ball_style: {
    storageKey: "hover_ball_style",
    default: DEFAULT_BALL_STYLE,
  },

  // See NightModeStartup for what the three values mean.
  night_mode_startup: {
    storageKey: "hover_night_mode_startup",
    default: "day",
  },
  night_mode_last: {
    storageKey: "hover_night_mode_last",
    default: false,
  },

  // Split window persistence
  split_persist: {
    storageKey: "hover_split_persist",
    default: false,
  },
  split_state: {
    storageKey: "hover_split_state",
    default: null,
  },

  // Sharing — the opening line of a shared email, as last written on the
  // Email tab; empty leaves it out.
  share_email_opening: {
    storageKey: "hover_share_email_opening",
    default: "Check this paper out:",
  },

  // Exporting — whether a saved or printed copy carries the annotations, as
  // last chosen in the Save or Print dialog.
  export_include_annotations: {
    storageKey: "hover_export_include_annotations",
    default: true,
  },
};

export class Config {
  static _cache: Partial<ConfigValues> | null = null;
  static _listeners = new Map<ConfigKey, Set<(value: any) => void>>();

  static get SCHEMA() {
    return SCHEMA;
  }

  /** Defaults exported for callers that need to merge against them. */
  static get DEFAULTS() {
    return {
      wallpaper_meta: DEFAULT_WALLPAPER_META,
      ball_style: DEFAULT_BALL_STYLE,
    };
  }

  // ╍╍╍ Public API ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  /**
   * Read every known key into the in-memory cache.
   * Call once during app startup before constructing components that
   * read configuration synchronously.
   */
  static async load() {
    const storageKeys = Object.values(SCHEMA).map((s) => s.storageKey);
    const stored = await this._readAll(storageKeys);

    const cache: Record<string, unknown> = {};
    for (const [key, def] of Object.entries(SCHEMA)) {
      const raw = stored[def.storageKey];
      if (raw === undefined) {
        // Clone object/array defaults so callers can't accidentally
        // mutate the schema-level reference.
        cache[key] =
          def.default !== null && typeof def.default === "object"
            ? structuredClone(def.default)
            : def.default;
      } else {
        cache[key] = raw;
      }
    }
    this._cache = cache as Partial<ConfigValues>;
  }

  static get<K extends ConfigKey>(key: K): ConfigValues[K] {
    const def = SCHEMA[key];
    if (!def) {
      console.warn(`[Config] get('${key}') — unknown key`);
      return undefined as ConfigValues[K];
    }
    if (!this._cache) {
      console.warn(
        `[Config] get('${key}') called before load() — returning default`,
      );
      return def.default;
    }
    return this._cache[key] as ConfigValues[K];
  }

  static async set<K extends ConfigKey>(key: K, value: ConfigValues[K]) {
    const def = SCHEMA[key];
    if (!def) {
      throw new Error(`[Config] set('${key}') — unknown key`);
    }
    if (!this._cache) this._cache = {};
    this._cache[key] = value;
    await this._writeOne(def.storageKey, value);
    this._emit(key, value);
  }

  /** Subscribe to changes for a key. Returns an unsubscribe function. */
  static subscribe<K extends ConfigKey>(
    key: K,
    cb: (value: ConfigValues[K]) => void,
  ): () => void {
    let set = this._listeners.get(key);
    if (!set) {
      set = new Set();
      this._listeners.set(key, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
    };
  }

  static _emit(key: ConfigKey, value: unknown) {
    const set = this._listeners.get(key);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(value);
      } catch (err) {
        console.error(`[Config] listener for '${key}' threw:`, err);
      }
    }
  }

  // ╍╍╍ Storage backend ╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍

  /**
   * Read multiple keys. Prefers chrome.storage.local; falls back to
   * localStorage for any key not present there.
   */
  static _readAll(storageKeys: string[]): Promise<Record<string, any>> {
    return new Promise((resolve) => {
      const ls = this._readAllLocalStorage(storageKeys);

      if (typeof chrome === "undefined" || !chrome.storage?.local) {
        resolve(ls);
        return;
      }

      chrome.storage.local.get(storageKeys, (result) => {
        if (chrome.runtime.lastError) {
          console.warn(
            "[Config] chrome.storage read error:",
            chrome.runtime.lastError,
          );
          resolve(ls);
          return;
        }
        const merged = { ...ls };
        for (const k of storageKeys) {
          if (result[k] !== undefined) merged[k] = result[k];
        }
        resolve(merged);
      });
    });
  }

  /**
   * Reads localStorage and parses each value. Tolerates pre-Config
   * writes that stored raw strings (e.g. 'search', 'true') as well as
   * JSON-encoded blobs.
   */
  static _readAllLocalStorage(storageKeys: string[]): Record<string, any> {
    const out: Record<string, any> = {};
    for (const k of storageKeys) {
      try {
        const raw = localStorage.getItem(k);
        if (raw === null) continue;
        try {
          out[k] = JSON.parse(raw);
        } catch {
          // Legacy non-JSON values (e.g. setItem(k, 'search'))
          if (raw === "true") out[k] = true;
          else if (raw === "false") out[k] = false;
          else out[k] = raw;
        }
      } catch {
        // localStorage unavailable (private mode, etc.) — skip
      }
    }
    return out;
  }

  /** Mirror a write to both chrome.storage.local and localStorage. */
  static _writeOne(storageKey: string, value: unknown): Promise<void> {
    try {
      localStorage.setItem(storageKey, JSON.stringify(value));
    } catch (err) {
      console.warn("[Config] localStorage write error:", err);
    }

    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.storage?.local) {
        resolve();
        return;
      }
      chrome.storage.local.set({ [storageKey]: value }, () => {
        if (chrome.runtime.lastError) {
          console.warn(
            "[Config] chrome.storage write error:",
            chrome.runtime.lastError,
          );
        }
        resolve();
      });
    });
  }
}
