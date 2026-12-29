import {
  boundedTitle,
  isValidVideoId,
  normalizeChannelField,
  type ExemptReason,
} from '../core/model';
import {
  DEFAULT_SETTINGS,
  MAX_HIDDEN_IDS,
  REMOVED_PAGE_SIZE,
  MAX_IMPRESSION_BATCH_ITEMS,
  MAX_LOAD_ID_LENGTH,
  MAX_SERVED_BATCH_IDS,
  MAX_SUPPRESSED_BATCH_IDS,
  PUSHY_CHANNEL_LIMIT,
  isSettingsPatch,
  type SettingsPatch,
} from '../core/settings';

export const MESSAGE_VERSION = 1 as const;

// SW → top frame only. Never accepted as a writer command.
export const HOME_PROBE = { v: MESSAGE_VERSION, type: 'getHomeLoad' } as const;
export interface HomeHealth {
  loadId: string;
  status: 'ok' | 'degraded' | 'pending' | 'paused';
  reason?: string;
}
export function isHomeHealth(raw: unknown): raw is HomeHealth {
  return (
    isPlainObject(raw) &&
    isValidLoadId(raw.loadId) &&
    (raw.status === 'ok' ||
      raw.status === 'pending' ||
      raw.status === 'paused' ||
      raw.status === 'degraded') &&
    (raw.reason === undefined ||
      (typeof raw.reason === 'string' &&
        /^(unsupported-locale|missing-grid|zero-valid-parses|tracker-error|adapter-error|stall|batch-cap|missing-boundary|disabled|storage_full)$/.test(
          raw.reason,
        )))
  );
}
export type RowState = 'hidden' | 'next' | null;
export function isRowState(value: unknown): value is RowState {
  return value === 'hidden' || value === 'next' || value === null;
}
export type RowProbe = { v: 1; type: 'getHomeRows'; loadId: string; epoch: number; ids: string[] };
export function isRowProbe(raw: unknown): raw is RowProbe {
  return (
    isPlainObject(raw) &&
    raw.v === MESSAGE_VERSION &&
    raw.type === 'getHomeRows' &&
    isValidLoadId(raw.loadId) &&
    isPositiveInt(raw.epoch) &&
    Array.isArray(raw.ids) &&
    raw.ids.length <= REMOVED_PAGE_SIZE &&
    raw.ids.every(isValidVideoId)
  );
}
export function isHomeProbe(raw: unknown): raw is typeof HOME_PROBE {
  return isPlainObject(raw) && raw.v === MESSAGE_VERSION && raw.type === HOME_PROBE.type;
}

export function isStorageFullNotice(raw: unknown, loadId: string) {
  return (
    isPlainObject(raw) &&
    raw.v === MESSAGE_VERSION &&
    raw.type === 'storageFull' &&
    isValidLoadId(raw.loadId) &&
    raw.loadId === loadId
  );
}
export function isStorageFullFailure(raw: unknown) {
  return (
    isPlainObject(raw) &&
    raw.ok === false &&
    raw.code === 'storage_full' &&
    raw.storageFull === true
  );
}

export interface ImpressionItem {
  readonly title?: string;
  readonly videoId: string;
  readonly ch: string | null;
  readonly chn: string | null;
}

export interface GetLoadSnapshotMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'getLoadSnapshot';
  readonly retry?: true;
  readonly loadId: string;
}

export interface ServedMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'served';
  readonly loadId: string;
  readonly epoch: number;
  readonly seq: 0;
  readonly videoIds: readonly string[];
}

export interface ImpressionsMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'impressions';
  readonly loadId: string;
  readonly epoch: number;
  readonly seq: number;
  readonly items: readonly ImpressionItem[];
}

export interface SuppressedMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'suppressed';
  readonly loadId: string;
  readonly epoch: number;
  readonly seq: number;
  readonly videoIds: readonly string[];
  // Parallel to videoIds. Earlier content scripts send only IDs.
  readonly titles?: readonly string[];
}

