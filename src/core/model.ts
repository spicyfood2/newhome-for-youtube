import { MAX_CHANNEL_FIELD_BYTES, MAX_TITLE_JSON_BYTES, SCHEMA_VERSION } from './settings';

const VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
export const VIDEO_KEY_PREFIX = 'v:';

export const STORAGE_KEYS = Object.freeze({
  meta: 'meta',
  settings: 'settings',
  exemptIndex: 'exemptIndex',
  hiddenIndex: 'hiddenIndex',
  statsDays: 'stats:days',
  statsLastLoad: 'stats:lastLoad',
  receipts: 'receipts',
} as const);

export interface MetaRecord {
  schemaVersion: typeof SCHEMA_VERSION;
  installedAt: number;
  epoch: number;
  storageFull: boolean;
}

export type ExemptReason = 'click' | 'shield' | 'watched' | 'unhide';
export type ExemptReasonCode = 'c' | 's' | 'w' | 'u';

export const EXEMPT_REASON_TO_CODE: Readonly<Record<ExemptReason, ExemptReasonCode>> =
  Object.freeze({
    click: 'c',
    shield: 's',
    watched: 'w',
    unhide: 'u',
  });

export type ExemptIndex = Record<string, ExemptReasonCode>;
export type HiddenIndex = Record<string, number>;

/**
 * Disposable per-video metadata. Only an active hide may have a title.
 */
export interface VideoRecord {
  title?: string;
  /** Current impression count in active cycle. */
  c: number;
  /** Lifetime impression count. */
  n: number;
  /** First seen timestamp (ms). */
  f: number;
  /** Last seen timestamp (ms). */
  l: number;
  /** Canonical channel key (@handle or UC...), or null if unattributed. */
  ch: string | null;
  /** Channel display name (truncated to <= 64 UTF-8 bytes), or null. */
  chn: string | null;
  /** Last hiddenAtMs counted in stats:days.hides, or null. */
  hc: number | null;
}

export interface ChannelDayStats {
  n: string;
  imp: number;
  clk: number;
  lastImp: number;
}

export interface DayStats {
  imp: number;
  hides: number;
  clicks: number;
  served: number;
  fresh: number;
  ch: Record<string, ChannelDayStats>;
}

export type StatsDays = Record<string, DayStats>;

export interface StatsLastLoad {
  at: number;
  served: number;
  fresh: number;
}

export interface LoadReceipt {
  epoch: number;
  lastSeq: number;
  servedDone: boolean;
  seen: string[];
  clicked: string[];
  at: number;
  /** Monotonic receipt write order for deterministic eviction under equal or regressed clocks. */
  ord?: number;
}

export type ReceiptsMap = Record<string, LoadReceipt>;

export function isValidVideoId(value: unknown): value is string {
  return typeof value === 'string' && VIDEO_ID_REGEX.test(value);
}

export function videoStorageKey(videoId: string): `v:${string}` {
  return `${VIDEO_KEY_PREFIX}${videoId}`;
}

export function isVideoStorageKey(key: string): key is `v:${string}` {
  return key.startsWith(VIDEO_KEY_PREFIX) && isValidVideoId(key.slice(VIDEO_KEY_PREFIX.length));
}

function utf8CodePointLength(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      bytes += utf8CodePointLength(cp);
    }
  }
  return bytes;
}

/**
 * Truncates a string so its UTF-8 encoding is <= maxBytes without ever splitting
 * surrogate pairs or multi-byte code points.
 */
export function truncateUtf8(input: string, maxBytes: number = MAX_CHANNEL_FIELD_BYTES): string {
  if (maxBytes <= 0 || input.length === 0) return '';
  let bytes = 0;
  let result = '';
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const len = utf8CodePointLength(cp);
    if (bytes + len > maxBytes) {
      break;
    }
    bytes += len;
    result += ch;
  }
  return result;
}

// Reserve the JSON quotes. Chrome additionally escapes '<' and line separators.
export function boundedTitle(value: unknown): string {
  if (typeof value !== 'string') return '';
  let result = '';
  let bytes = 2;
  for (const char of value) {
    bytes += /[<\u2028\u2029]/.test(char) ? 6 : utf8ByteLength(JSON.stringify(char)) - 2;
    if (bytes > MAX_TITLE_JSON_BYTES) break;
    result += char;
  }
  return result.trim();
}

export function normalizeChannelField(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return truncateUtf8(trimmed, MAX_CHANNEL_FIELD_BYTES);
}

export function createDefaultMeta(nowMs: number): MetaRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    installedAt: nowMs,
    epoch: 1,
    storageFull: false,
  };
}

export function createDefaultLastLoad(): StatsLastLoad {
  return {
    at: 0,
    served: 0,
    fresh: 0,
  };
}

export function createEmptyDayStats(): DayStats {
  return {
    imp: 0,
    hides: 0,
    clicks: 0,
    served: 0,
    fresh: 0,
    ch: {},
  };
}
