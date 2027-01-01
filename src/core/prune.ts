import { toLocalDateKey } from './clock';
import {
  STORAGE_KEYS,
  isPlainObject,
  isVideoStorageKey,
  parseHiddenIndex,
  parseReceiptsMap,
  parseStatsDays,
  type ChannelDayStats,
  type HiddenIndex,
  type LoadReceipt,
  type ReceiptsMap,
  type StatsDays,
  type VideoRecord,
  utf8ByteLength,
  videoStorageKey,
} from './model';
import {
  IDLE_PRUNE_AGE_MS,
  MAX_CHANNELS_PER_DAY,
  MAX_HIDDEN_IDS,
  MAX_RECEIPTS,
  MAX_RECEIPT_IDS,
  MAX_STATS_DAYS,
  MAX_TRACKED_VIDEOS,
  RECEIPT_TTL_MS,
  STORAGE_SOFT_CAP_BYTES,
  STATS_WINDOW_DAYS,
} from './settings';

export function pruneReceipts(
  receipts: ReceiptsMap,
  nowMs: number,
  preserveLoadId?: string,
): ReceiptsMap {
  let preserved: { loadId: string; receipt: LoadReceipt } | null = null;
  const others: Array<{ loadId: string; receipt: LoadReceipt; index: number }> = [];

  for (const [index, [loadId, receipt]] of Object.entries(receipts).entries()) {
    if (nowMs - receipt.at > RECEIPT_TTL_MS) {
      continue;
    }
    if (preserveLoadId !== undefined && loadId === preserveLoadId) {
      preserved = { loadId, receipt };
    } else {
      others.push({ loadId, receipt, index });
    }
  }

  others.sort((a, b) => {
    const aOrd = a.receipt.ord ?? 0;
    const bOrd = b.receipt.ord ?? 0;
    if (bOrd !== aOrd) return bOrd - aOrd;
    if (b.receipt.at !== a.receipt.at) return b.receipt.at - a.receipt.at;
    return b.index - a.index;
  });

  const otherLimit = Math.max(0, MAX_RECEIPTS - (preserved ? 1 : 0));
  const kept = preserved
    ? [preserved, ...others.slice(0, otherLimit)]
    : others.slice(0, otherLimit);

  const next: ReceiptsMap = {};
  for (const { loadId, receipt } of kept) {
    next[loadId] = {
      ...receipt,
      seen: receipt.seen.slice(-MAX_RECEIPT_IDS),
      clicked: receipt.clicked.slice(-MAX_RECEIPT_IDS),
    };
  }
  return next;
}

function pruneDayChannels(
  channels: Record<string, ChannelDayStats>,
  maxChannels: number = MAX_CHANNELS_PER_DAY,
): Record<string, ChannelDayStats> {
  const entries = Object.entries(channels);
  if (entries.length <= maxChannels) {
    return channels;
  }
  entries.sort((a, b) => {
    if (b[1].imp !== a[1].imp) return b[1].imp - a[1].imp;
    if (b[1].lastImp !== a[1].lastImp) return b[1].lastImp - a[1].lastImp;
    return a[0].localeCompare(b[0]);
  });
  const kept: Record<string, ChannelDayStats> = {};
  for (const [key, value] of entries.slice(0, maxChannels)) {
    kept[key] = value;
  }
  return kept;
}

export function pruneStatsDays(days: StatsDays, maxDays: number = MAX_STATS_DAYS): StatsDays {
  const sortedKeys = Object.keys(days).sort().slice(-maxDays);
  const next: StatsDays = {};
  for (const key of sortedKeys) {
    const day = days[key];
    if (!day) continue;
    next[key] = {
      ...day,
      ch: pruneDayChannels(day.ch),
    };
  }
  return next;
}

export function pruneExpiredHides(
  hiddenIndex: HiddenIndex,
  hideDurationMs: number,
  nowMs: number,
): { hiddenIndex: HiddenIndex; expiredIds: string[] } {
  const next: HiddenIndex = {};
  const expiredIds: string[] = [];

  for (const [videoId, hiddenAtMs] of Object.entries(hiddenIndex)) {
    if (nowMs >= hiddenAtMs + hideDurationMs) {
      expiredIds.push(videoId);
    } else {
      next[videoId] = hiddenAtMs;
    }
  }

  return { hiddenIndex: next, expiredIds };
}