export interface ExemptMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'exempt';
  readonly loadId: string;
  readonly epoch: number;
  readonly seq: number;
  readonly videoId: string;
  readonly ch: string | null;
  readonly chn: string | null;
  readonly reason: ExemptReason;
}

export type ShieldFailure = 'incognito_not_allowed' | 'policy_blocked' | 'failed';
export type ShieldResult =
  | { readonly ok: true; readonly type?: never }
  | { readonly ok: false; readonly reason: ShieldFailure };

/** A generic writer acknowledgement must never authorize a Shield exemption. */
export function readShieldResult(raw: unknown): ShieldResult {
  if (isPlainObject(raw)) {
    if (raw.ok === true && Object.keys(raw).length === 1) return { ok: true };
    if (
      raw.ok === false &&
      (raw.reason === 'incognito_not_allowed' || raw.reason === 'policy_blocked')
    )
      return { ok: false, reason: raw.reason };
  }
  return { ok: false, reason: 'failed' };
}

export interface OpenShieldMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'openShield';
  readonly videoId: string;
}

export interface HealthMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'health';
  readonly loadId: string;
  readonly status: 'ok' | 'degraded';
  readonly reason?: string;
}

export interface GetStatsMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'getStats';
}

export interface GetSettingsMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'getSettings';
}
export interface UpdateSettingsMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'updateSettings';
  readonly epoch: number;
  readonly patch: SettingsPatch;
}

export interface ResetHiddenMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'resetHidden';
  readonly epoch: number;
}

export interface DeleteAllMessage {
  readonly v: typeof MESSAGE_VERSION;
  readonly type: 'deleteAll';
  readonly epoch: number;
}

export type RemovedMessage =
  | { v: 1; type: 'getRemoved'; offset: number }
  | { v: 1; type: 'unhide'; videoId: string; hiddenAt: number; epoch: number };
export interface RemovedRow {
  state?: RowState;
  videoId: string;
  hiddenAt: number;
  title: string;
  channel: string | null;
}

export function isRestoreNotice(
  raw: unknown,
  loadId: string,
): raw is { videoId: string; epoch: number } {
  return (
    isPlainObject(raw) &&
    raw.v === MESSAGE_VERSION &&
    raw.type === 'restore' &&
    raw.loadId === loadId &&
    isValidVideoId(raw.videoId) &&
    isPositiveInt(raw.epoch)
  );
}

export type NewHomeMessage =
  | RemovedMessage
  | GetLoadSnapshotMessage
  | ServedMessage
  | ImpressionsMessage
  | SuppressedMessage
  | ExemptMessage
  | OpenShieldMessage
  | HealthMessage
  | GetSettingsMessage
  | GetStatsMessage
  | UpdateSettingsMessage
  | ResetHiddenMessage
  | DeleteAllMessage;

export type ValidationResult =
  | { readonly ok: true; readonly message: NewHomeMessage }
  | { readonly ok: false; readonly error: string };

