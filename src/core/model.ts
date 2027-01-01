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

const VALID_EXEMPT_CODES = new Set<string>(Object.values(EXEMPT_REASON_TO_CODE));
const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertNever(value: never): never {
  throw new Error(`Unhandled discriminated union member: ${String(value)}`);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function parseVideoRecord(raw: unknown): VideoRecord | null {
  if (!isPlainObject(raw)) return null;
  if (
    !isNonNegativeInt(raw.c) ||
    !isNonNegativeInt(raw.n) ||
    !isFiniteTimestamp(raw.f) ||
    !isFiniteTimestamp(raw.l)
  ) {
    return null;
  }
  if (raw.ch !== null && typeof raw.ch !== 'string') return null;
  if (raw.chn !== null && typeof raw.chn !== 'string') return null;
  if (raw.hc !== null && !isFiniteTimestamp(raw.hc)) return null;
  if (raw.title !== undefined && typeof raw.title !== 'string') return null;
  const record: VideoRecord = {
    c: raw.c,
    n: raw.n,
    f: raw.f,
    l: raw.l,
    ch: raw.ch,
    chn: raw.chn,
    hc: raw.hc,
  };
  if (raw.title !== undefined) record.title = raw.title;
  return record;
}

export function parseExemptIndex(raw: unknown): ExemptIndex {
  if (!isPlainObject(raw)) return {};
  const out: ExemptIndex = {};
  for (const [id, code] of Object.entries(raw)) {
    if (isValidVideoId(id) && typeof code === 'string' && VALID_EXEMPT_CODES.has(code)) {
      out[id] = code as ExemptReasonCode;
    }
  }
  return out;
}

export function parseHiddenIndex(raw: unknown): HiddenIndex {
  if (!isPlainObject(raw)) return {};
  const out: HiddenIndex = {};
  for (const [id, ts] of Object.entries(raw)) {
    if (isValidVideoId(id) && isFiniteTimestamp(ts)) {
      out[id] = ts;
    }
  }
  return out;
}

export function parseStatsLastLoad(raw: unknown): StatsLastLoad {
  if (
    !isPlainObject(raw) ||
    !isFiniteTimestamp(raw.at) ||
    !isNonNegativeInt(raw.served) ||
    !isNonNegativeInt(raw.fresh)
  ) {
    return createDefaultLastLoad();
  }
  return { at: raw.at, served: raw.served, fresh: raw.fresh };
}

export function parseStatsDays(raw: unknown): StatsDays {
  if (!isPlainObject(raw)) return {};
  const out: StatsDays = {};
  for (const [dayKey, dayRaw] of Object.entries(raw)) {
    if (!DATE_KEY_REGEX.test(dayKey) || !isPlainObject(dayRaw)) continue;
    if (
      !isNonNegativeInt(dayRaw.imp) ||
      !isNonNegativeInt(dayRaw.hides) ||
      !isNonNegativeInt(dayRaw.clicks) ||
      !isNonNegativeInt(dayRaw.served) ||
      !isNonNegativeInt(dayRaw.fresh) ||
      !isPlainObject(dayRaw.ch)
    ) {
      continue;
    }
    const ch: Record<string, ChannelDayStats> = {};
    for (const [chKey, chRaw] of Object.entries(dayRaw.ch)) {
      if (
        !isPlainObject(chRaw) ||
        typeof chRaw.n !== 'string' ||
        !isNonNegativeInt(chRaw.imp) ||
        !isNonNegativeInt(chRaw.clk) ||
        !isFiniteTimestamp(chRaw.lastImp)
      ) {
        continue;
      }
      ch[chKey] = { n: chRaw.n, imp: chRaw.imp, clk: chRaw.clk, lastImp: chRaw.lastImp };
    }
    out[dayKey] = {
      imp: dayRaw.imp,
      hides: dayRaw.hides,
      clicks: dayRaw.clicks,
      served: dayRaw.served,
      fresh: dayRaw.fresh,
      ch,
    };
  }
  return out;
}

export function parseReceiptsMap(raw: unknown): ReceiptsMap {
  if (!isPlainObject(raw)) return {};
  const out: ReceiptsMap = {};
  for (const [loadId, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) continue;
    if (
      typeof entry.epoch !== 'number' ||
      !Number.isSafeInteger(entry.epoch) ||
      entry.epoch < 1 ||
      typeof entry.lastSeq !== 'number' ||
      !Number.isSafeInteger(entry.lastSeq) ||
      entry.lastSeq < -1 ||
      typeof entry.servedDone !== 'boolean' ||
      !Array.isArray(entry.seen) ||
      !entry.seen.every((v) => typeof v === 'string') ||
      !Array.isArray(entry.clicked) ||
      !entry.clicked.every((v) => typeof v === 'string') ||
      !isFiniteTimestamp(entry.at)
    ) {
      continue;
    }
    const receipt: LoadReceipt = {
      epoch: entry.epoch,
      lastSeq: entry.lastSeq,
      servedDone: entry.servedDone,
      seen: [...entry.seen],
      clicked: [...entry.clicked],
      at: entry.at,
    };
    if (typeof entry.ord === 'number' && Number.isSafeInteger(entry.ord) && entry.ord >= 0) {
      receipt.ord = entry.ord;
    }
    out[loadId] = receipt;
  }
  return out;
}