/**
 * Prunes disposable v:* records:
 * 1) Removes records not in hiddenIndex whose last impression is > 30 days old.
 * 2) If total exceeds MAX_TRACKED_VIDEOS (10,000), evicts oldest non-hidden records by `l`.
 * Never removes active hiddenIndex entries or exemptIndex entries.
 */
export function pruneVideoRecords(
  videos: Record<string, VideoRecord>,
  hiddenIndex: HiddenIndex,
  nowMs: number,
  maxTracked: number = MAX_TRACKED_VIDEOS,
): { kept: Record<string, VideoRecord>; removedKeys: string[] } {
  const removedKeys: string[] = [];
  const remaining: Array<[string, VideoRecord]> = [];

  for (const [videoId, rec] of Object.entries(videos)) {
    const isActivelyHidden = hiddenIndex[videoId] !== undefined;
    if (!isActivelyHidden && nowMs - rec.l > IDLE_PRUNE_AGE_MS) {
      removedKeys.push(videoStorageKey(videoId));
    } else {
      remaining.push([videoId, rec]);
    }
  }

  if (remaining.length > maxTracked) {
    const hiddenEntries: Array<[string, VideoRecord]> = [];
    const disposableEntries: Array<[string, VideoRecord]> = [];
    for (const entry of remaining) {
      if (hiddenIndex[entry[0]] !== undefined) {
        hiddenEntries.push(entry);
      } else {
        disposableEntries.push(entry);
      }
    }

    disposableEntries.sort((a, b) => b[1].l - a[1].l);
    const keepDisposableCount = Math.max(0, maxTracked - hiddenEntries.length);
    const evicted = disposableEntries.slice(keepDisposableCount);
    for (const [videoId] of evicted) {
      removedKeys.push(videoStorageKey(videoId));
    }

    const kept: Record<string, VideoRecord> = {};
    for (const [videoId, rec] of hiddenEntries) {
      kept[videoId] = rec;
    }
    for (const [videoId, rec] of disposableEntries.slice(0, keepDisposableCount)) {
      kept[videoId] = rec;
    }
    return { kept, removedKeys };
  }

  const kept: Record<string, VideoRecord> = {};
  for (const [videoId, rec] of remaining) {
    kept[videoId] = rec;
  }
  return { kept, removedKeys };
}

/**
 * Estimates Chrome chrome.storage.local.getBytesInUse(null) for a storage map:
 * sum of UTF-8 byte lengths of each key + JSON-serialized value.
 */
export function estimateStorageBytes(store: Record<string, unknown>): number {
  let total = 0;
  for (const [key, value] of Object.entries(store)) {
    if (value === undefined) continue;
    // Native local storage counts schema integers beyond signed int32 as
    // doubles. Chrome 161 uses a decimal suffix for long durations and
    // exponential notation for epoch milliseconds, dropping trailing zeros.
    const json = JSON.stringify(value, (_, field: unknown) => {
      if (typeof field === 'number' && Number.isSafeInteger(field) && field > 0x7fffffff) {
        total += field >= 1e12 ? field.toExponential().length - String(field).length : 2;
      }
      return field;
    });
    total +=
      utf8ByteLength(key) +
      utf8ByteLength(json.replaceAll('<', '\\u003C').replace(/[\u2028\u2029]/g, '\\u2028'));
  }
  return total;
}

export function shouldMarkStorageFull(
  bytesInUse: number,
  softCapBytes: number = STORAGE_SOFT_CAP_BYTES,
): boolean {
  return bytesInUse >= softCapBytes;
}

export interface HideAdmissionInput {
  readonly bytesInUse: number;
  readonly storageFull: boolean;
  readonly hiddenCount: number;
  readonly softCapBytes?: number;
  readonly maxHiddenIds?: number;
}

export interface HideAdmissionDecision {
  readonly allowNewHide: boolean;
  readonly nextStorageFull: boolean;
  readonly reason: 'ok' | 'storage_full' | 'soft_cap_reached' | 'hidden_cap_reached';
}