const EXEMPT_REASONS = new Set<ExemptReason>(['click', 'shield', 'watched', 'unhide']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidLoadId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_LOAD_ID_LENGTH &&
    /^[A-Za-z0-9_.:-]+$/.test(value)
  );
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function validateVideoIdArray(
  raw: unknown,
  maxLen: number,
  fieldName: string,
): { ok: true; ids: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${fieldName} must be an array` };
  }
  if (raw.length > maxLen) {
    return { ok: false, error: `${fieldName} exceeds max length ${maxLen}` };
  }
  const ids: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const id = raw[i];
    if (!isValidVideoId(id)) {
      return { ok: false, error: `${fieldName}[${i}] is not a valid 11-char videoId` };
    }
    ids.push(id);
  }
  return { ok: true, ids };
}

export function buildShieldWatchUrl(videoId: string): string {
  if (!isValidVideoId(videoId)) {
    throw new Error('Invalid videoId for Shield watch URL');
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export function validateMessage(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Message must be a plain object' };
  }
  if (raw.v !== MESSAGE_VERSION) {
    return { ok: false, error: `Unsupported message version: ${String(raw.v)}` };
  }
  if (typeof raw.type !== 'string') {
    return { ok: false, error: 'Missing message type' };
  }

  switch (raw.type) {
    case 'getLoadSnapshot': {
      if (!isValidLoadId(raw.loadId)) {
        return { ok: false, error: 'Invalid loadId' };
      }
      if (raw.retry !== undefined && raw.retry !== true)
        return { ok: false, error: 'Invalid retry' };
      return {
        ok: true,
        message: {
          v: MESSAGE_VERSION,
          type: 'getLoadSnapshot',
          loadId: raw.loadId,
          ...(raw.retry ? { retry: true as const } : {}),
        },
      };
    }

    case 'served': {
      if (!isValidLoadId(raw.loadId)) return { ok: false, error: 'Invalid loadId' };
      if (!isPositiveInt(raw.epoch)) return { ok: false, error: 'Invalid epoch' };
      if (raw.seq !== 0) return { ok: false, error: 'served message must have seq === 0' };
      const idsRes = validateVideoIdArray(raw.videoIds, MAX_SERVED_BATCH_IDS, 'videoIds');
      if (!idsRes.ok) return idsRes;
      return {
        ok: true,
        message: {
          v: MESSAGE_VERSION,
          type: 'served',
          loadId: raw.loadId,
          epoch: raw.epoch,
          seq: 0,
          videoIds: idsRes.ids,
        },
      };
    }

    case 'impressions': {
      if (!isValidLoadId(raw.loadId)) return { ok: false, error: 'Invalid loadId' };
      if (!isPositiveInt(raw.epoch)) return { ok: false, error: 'Invalid epoch' };
      if (!isPositiveInt(raw.seq))
        return { ok: false, error: 'impressions seq must be integer >= 1' };
      if (!Array.isArray(raw.items)) return { ok: false, error: 'items must be an array' };
      if (raw.items.length > MAX_IMPRESSION_BATCH_ITEMS) {
        return { ok: false, error: `items exceeds max length ${MAX_IMPRESSION_BATCH_ITEMS}` };
      }
      const items: ImpressionItem[] = [];
      for (let i = 0; i < raw.items.length; i++) {
        const entry = raw.items[i];
        if (!isPlainObject(entry) || !isValidVideoId(entry.videoId)) {
          return { ok: false, error: `items[${i}].videoId is invalid` };
        }
        const title = boundedTitle(entry.title);
        items.push({
          ...(title && { title }),
          videoId: entry.videoId,
          ch: normalizeChannelField(entry.ch),
          chn: normalizeChannelField(entry.chn),
        });
      }
      return {
        ok: true,
        message: {
          v: MESSAGE_VERSION,
          type: 'impressions',
          loadId: raw.loadId,
          epoch: raw.epoch,
          seq: raw.seq,
          items,
        },
      };
    }

    case 'suppressed': {
      if (!isValidLoadId(raw.loadId)) return { ok: false, error: 'Invalid loadId' };
      if (!isPositiveInt(raw.epoch)) return { ok: false, error: 'Invalid epoch' };
      if (!isPositiveInt(raw.seq))
        return { ok: false, error: 'suppressed seq must be integer >= 1' };
      const idsRes = validateVideoIdArray(raw.videoIds, MAX_SUPPRESSED_BATCH_IDS, 'videoIds');
      if (!idsRes.ok) return idsRes;
      const { titles } = raw;
      if (
        titles !== undefined &&
        (!Array.isArray(titles) ||
          titles.length !== idsRes.ids.length ||
          !titles.every((title) => typeof title === 'string' && boundedTitle(title) === title))
      ) {
        return { ok: false, error: 'Invalid suppression titles' };
      }
      return {
        ok: true,
        message: {
          v: MESSAGE_VERSION,
          type: 'suppressed',
          ...(titles && { titles }),
          loadId: raw.loadId,
          epoch: raw.epoch,
          seq: raw.seq,
          videoIds: idsRes.ids,
        },
      };
    }

    case 'exempt': {
      if (!isValidLoadId(raw.loadId)) return { ok: false, error: 'Invalid loadId' };
      if (!isPositiveInt(raw.epoch)) return { ok: false, error: 'Invalid epoch' };
      if (!isPositiveInt(raw.seq)) return { ok: false, error: 'exempt seq must be integer >= 1' };
      if (!isValidVideoId(raw.videoId)) return { ok: false, error: 'Invalid videoId' };
      if (typeof raw.reason !== 'string' || !EXEMPT_REASONS.has(raw.reason as ExemptReason)) {
        return { ok: false, error: 'Invalid exempt reason' };
      }
      return {
        ok: true,
        message: {
          v: MESSAGE_VERSION,
          type: 'exempt',
          loadId: raw.loadId,
          epoch: raw.epoch,
          seq: raw.seq,
          videoId: raw.videoId,
          ch: normalizeChannelField(raw.ch),
          chn: normalizeChannelField(raw.chn),
          reason: raw.reason as ExemptReason,
        },
      };
    }

    case 'openShield': {
      if (!isValidVideoId(raw.videoId)) {
        return { ok: false, error: 'Invalid videoId' };
      }
      return {
        ok: true,
        message: { v: MESSAGE_VERSION, type: 'openShield', videoId: raw.videoId },
      };
    }

    case 'health': {
      if (!isValidLoadId(raw.loadId)) return { ok: false, error: 'Invalid loadId' };
      if (raw.status !== 'ok' && raw.status !== 'degraded') {
        return { ok: false, error: 'Invalid health status' };
      }
      if (raw.reason !== undefined && (typeof raw.reason !== 'string' || raw.reason.length > 128)) {
        return { ok: false, error: 'Invalid health reason' };
      }
      return {
        ok: true,
        message: {
          v: MESSAGE_VERSION,
          type: 'health',
          loadId: raw.loadId,
          status: raw.status,
          ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        },
      };
    }

    case 'getRemoved':
      if (
        typeof raw.offset !== 'number' ||
        !Number.isSafeInteger(raw.offset) ||
        raw.offset < 0 ||
        raw.offset >= MAX_HIDDEN_IDS ||
        raw.offset % REMOVED_PAGE_SIZE !== 0
      )
        return { ok: false, error: 'Invalid removed page' };
      return { ok: true, message: { v: MESSAGE_VERSION, type: raw.type, offset: raw.offset } };
    case 'unhide':
      if (!isValidVideoId(raw.videoId) || !isPositiveInt(raw.epoch) || !isPositiveInt(raw.hiddenAt))
        return { ok: false, error: 'Invalid hide cycle' };
      return {
        ok: true,
        message: {
          v: MESSAGE_VERSION,
          type: raw.type,
          videoId: raw.videoId,
          epoch: raw.epoch,
          hiddenAt: raw.hiddenAt,
        },
      };
    case 'getStats':
      return { ok: true, message: { v: MESSAGE_VERSION, type: 'getStats' } };

    case 'getSettings':
      return { ok: true, message: { v: MESSAGE_VERSION, type: 'getSettings' } };
    case 'resetHidden':
    case 'deleteAll':
      if (!isPositiveInt(raw.epoch)) return { ok: false, error: 'Invalid epoch' };
      return { ok: true, message: { v: MESSAGE_VERSION, type: raw.type, epoch: raw.epoch } };
    case 'updateSettings':
      if (!isPositiveInt(raw.epoch) || !isSettingsPatch(raw.patch))
        return { ok: false, error: 'Invalid settings edit' };
      return {
        ok: true,
        message: {
          v: MESSAGE_VERSION,
          type: 'updateSettings',
          epoch: raw.epoch,
          patch: { ...raw.patch },
        },
      };

    default:
      return { ok: false, error: `Unknown message type: ${raw.type}` };
  }
}
type UiReply<T extends 'getRemoved' | 'getStats' | 'getSettings' | 'updateSettings'> = Extract<
  import('./writer').WriterResponse,
  { ok: true; type: T }
>;

export function isRemovedReply(raw: unknown): raw is UiReply<'getRemoved'> {
  if (
    !isPlainObject(raw) ||
    raw.ok !== true ||
    raw.type !== 'getRemoved' ||
    !isPositiveInt(raw.epoch)
  )
    return false;
  const { offset, total, rows } = raw;
  return (
    typeof offset === 'number' &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    offset % REMOVED_PAGE_SIZE === 0 &&
    typeof total === 'number' &&
    Number.isSafeInteger(total) &&
    total >= 0 &&
    total <= MAX_HIDDEN_IDS &&
    (offset === 0 || offset < total) &&
    Array.isArray(rows) &&
    rows.length === Math.min(REMOVED_PAGE_SIZE, total - offset) &&
    rows.every(
      (row: unknown) =>
        isPlainObject(row) &&
        isValidVideoId(row.videoId) &&
        isPositiveInt(row.hiddenAt) &&
        (row.state === undefined || isRowState(row.state)) &&
        typeof row.title === 'string' &&
        boundedTitle(row.title) === row.title &&
        (row.channel === null || typeof row.channel === 'string'),
    )
  );
}

function validSettings(raw: unknown) {
  return isSettingsPatch(raw) && Object.keys(raw).length === Object.keys(DEFAULT_SETTINGS).length;
}

export function isSettingsRead(raw: unknown): raw is UiReply<'getSettings'> {
  return (
    isPlainObject(raw) &&
    raw.ok === true &&
    raw.type === 'getSettings' &&
    typeof raw.storageFull === 'boolean' &&
    isPositiveInt(raw.epoch) &&
    validSettings(raw.settings)
  );
}

export function isActionReply(
  raw: unknown,
  type: 'deleteAll' | 'resetHidden' | 'unhide',
  epoch: number,
): raw is { ok: true; storageFull?: boolean; epoch: number } {
  return (
    isPlainObject(raw) &&
    raw.ok === true &&
    raw.type === type &&
    (raw.storageFull === undefined || typeof raw.storageFull === 'boolean') &&
    isPositiveInt(raw.epoch) &&
    raw.epoch === epoch + (type === 'deleteAll' ? 1 : 0)
  );
}

export function isSettingsReply(raw: unknown): raw is UiReply<'updateSettings'> {
  return (
    isPlainObject(raw) &&
    raw.ok === true &&
    raw.type === 'updateSettings' &&
    (raw.storageFull === undefined || typeof raw.storageFull === 'boolean') &&
    isPositiveInt(raw.epoch) &&
    validSettings(raw.settings)
  );
}

function ratio(value: unknown) {
  return value === null || (typeof value === 'number' && value >= 0 && value <= 1);
}

export function isStatsReply(raw: unknown): raw is UiReply<'getStats'> {
  if (
    !isPlainObject(raw) ||
    raw.ok !== true ||
    raw.type !== 'getStats' ||
    typeof raw.removedCount !== 'number' ||
    !Number.isSafeInteger(raw.removedCount) ||
    raw.removedCount < 0 ||
    raw.removedCount > MAX_HIDDEN_IDS ||
    !isPositiveInt(raw.epoch) ||
    !Number.isInteger(raw.tabId) ||
    !validSettings(raw.settings) ||
    typeof raw.storageFull !== 'boolean'
  )
    return false;
  const { stats, tabHealth } = raw;
  if (
    tabHealth !== null &&
    !(isPlainObject(tabHealth) && isHomeHealth(tabHealth) && Number.isFinite(tabHealth.updatedAt))
  )
    return false;
  return (
    isPlainObject(stats) &&
    typeof stats.hidden7d === 'number' &&
    Number.isSafeInteger(stats.hidden7d) &&
    stats.hidden7d >= 0 &&
    ratio(stats.freshLatest) &&
    ratio(stats.fresh7d) &&
    Array.isArray(stats.pushy) &&
    stats.pushy.length <= PUSHY_CHANNEL_LIMIT &&
    stats.pushy.every(
      (row: unknown) =>
        isPlainObject(row) &&
        typeof row.key === 'string' &&
        typeof row.name === 'string' &&
        isPositiveInt(row.impressions),
    )
  );
}
