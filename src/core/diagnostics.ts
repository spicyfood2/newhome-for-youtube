export const LOG_KEY = 'diagnostics';
export const MAX_EVENTS = 500;
export const MAX_LOG_BYTES = 128 * 1024;
export const MAX_BATCH = 64;

const sources = {
  content: [
    'home.enter',
    'home.refresh',
    'home.exit',
    'adapter.health',
    'adapter.parse',
    'dwell.start',
    'dwell.cancel',
    'dwell.count',
    'hide',
    'exempt',
    'feed.failOpen',
    'shield.open',
    'message.error',
  ],
  sw: ['HOME_PROBE', 'message.error', 'storage.error'],
  popup: ['popup.health'],
  options: ['logging.enabled'],
} as const;
export type Source = keyof typeof sources;
type EventName = (typeof sources)[Source][number];
export type Level = 'info' | 'warn' | 'error';
const codes = [
  'ok',
  'degraded',
  'unsupported-locale',
  'missing-grid',
  'zero-valid-parses',
  'tracker-error',
  'adapter-error',
  'stall',
  'batch-cap',
  'missing-boundary',
  'click',
  'watched',
  'shield',
  'unhide',
  'incognito_not_allowed',
  'policy_blocked',
  'failed',
  'rejected',
  'timeout',
  'invalid-reply',
  'missing-health',
  'load-mismatch',
  'unavailable',
  'paused',
  'pending',
  'storage_full',
  'quota',
  'invalid_payload',
  'missing_receipt',
  'served_required',
  'stale_epoch',
  'transport',
] as const;
export type Code = (typeof codes)[number];
export interface Details {
  code?: Code;
  id?: string;
  count?: number;
  matched?: number;
  ignored?: number;
  unknown?: number;
  tags?: string[];
  ms?: number;
}
export interface LogEvent {
  timestamp: string;
  source: Source;
  level: Level;
  event: EventName;
  details: Details;
}
export type Trace = (
  event: (typeof sources.content)[number],
  details?: Details,
  level?: Level,
) => void;
export interface LogState {
  version: 1;
  generation: string | null;
  entries: LogEvent[];
}

export function isCode(value: unknown): value is Code {
  return typeof value === 'string' && codes.some((code) => value === code);
}
function isGeneration(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Only finite vocabularies, small integers and random correlation IDs cross this boundary.
// Revalidate persisted data too, so a legacy or corrupted entry cannot reach an export.
export function validTag(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value);
}

export function isEvent(value: unknown, source?: Source): value is LogEvent {
  if (
    !record(value) ||
    Object.keys(value).length !== 5 ||
    typeof value.source !== 'string' ||
    !Object.hasOwn(sources, value.source) ||
    (source && value.source !== source) ||
    !sources[value.source as Source].some((name) => value.event === name) ||
    !['info', 'warn', 'error'].some((level) => value.level === level) ||
    typeof value.timestamp !== 'string' ||
    value.timestamp.length !== 24 ||
    !Number.isFinite(Date.parse(value.timestamp)) ||
    new Date(value.timestamp).toISOString() !== value.timestamp ||
    !record(value.details)
  )
    return false;
  return Object.entries(value.details).every(([key, field]) => {
    if (key === 'tags')
      return (
        value.event === 'adapter.parse' &&
        record(value.details) &&
        typeof value.details.unknown === 'number' &&
        value.details.unknown > 0 &&
        Array.isArray(field) &&
        field.length > 0 &&
        field.length <= 4 &&
        field.every(validTag)
      );
    if (key === 'code') return isCode(field);
    if (key === 'id') return isGeneration(field);
    return (
      ['count', 'matched', 'ignored', 'unknown', 'ms'].includes(key) &&
      typeof field === 'number' &&
      Number.isInteger(field) &&
      field >= 0 &&
      field <= 0x7fffffff
    );
  });
}

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

export function boundedLog(generation: string | null, entries: readonly LogEvent[]): LogState {
  const state: LogState = { version: 1, generation, entries: [] };
  let size = bytes(state);
  for (let i = entries.length - 1; i >= 0 && state.entries.length < MAX_EVENTS; i--) {
    const entry = entries[i];
    if (!isEvent(entry)) continue;
    const length = bytes(entry);
    if (length > 512) continue;
    size += length + (state.entries.length ? 1 : 0);
    if (size > MAX_LOG_BYTES) break;
    state.entries.push(entry);
  }
  state.entries.reverse();
  return state;
}

export function readLog(raw: unknown): LogState {
  if (
    !record(raw) ||
    raw.version !== 1 ||
    !(raw.generation === null || isGeneration(raw.generation)) ||
    !Array.isArray(raw.entries)
  )
    return boundedLog(null, []);
  return boundedLog(raw.generation, raw.entries.slice(-MAX_EVENTS));
}

export type DiagnosticCommand =
  | { type: 'diagnosticStart' }
  | { type: 'contentEvents' | 'popupEvents'; generation: string; entries: LogEvent[] }
  | { type: 'diagnosticControl'; epoch: number; action: 'enable' | 'disable' | 'clear' | 'export' };

export function diagnosticCommand(raw: unknown): DiagnosticCommand | undefined {
  if (!record(raw) || raw.v !== 1) return;
  const { type, generation, entries, epoch, action } = raw;
  if (type === 'diagnosticStart') return { type };
  if (
    (type === 'contentEvents' || type === 'popupEvents') &&
    isGeneration(generation) &&
    Array.isArray(entries) &&
    entries.length > 0 &&
    entries.length <= MAX_BATCH &&
    entries.every((entry) => isEvent(entry, type === 'contentEvents' ? 'content' : 'popup'))
  ) {
    return { type, generation, entries };
  }
  if (
    type === 'diagnosticControl' &&
    typeof epoch === 'number' &&
    Number.isSafeInteger(epoch) &&
    epoch >= 1 &&
    (action === 'enable' || action === 'disable' || action === 'clear' || action === 'export')
  )
    return { type, epoch, action };
  return undefined;
}
