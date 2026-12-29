export const SCHEMA_VERSION = 1 as const;

const DEFAULT_ENABLED = true;
const DEFAULT_SHIELD_ENABLED = true;

export const MIN_THRESHOLD = 1;
export const MAX_THRESHOLD = 5;
export const DEFAULT_THRESHOLD = 3;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
export const ZERO_VALID_PARSE_TIMEOUT_MS = 10_000;
export const IMPRESSION_INTERSECTION = 0.5;
export const MIN_DWELL_MS = 1_000;
export const MAX_DWELL_MS = 2_000;
export const IMPRESSION_FLUSH_MS = 5_000;
export const MIN_VISIBLE_FLOOR = 4;
export const MAX_VISIBLE_FLOOR = 8;
export const FEED_MAX_BATCHES = 3;
export const FEED_STALL_MS = 5_000;
export const FEED_BOUNDARY_SETTLE_MS = 1_500;
export const GRID_SETTLE_MS = 300;
export const SPA_REPLACEMENT_MS = 1_500;

export const MIN_HIDE_DURATION_MS = 1 * HOUR_MS;
export const MAX_HIDE_DURATION_MS = 90 * DAY_MS;
export const DEFAULT_HIDE_DURATION_MS = 48 * HOUR_MS;

export const IDLE_PRUNE_AGE_MS = 30 * DAY_MS;

export const MAX_TRACKED_VIDEOS = 10_000;
export const MAX_EXEMPT_IDS = 20_000;
export const MAX_HIDDEN_IDS = 5_000;
export const REMOVED_PAGE_SIZE = 25;
export const MAX_TITLE_JSON_BYTES = 120;
export const MAX_STATS_DAYS = 8;
export const STATS_WINDOW_DAYS = 7;
export const PUSHY_CHANNEL_LIMIT = 5;
export const MAX_CHANNELS_PER_DAY = 500;
export const MAX_RECEIPTS = 32;
export const RECEIPT_TTL_MS = 24 * HOUR_MS;
export const MAX_RECEIPT_IDS = 200;
export const MAX_CHANNEL_FIELD_BYTES = 64;

export const STORAGE_BUDGET_BYTES = 5 * 1024 * 1024;
export const STORAGE_SOFT_CAP_BYTES = Math.floor(4.5 * 1024 * 1024);

export const MAX_SERVED_BATCH_IDS = 200;
export const MAX_IMPRESSION_BATCH_ITEMS = 100;
export const MAX_SUPPRESSED_BATCH_IDS = 100;
export const MAX_LOAD_ID_LENGTH = 64;

export interface Settings {
  enabled: boolean;
  shieldEnabled: boolean;
  threshold: number;
  dwellMs: number;
  visibleFloor: number;
  hideDurationMs: number;
}

export type SettingsPatch = Partial<Settings>;

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  enabled: DEFAULT_ENABLED,
  shieldEnabled: DEFAULT_SHIELD_ENABLED,
  threshold: DEFAULT_THRESHOLD,
  dwellMs: MAX_DWELL_MS,
  visibleFloor: MAX_VISIBLE_FLOOR,
  hideDurationMs: DEFAULT_HIDE_DURATION_MS,
});

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

export function clampSettings(input: unknown): Settings {
  if (!input || typeof input !== 'object') {
    return { ...DEFAULT_SETTINGS };
  }
  const rec = input as Record<string, unknown>;
  return {
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : DEFAULT_ENABLED,
    shieldEnabled:
      typeof rec.shieldEnabled === 'boolean' ? rec.shieldEnabled : DEFAULT_SHIELD_ENABLED,
    threshold: clampInt(rec.threshold, MIN_THRESHOLD, MAX_THRESHOLD, DEFAULT_THRESHOLD),
    dwellMs: clampInt(rec.dwellMs, MIN_DWELL_MS, MAX_DWELL_MS, DEFAULT_SETTINGS.dwellMs),
    visibleFloor: clampInt(
      rec.visibleFloor,
      MIN_VISIBLE_FLOOR,
      MAX_VISIBLE_FLOOR,
      DEFAULT_SETTINGS.visibleFloor,
    ),
    hideDurationMs: clampInt(
      rec.hideDurationMs,
      MIN_HIDE_DURATION_MS,
      MAX_HIDE_DURATION_MS,
      DEFAULT_HIDE_DURATION_MS,
    ),
  };
}

export function mergeSettings(current: Settings, patch: SettingsPatch): Settings {
  return clampSettings({
    enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
    shieldEnabled: patch.shieldEnabled !== undefined ? patch.shieldEnabled : current.shieldEnabled,
    threshold: patch.threshold !== undefined ? patch.threshold : current.threshold,
    dwellMs: patch.dwellMs ?? current.dwellMs,
    visibleFloor: patch.visibleFloor ?? current.visibleFloor,
    hideDurationMs:
      patch.hideDurationMs !== undefined ? patch.hideDurationMs : current.hideDurationMs,
  });
}

export const DURATION_PRESETS_DAYS = [1, 2, 7, 30] as const;

export function isDwellMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_DWELL_MS &&
    value <= MAX_DWELL_MS
  );
}

export function isVisibleFloor(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_VISIBLE_FLOOR &&
    value <= MAX_VISIBLE_FLOOR
  );
}

// Input validation is deliberately stricter than repairing stored preferences.
export function isSettingsPatch(raw: unknown): raw is SettingsPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const fields = Object.entries(raw);
  return (
    fields.length > 0 &&
    fields.every(([key, value]) => {
      switch (key) {
        case 'enabled':
        case 'shieldEnabled':
          return typeof value === 'boolean';
        case 'threshold':
          return Number.isSafeInteger(value) && value >= MIN_THRESHOLD && value <= MAX_THRESHOLD;
        case 'dwellMs':
          return isDwellMs(value);
        case 'visibleFloor':
          return isVisibleFloor(value);
        case 'hideDurationMs':
          return (
            Number.isSafeInteger(value) &&
            value >= MIN_HIDE_DURATION_MS &&
            value <= MAX_HIDE_DURATION_MS
          );
        default:
          return false;
      }
    })
  );
}

// Fallback for test backends without Chrome's advertised local limit.
export const LOCAL_QUOTA_BYTES = 10 * 1024 * 1024;