/**
 * Pure protection-first admission gate for creating new hides.
 * Never evicts exemptIndex or active hiddenIndex; stops adding new hides when
 * storageFull is already active, bytesInUse reaches the 4.5 MB soft cap, or
 * active hiddenIndex reaches MAX_HIDDEN_IDS (5,000).
 */
export function evaluateHideAdmission(input: HideAdmissionInput): HideAdmissionDecision {
  const softCapBytes = input.softCapBytes ?? STORAGE_SOFT_CAP_BYTES;
  const maxHiddenIds = input.maxHiddenIds ?? MAX_HIDDEN_IDS;

  if (input.storageFull) {
    return { allowNewHide: false, nextStorageFull: true, reason: 'storage_full' };
  }
  if (shouldMarkStorageFull(input.bytesInUse, softCapBytes)) {
    return { allowNewHide: false, nextStorageFull: true, reason: 'soft_cap_reached' };
  }
  if (input.hiddenCount >= maxHiddenIds) {
    return { allowNewHide: false, nextStorageFull: true, reason: 'hidden_cap_reached' };
  }
  return { allowNewHide: true, nextStorageFull: false, reason: 'ok' };
}

/** Compute one bounded retry from committed data plus the failed atomic delta. */
export function planEmergencyPrune(
  stored: Record<string, unknown>,
  pending: Record<string, unknown>,
  now: number,
  epoch: number,
  bytes: number,
  quota: number,
) {
  const retry = { ...pending };
  const merged = { ...stored, ...pending };
  const rawStats = merged[STORAGE_KEYS.statsDays];
  const stats = isPlainObject(rawStats) ? { ...rawStats } : parseStatsDays(rawStats);
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - STATS_WINDOW_DAYS + 1);
  const firstDay = toLocalDateKey(cutoff.getTime());
  for (const day of Object.keys(stats).sort()) {
    if (day >= firstDay) break;
    delete stats[day];
    retry[STORAGE_KEYS.statsDays] = stats;
  }
  const rawReceipts = merged[STORAGE_KEYS.receipts];
  const receipts = isPlainObject(rawReceipts) ? { ...rawReceipts } : parseReceiptsMap(rawReceipts);
  for (const id of Object.keys(receipts).sort()) {
    const receipt = receipts[id];
    if (
      isPlainObject(receipt) &&
      receipt.epoch === epoch &&
      typeof receipt.at === 'number' &&
      now - receipt.at <= RECEIPT_TTL_MS
    )
      continue;
    delete receipts[id];
    retry[STORAGE_KEYS.receipts] = receipts;
  }
  const replaced = Object.fromEntries(Object.keys(retry).map((key) => [key, stored[key]]));
  // If the browser reports pressure below its advertised limit, free at
  // least one record unless the maps already shrink the write.
  const delta = estimateStorageBytes(retry) - estimateStorageBytes(replaced);
  let needed = bytes + delta - quota;
  if (needed <= 0 && delta >= 0) needed = 1;
  // Optional labels are disposable even when the cycle itself is protected.
  for (const [key, value] of Object.entries(merged)) {
    if (needed <= 0) break;
    if (!isVideoStorageKey(key) || !isPlainObject(value) || typeof value.title !== 'string')
      continue;
    const record = { ...value };
    delete record.title;
    retry[key] = record;
    needed -= estimateStorageBytes({ [key]: value }) - estimateStorageBytes({ [key]: record });
  }
  const protectedIds = {
    ...parseHiddenIndex(stored.hiddenIndex),
    ...parseHiddenIndex(pending.hiddenIndex),
  };
  const candidates: Array<{ key: string; lastSeen: number }> = [];
  for (const [key, value] of Object.entries(stored)) {
    if (!isVideoStorageKey(key) || key in pending || key.slice(2) in protectedIds) continue;
    if (!isPlainObject(value) || typeof value.l !== 'number' || !Number.isFinite(value.l)) continue;
    candidates.push({ key, lastSeen: value.l });
  }
  // Ordering by last impression also puts every idle record first.
  candidates.sort(
    (a, b) => a.lastSeen - b.lastSeen || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  const remove: string[] = [];
  for (const { key } of candidates) {
    if (needed <= 0) break;
    remove.push(key);
    needed -= estimateStorageBytes({ [key]: stored[key] });
  }
  return { retry, remove };
}
