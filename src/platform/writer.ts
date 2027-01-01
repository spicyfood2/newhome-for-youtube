import { toLocalDateKey, type Clock } from '../core/clock';
import { LOG_KEY, isCode, type DiagnosticCommand, type Details } from '../core/diagnostics';
import { createDiagnostics, type DiagnosticReply } from './diagnostics';
import { addImpressions, canonicalChannel, projectStats, type FeedStats } from '../core/stats';
import { planMigration } from '../core/migrations';
import {
  assertNever,
  boundedTitle,
  isValidVideoId,
  normalizeChannelField,
  parseExemptIndex,
  parseHiddenIndex,
  parseReceiptsMap,
  parseStatsDays,
  parseStatsLastLoad,
  parseVideoRecord,
  EXEMPT_REASON_TO_CODE,
  STORAGE_KEYS,
  createDefaultLastLoad,
  createEmptyDayStats,
  isVideoStorageKey,
  videoStorageKey,
  type ExemptIndex,
  type HiddenIndex,
  type LoadReceipt,
  type MetaRecord,
  type ReceiptsMap,
  type StatsDays,
  type StatsLastLoad,
  type VideoRecord,
} from '../core/model';
import {
  estimateStorageBytes,
  planEmergencyPrune,
  pruneReceipts,
  pruneStatsDays,
  pruneVideoRecords,
  shouldMarkStorageFull,
} from '../core/prune';
import {
  IDLE_PRUNE_AGE_MS,
  MAX_EXEMPT_IDS,
  REMOVED_PAGE_SIZE,
  LOCAL_QUOTA_BYTES,
  MAX_TRACKED_VIDEOS,
  RECEIPT_TTL_MS,
  STORAGE_SOFT_CAP_BYTES,
  clampSettings,
  mergeSettings,
  isSettingsPatch,
  type Settings,
} from '../core/settings';
import {
  admitHides,
  applyImpressions,
  clearCycles,
  expireHides,
  recordSuppressions,
  snapshotCycles,
} from '../core/transitions';
import {
  type HomeHealth,
  type RemovedRow,
  type NewHomeMessage,
  type ShieldResult,
} from './messages';
import { isLocalQuotaError, type StorageBackend } from './store';

function videoRecords(raw: Record<string, unknown>): Record<string, VideoRecord> {
  const videos: Record<string, VideoRecord> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isVideoStorageKey(key)) continue;
    const parsed = parseVideoRecord(value);
    if (parsed) videos[key.slice(2)] = parsed;
  }
  return videos;
}

function discardTitles(raw: Record<string, unknown>) {
  const changes: Record<string, VideoRecord> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isVideoStorageKey(key)) continue;
    const parsed = parseVideoRecord(value);
    if (!parsed?.title) continue;
    const video = { ...parsed };
    delete video.title;
    changes[key] = video;
  }
  return changes;
}

function stageVideos(updates: Record<string, unknown>, changes: Record<string, VideoRecord>) {
  for (const [id, record] of Object.entries(changes)) updates[videoStorageKey(id)] = record;
}

interface TabHealthEntry extends HomeHealth {
  updatedAt: number;
}

class StorageFullError extends Error {}
export type WriterResponse = { readonly storageFull?: boolean } & (
  | ShieldResult
  | {
      ok: true;
      type: 'getRemoved';
      epoch: number;
      total: number;
      offset: number;
      rows: RemovedRow[];
    }
  | { ok: true; type: 'unhide'; epoch: number }
  | {
      readonly ok: true;
      readonly type: 'getLoadSnapshot';
      readonly epoch: number;
      readonly enabled: boolean;
      readonly shieldEnabled: boolean;
      readonly dwellMs: number;
      readonly visibleFloor: number;
      readonly hideDurationMs: number;
      readonly storageFull: boolean;
      readonly hiddenIds: string[];
    }
  | {
      readonly ok: true;
      readonly type: 'served';
      readonly deduped: boolean;
      readonly fresh: number;
      readonly served: number;
    }
  | {
      readonly ok: true;
      readonly type: 'impressions';
      readonly deduped: boolean;
      readonly applied: number;
    }
  | { readonly ok: true; readonly type: 'suppressed'; readonly deduped: boolean }
  | { readonly ok: true; readonly type: 'exempt'; readonly deduped: boolean }
  | { readonly ok: true; readonly type: 'health' }
  | {
      readonly ok: true;
      readonly type: 'getSettings';
      readonly logging?: boolean;
      readonly storageFull: boolean;
      readonly settings: Settings;
      readonly epoch: number;
    }
  | {
      readonly ok: true;
      readonly type: 'updateSettings';
      readonly settings: Settings;
      readonly epoch: number;
    }
  | { readonly ok: true; readonly type: 'resetHidden'; readonly epoch: number }
  | { readonly ok: true; readonly type: 'deleteAll'; readonly epoch: number }
  | {
      readonly ok: true;
      readonly type: 'getStats';
      readonly removedCount: number;
      readonly diagnostic?: { generation: string; id: string };
      readonly epoch: number;
      readonly storageFull: boolean;
      readonly settings: Settings;
      readonly stats: FeedStats;
      readonly tabId: number | null;
      readonly tabHealth: TabHealthEntry | null;
    }
  | { readonly ok: false; readonly staleEpoch: true; readonly currentEpoch: number }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
      readonly storageFull?: boolean;
    }
);

export interface StorageWriterOptions {
  readonly onRestore?: (videoId: string, epoch: number) => void;
  readonly onStorageFull?: () => void;
  readonly openShield?: (videoId: string) => Promise<ShieldResult>;
  readonly storage: StorageBackend;
  readonly clock: Clock;
  /** Optional hook invoked after initialize for test observation. */
  readonly onInitialized?: () => void;
  /** Optional override for the soft-cap byte threshold (defaults to STORAGE_SOFT_CAP_BYTES). */
  readonly softCapBytes?: number;
}

export interface StorageWriter {
  diagnostics(message: DiagnosticCommand): Promise<DiagnosticReply>;
  dispatch(
    message: NewHomeMessage,
    tabId?: number | null,
    activeLoadId?: string | HomeHealth,
    probe?: ProbeTrace,
  ): Promise<WriterResponse>;
  clearTabHealth(tabId: number): void;
}

export interface ProbeTrace {
  generation: string;
  details: Required<Pick<Details, 'id' | 'ms' | 'code'>>;
}

/**
 * Single-writer serialized FIFO queue for chrome.storage.local.
 * - Awaits cold-start ensureInitialized() inside the queue before the first reduction.
 * - Enforces load handshake: getLoadSnapshot -> served (seq:0) -> seq >= 1.
 * - Rejects missing/evicted receipts and out-of-order seq >= 1 without mutating state.
 * - Persists bounded per-load receipts atomically alongside state updates.
 * - Enforces MAX_TRACKED_VIDEOS (10k), MAX_EXEMPT_IDS (20k), and protection-first soft cap.
 * - Rejects stale batches whose epoch !== meta.epoch.
 * - Recovers cleanly if any individual task rejects.
 */
export function createStorageWriter(options: StorageWriterOptions): StorageWriter {
  const { storage, clock } = options;
  const softCapBytes = options.softCapBytes ?? STORAGE_SOFT_CAP_BYTES;
  let initialized = false;
  let needsPostWriteReconcile = false;
  let tail: Promise<unknown> = Promise.resolve();
  const diagnostics = createDiagnostics(storage, clock, softCapBytes, (work) => {
    void enqueue(work).catch(() => {});
  });
  const tabHealth = new Map<number, TabHealthEntry>();
  // Keep retry snapshots only for live receipts. Never persist a copy of the index per tab.
  const frozen = new Map<string, HiddenIndex>();

  let full = false;
  let bootstrapMeta: MetaRecord | undefined;
  function setFull(value: boolean) {
    if (value === full) return;
    full = value;
    if (value) options.onStorageFull?.();
  }

  async function latch(meta: MetaRecord) {
    setFull(true);
    if (meta.storageFull) return;
    // Never run the flag write through recovery. Remain stopped even when
    // the backend cannot persist the smaller boolean.
    try {
      await storage.set({ meta: { ...meta, storageFull: true } });
    } catch {
      /* Worker latch survives until recovery or cold-start pressure check. */
    }
  }

  async function commit(updates: Record<string, unknown>) {
    try {
      await storage.set(updates);
    } catch (error) {
      if (!isLocalQuotaError(error)) throw error;
      diagnostics.log('storage.error', { code: 'quota' });
      // Reclaim the disposable ring before planning the single atomic retry.
      const reclaimed = await diagnostics.reclaim();
      const stored = await storage.get(null);
      const meta = planMigration(stored, clock).meta;
      const bytes = await storage.getBytesInUse(null);
      const quota = storage.quotaBytes ?? LOCAL_QUOTA_BYTES;
      const fits =
        reclaimed &&
        bytes -
          (await storage.getBytesInUse(Object.keys(updates))) +
          estimateStorageBytes(updates) <=
          quota;
      const { retry, remove } = fits
        ? { retry: updates, remove: [] }
        : planEmergencyPrune(stored, updates, clock.now(), meta.epoch, bytes, quota);
      if (remove.length) {
        try {
          await storage.remove(remove);
        } catch {
          await latch(meta);
          throw new StorageFullError();
        }
      }
      try {
        // Retry only the uncommitted write. The reducer and receipt sequence
        // have already run once, and must not be replayed.
        await storage.set(retry);
      } catch (rejection) {
        if (!isLocalQuotaError(rejection)) throw rejection;
        await latch(meta);
        throw new StorageFullError();
      }
    }
    const meta = updates[STORAGE_KEYS.meta] as MetaRecord | undefined;
    if (meta) setFull(meta.storageFull);
  }

  const prepareCycles = async (
    index: HiddenIndex,
    duration: number,
    now: number,
    ids: readonly string[] = [],
    nextDuration = duration,
  ) => {
    const { hiddenIndex, expiredIds } = expireHides(index, duration, now, nextDuration);
    const keys = [...new Set([...expiredIds, ...ids])].map(videoStorageKey);
    const videos = keys.length ? videoRecords(await storage.get(keys)) : {};
    const updates: Record<string, unknown> = {};
    if (expiredIds.length) {
      const cleared = clearCycles(videos, expiredIds);
      Object.assign(videos, cleared);
      stageVideos(updates, cleared);
      updates[STORAGE_KEYS.hiddenIndex] = hiddenIndex;
    }
    return { hiddenIndex, videos, updates };
  };

  const nextReceiptOrd = (receipts: ReceiptsMap): number => {
    let maxOrd = 0;
    for (const receipt of Object.values(receipts)) {
      if (typeof receipt.ord === 'number' && receipt.ord > maxOrd) {
        maxOrd = receipt.ord;
      }
    }
    return maxOrd + 1;
  };

  const reconcileVideoCap = async (
    allSnapshot: Record<string, unknown>,
    hiddenIndex: HiddenIndex,
    hideDurationMs: number,
    nowMs: number,
  ): Promise<void> => {
    const allVideos = videoRecords(allSnapshot);
    if (Object.keys(allVideos).length <= MAX_TRACKED_VIDEOS) return;
    const { hiddenIndex: activeHidden } = expireHides(hiddenIndex, hideDurationMs, nowMs);
    const pruned = pruneVideoRecords(allVideos, activeHidden, nowMs, MAX_TRACKED_VIDEOS);
    if (pruned.removedKeys.length > 0) {
      await storage.remove(pruned.removedKeys);
    }
  };

  const ensureInitialized = async (): Promise<void> => {
    if (initialized) return;
    const existing = await storage.get(null);
    diagnostics.reset(existing[LOG_KEY]);
    const plan = planMigration(existing, clock);
    // A deletion may have committed before the worker stopped or lost its reply.
    const cleared = Object.keys(existing).filter(
      (k) => (isVideoStorageKey(k) || k === LOG_KEY) && existing[k] === null,
    );
    if (cleared.length) await storage.remove(cleared);
    bootstrapMeta = plan.meta;
    if (plan.meta.storageFull) setFull(true);
    if (plan.migrated) {
      try {
        await commit(plan.updates);
      } catch (error) {
        if (!(error instanceof StorageFullError)) throw error;
        // Keep recovery controls readable even if bootstrap itself cannot fit.
        initialized = true;
        return;
      }
    }
    const current = plan.migrated ? { ...existing, ...plan.updates } : existing;
    const settings = clampSettings(current[STORAGE_KEYS.settings]);
    const hiddenIndex = parseHiddenIndex(current[STORAGE_KEYS.hiddenIndex]);
    await reconcileVideoCap(current, hiddenIndex, settings.hideDurationMs, clock.now());
    if (!full && shouldMarkStorageFull(await storage.getBytesInUse(null), softCapBytes)) {
      await diagnostics.reclaim();
      const disposable = Object.keys(current).filter(
        (k) => isVideoStorageKey(k) && hiddenIndex[k.slice(2)] === undefined,
      );
      const protectedBytes =
        (await storage.getBytesInUse(null)) -
        (disposable.length ? await storage.getBytesInUse(disposable) : 0);
      if (shouldMarkStorageFull(protectedBytes, softCapBytes))
        await enforceSoftCap(plan.meta, hiddenIndex, settings.hideDurationMs, clock.now());
    }
    initialized = true;
    options.onInitialized?.();
  };

  const reconcilePendingCleanup = async (nowMs: number): Promise<void> => {
    if (!needsPostWriteReconcile) return;
    const all = await storage.get(null);
    const meta = effectiveMeta(all);
    const settings = clampSettings(all[STORAGE_KEYS.settings]);
    const hiddenIndex = parseHiddenIndex(all[STORAGE_KEYS.hiddenIndex]);
    await reconcileVideoCap(all, hiddenIndex, settings.hideDurationMs, nowMs);
    await enforceSoftCap(meta, hiddenIndex, settings.hideDurationMs, nowMs);
    needsPostWriteReconcile = false;
  };

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = async (): Promise<T> => {
      await ensureInitialized();
      await reconcilePendingCleanup(clock.now());
      return await work();
    };
    const next = tail.then(run, run);
    // Prevent unhandled rejections from stalling subsequent queued work.
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function effectiveMeta(raw: Record<string, unknown>) {
    const meta = (raw[STORAGE_KEYS.meta] as MetaRecord | undefined) ?? bootstrapMeta!;
    if (meta.storageFull) setFull(true);
    return full ? { ...meta, storageFull: true } : meta;
  }

  const loadCoreState = async (): Promise<{
    meta: MetaRecord;
    settings: Settings;
    exemptIndex: ExemptIndex;
    hiddenIndex: HiddenIndex;
    statsDays: StatsDays;
    lastLoad: StatsLastLoad;
    receipts: ReceiptsMap;
  }> => {
    const raw = await storage.get([
      STORAGE_KEYS.meta,
      STORAGE_KEYS.settings,
      STORAGE_KEYS.exemptIndex,
      STORAGE_KEYS.hiddenIndex,
      STORAGE_KEYS.statsDays,
      STORAGE_KEYS.statsLastLoad,
      STORAGE_KEYS.receipts,
    ]);
    return {
      meta: effectiveMeta(raw),
      settings: clampSettings(raw[STORAGE_KEYS.settings]),
      exemptIndex: parseExemptIndex(raw[STORAGE_KEYS.exemptIndex]),
      hiddenIndex: parseHiddenIndex(raw[STORAGE_KEYS.hiddenIndex]),
      statsDays: parseStatsDays(raw[STORAGE_KEYS.statsDays]),
      lastLoad: parseStatsLastLoad(raw[STORAGE_KEYS.statsLastLoad]),
      receipts: parseReceiptsMap(raw[STORAGE_KEYS.receipts]),
    };
  };

  async function activeIds(state: Awaited<ReturnType<typeof loadCoreState>>, now: number) {
    const { hiddenIndex, updates } = await prepareCycles(
      state.hiddenIndex,
      state.settings.hideDurationMs,
      now,
    );
    if (Object.keys(updates).length) await commit(updates);
    return Object.keys(hiddenIndex).filter((id) => isValidVideoId(id) && !state.exemptIndex[id]);
  }

  const findActiveReceipt = (
    receipts: ReceiptsMap,
    loadId: string,
    epoch: number,
    nowMs: number,
  ): LoadReceipt | null => {
    const existing = receipts[loadId];
    if (!existing) return null;
    if (existing.epoch !== epoch) return null;
    if (nowMs - existing.at > RECEIPT_TTL_MS) return null;
    return existing;
  };

  /**
   * Protection-first soft-cap enforcement:
   * 1) Prunes expired hides, optional titles and idle v:* (> 30d).
   * 2) Evicts oldest non-hidden disposable v:* records while >= softCapBytes.
   * 3) Never evicts exemptIndex or active hiddenIndex; if protected keys alone
   *    remain >= softCapBytes, marks meta.storageFull = true.
   */
  const enforceSoftCap = async (
    meta: MetaRecord,
    hiddenIndex: HiddenIndex,
    hideDurationMs: number,
    nowMs: number,
  ): Promise<void> => {
    let bytesInUse = await storage.getBytesInUse(null);
    if (shouldMarkStorageFull(bytesInUse, softCapBytes) && (await diagnostics.reclaim()))
      bytesInUse = await storage.getBytesInUse(null);
    if (!shouldMarkStorageFull(bytesInUse, softCapBytes)) {
      return;
    }

    const { hiddenIndex: activeHidden, updates } = await prepareCycles(
      hiddenIndex,
      hideDurationMs,
      nowMs,
    );
    if (Object.keys(updates).length) {
      await commit(updates);
      bytesInUse = await storage.getBytesInUse(null);
      if (!shouldMarkStorageFull(bytesInUse, softCapBytes)) return;
    }
    const all = await storage.get(null);
    const labels = discardTitles(all);
    if (Object.keys(labels).length) {
      await commit(labels);
      bytesInUse = await storage.getBytesInUse(null);
      if (!shouldMarkStorageFull(bytesInUse, softCapBytes)) return;
    }
    const idleRemoveKeys: string[] = [];
    const disposableEntries: Array<[string, VideoRecord]> = [];

    for (const [key, val] of Object.entries(all)) {
      if (!isVideoStorageKey(key)) continue;
      const videoId = key.slice(2);
      if (activeHidden[videoId] !== undefined) continue;
      const rec = parseVideoRecord(val);
      if (!rec) continue;
      if (nowMs - rec.l > IDLE_PRUNE_AGE_MS) {
        idleRemoveKeys.push(key);
      } else {
        disposableEntries.push([key, rec]);
      }
    }

    if (idleRemoveKeys.length > 0) {
      await storage.remove(idleRemoveKeys);
      bytesInUse = await storage.getBytesInUse(null);
    }

    if (shouldMarkStorageFull(bytesInUse, softCapBytes) && disposableEntries.length > 0) {
      // Oldest last-seen disposable records evicted first.
      disposableEntries.sort((a, b) => a[1].l - b[1].l);
      let cursor = 0;
      while (shouldMarkStorageFull(bytesInUse, softCapBytes) && cursor < disposableEntries.length) {
        const remaining = disposableEntries.length - cursor;
        const batchSize = Math.max(1, Math.ceil(remaining * 0.25));
        const batchKeys = disposableEntries.slice(cursor, cursor + batchSize).map(([k]) => k);
        cursor += batchKeys.length;
        await storage.remove(batchKeys);
        bytesInUse = await storage.getBytesInUse(null);
      }
    }

    if (shouldMarkStorageFull(bytesInUse, softCapBytes) && !meta.storageFull) {
      await latch(meta);
    }
  };

  const handleMessage = async (
    message: NewHomeMessage,
    tabId: number | null,
    activeLoadId?: string | HomeHealth,
    probe?: ProbeTrace,
  ): Promise<WriterResponse> => {
    const nowMs = clock.now();

    switch (message.type) {
      case 'getLoadSnapshot': {
        const state = await loadCoreState();
        const receipt = findActiveReceipt(state.receipts, message.loadId, state.meta.epoch, nowMs);
        if (message.retry && !receipt)
          return { ok: false, code: 'missing_receipt', error: 'Load no longer active' };
        const { hiddenIndex, updates } = await prepareCycles(
          state.hiddenIndex,
          state.settings.hideDurationMs,
          nowMs,
        );
        // A duplicate request after worker eviction must fail open on unknown cycles.
        const cycles = snapshotCycles(
          hiddenIndex,
          state.exemptIndex,
          receipt ? (frozen.get(message.loadId) ?? {}) : hiddenIndex,
        );
        const hiddenIds = Object.keys(cycles);

        // A stopped load cannot send served. Do not evict a live receipt or
        // start another quota recovery cycle just to register it.
        if (state.settings.enabled && !state.meta.storageFull && !receipt) {
          const pendingReceipt: LoadReceipt = {
            epoch: state.meta.epoch,
            lastSeq: -1,
            servedDone: false,
            seen: [],
            clicked: [],
            at: nowMs,
            ord: nextReceiptOrd(state.receipts),
          };
          const nextReceipts = pruneReceipts(
            { ...state.receipts, [message.loadId]: pendingReceipt },
            nowMs,
            message.loadId,
          );
          updates[STORAGE_KEYS.receipts] = nextReceipts;
          await commit(updates);
          for (const id of frozen.keys()) {
            if (!nextReceipts[id]) frozen.delete(id);
          }
        } else if (!state.meta.storageFull && Object.keys(updates).length) {
          await commit(updates);
        }
        if (state.settings.enabled && !state.meta.storageFull) frozen.set(message.loadId, cycles);
        return {
          ok: true,
          type: 'getLoadSnapshot',
          epoch: state.meta.epoch,
          enabled: state.settings.enabled,
          shieldEnabled: state.settings.shieldEnabled,
          dwellMs: state.settings.dwellMs,
          visibleFloor: state.settings.visibleFloor,
          hideDurationMs: state.settings.hideDurationMs,
          storageFull: state.meta.storageFull,
          hiddenIds,
        };
      }

      case 'served': {
        const state = await loadCoreState();
        if (message.epoch !== state.meta.epoch) {
          return { ok: false, staleEpoch: true, currentEpoch: state.meta.epoch };
        }
        const receipt = findActiveReceipt(state.receipts, message.loadId, state.meta.epoch, nowMs);
        if (!receipt) {
          return {
            ok: false,
            code: 'missing_receipt',
            error: 'Load receipt missing or evicted; call getLoadSnapshot before served',
          };
        }
        if (receipt.servedDone || receipt.lastSeq >= 0) {
          return {
            ok: true,
            type: 'served',
            deduped: true,
            fresh: 0,
            served: 0,
          };
        }

        const uniqueIds = Array.from(new Set(message.videoIds));
        const videoKeys = uniqueIds.map((id) => videoStorageKey(id));
        const existingVideos = videoKeys.length > 0 ? await storage.get(videoKeys) : {};

        let fresh = 0;
        for (const id of uniqueIds) {
          const hasPrior = existingVideos[videoStorageKey(id)] !== undefined;
          const isExempt = state.exemptIndex[id] !== undefined;
          if (!hasPrior && !isExempt) {
            fresh += 1;
          }
        }

        const todayKey = toLocalDateKey(nowMs);
        const today = state.statsDays[todayKey] ?? createEmptyDayStats();
        today.served += uniqueIds.length;
        today.fresh += fresh;
        state.statsDays[todayKey] = today;

        const nextReceipt: LoadReceipt = {
          ...receipt,
          lastSeq: 0,
          servedDone: true,
          at: nowMs,
          ord: nextReceiptOrd(state.receipts),
        };
        const nextReceipts = pruneReceipts(
          { ...state.receipts, [message.loadId]: nextReceipt },
          nowMs,
          message.loadId,
        );
        const nextStatsDays = pruneStatsDays(state.statsDays);
        const nextLastLoad: StatsLastLoad = {
          at: nowMs,
          served: uniqueIds.length,
          fresh,
        };

        await commit({
          [STORAGE_KEYS.statsDays]: nextStatsDays,
          [STORAGE_KEYS.statsLastLoad]: nextLastLoad,
          [STORAGE_KEYS.receipts]: nextReceipts,
        });

        return {
          ok: true,
          type: 'served',
          deduped: false,
          fresh,
          served: uniqueIds.length,
        };
      }

      case 'impressions': {
        const state = await loadCoreState();
        if (message.epoch !== state.meta.epoch) {
          return { ok: false, staleEpoch: true, currentEpoch: state.meta.epoch };
        }
        const receipt = findActiveReceipt(state.receipts, message.loadId, state.meta.epoch, nowMs);
        if (!receipt) {
          return {
            ok: false,
            code: 'missing_receipt',
            error: 'Load receipt missing or evicted',
          };
        }
        if (!receipt.servedDone) {
          return {
            ok: false,
            code: 'served_required',
            error: 'Initial served (seq:0) must complete before impressions',
          };
        }
        if (message.seq <= receipt.lastSeq) {
          return { ok: true, type: 'impressions', deduped: true, applied: 0 };
        }

        const { hiddenIndex, videos, updates } = await prepareCycles(
          state.hiddenIndex,
          state.settings.hideDurationMs,
          nowMs,
          message.items.map((item) => item.videoId),
        );
        const { changed, candidates, inserted, seen } = applyImpressions(
          videos,
          hiddenIndex,
          state.exemptIndex,
          receipt.seen,
          message.items,
          state.settings.threshold,
          nowMs,
        );
        stageVideos(updates, changed);
        const accepted = Object.keys(changed);
        const applied = accepted.length;
        if (applied) {
          const today = toLocalDateKey(nowMs);
          state.statsDays[today] = addImpressions(
            state.statsDays[today],
            message.items,
            accepted,
            nowMs,
          );
          updates[STORAGE_KEYS.statsDays] = pruneStatsDays(state.statsDays);
        }
        const nextReceipt: LoadReceipt = {
          ...receipt,
          lastSeq: message.seq,
          seen,
          at: nowMs,
          ord: nextReceiptOrd(state.receipts),
        };
        updates[STORAGE_KEYS.receipts] = pruneReceipts(
          { ...state.receipts, [message.loadId]: nextReceipt },
          nowMs,
          message.loadId,
        );

        let activeHidden = hiddenIndex;
        let meta = state.meta;
        let all: Record<string, unknown> | undefined;
        if (candidates.length && !meta.storageFull) {
          const bytes = await storage.getBytesInUse(null);
          const replaced = await storage.getBytesInUse(Object.keys(updates));
          const projected = bytes - replaced + estimateStorageBytes(updates);
          // Reserve the full batch before admitting any title. A label must never
          // displace a hide later in the same batch.
          const titles = new Map<string, string>();
          let reserve = 0;
          for (const item of message.items) {
            if (!candidates.includes(item.videoId) || titles.has(item.videoId)) continue;
            const title = boundedTitle(item.title);
            if (!title) continue;
            titles.set(item.videoId, title);
            reserve += estimateStorageBytes({ title }) + 3;
          }
          let admission = admitHides(hiddenIndex, candidates, nowMs, {
            bytesInUse: projected + reserve,
            softCapBytes,
            storageFull: meta.storageFull,
          });
          if (admission.needsPruning && reserve) {
            titles.clear();
            admission = admitHides(hiddenIndex, candidates, nowMs, {
              bytesInUse: projected,
              softCapBytes,
              storageFull: false,
            });
          }
          for (const [id, title] of titles) {
            if (admission.hiddenIndex[id] !== undefined)
              updates[videoStorageKey(id)] = { ...changed[id], title };
          }
          // Only scan the whole store under pressure. Retry admission against the
          // protected footprint, reserving the metadata of each new hide in turn.
          if (admission.needsPruning) {
            await diagnostics.reclaim();
            all = await storage.get(null);
            const protectedData = { ...all, ...updates };
            for (const key of Object.keys(protectedData)) {
              if (isVideoStorageKey(key) && hiddenIndex[key.slice(2)] === undefined)
                delete protectedData[key];
            }
            const labels = discardTitles(protectedData);
            Object.assign(updates, labels);
            admission = admitHides(hiddenIndex, candidates, nowMs, {
              bytesInUse: estimateStorageBytes({ ...protectedData, ...labels }),
              softCapBytes,
              storageFull: meta.storageFull,
              disposable: changed,
            });
          }
          activeHidden = admission.hiddenIndex;
          updates[STORAGE_KEYS.hiddenIndex] = activeHidden;
          if (admission.storageFull) {
            meta = { ...meta, storageFull: true };
            updates[STORAGE_KEYS.meta] = meta;
          }
        }

        const keysToRemove: string[] = [];
        if (inserted) {
          all ??= await storage.get(null);
          const allVideos = videoRecords({ ...all, ...updates });
          const pruned = pruneVideoRecords(allVideos, activeHidden, nowMs, MAX_TRACKED_VIDEOS);
          for (const remKey of pruned.removedKeys) {
            if (Object.prototype.hasOwnProperty.call(updates, remKey)) {
              delete updates[remKey];
            }
            if (Object.prototype.hasOwnProperty.call(all, remKey)) {
              keysToRemove.push(remKey);
            }
          }
        }

        if (keysToRemove.length > 0) {
          await storage.remove(keysToRemove);
        }
        needsPostWriteReconcile = inserted || candidates.length > 0;
        await commit(updates);
        if (needsPostWriteReconcile) {
          await enforceSoftCap(meta, activeHidden, state.settings.hideDurationMs, nowMs);
          needsPostWriteReconcile = false;
        }
        return { ok: true, type: 'impressions', deduped: false, applied };
      }

      case 'suppressed': {
        const state = await loadCoreState();
        if (message.epoch !== state.meta.epoch) {
          return { ok: false, staleEpoch: true, currentEpoch: state.meta.epoch };
        }
        const receipt = findActiveReceipt(state.receipts, message.loadId, state.meta.epoch, nowMs);
        if (!receipt) {
          return {
            ok: false,
            code: 'missing_receipt',
            error: 'Load receipt missing or evicted',
          };
        }
        if (!receipt.servedDone) {
          return {
            ok: false,
            code: 'served_required',
            error: 'Initial served (seq:0) must complete before suppressed',
          };
        }
        if (message.seq <= receipt.lastSeq) {
          return { ok: true, type: 'suppressed', deduped: true };
        }
        const { hiddenIndex, videos, updates } = await prepareCycles(
          state.hiddenIndex,
          state.settings.hideDurationMs,
          nowMs,
          message.videoIds,
        );
        // On worker restart the receipt survives but the retry cache is gone.
        // Reject reports for IDs impressed by this load or hidden after its last ack.
        const snapshot = frozen.get(message.loadId);
        const reported: HiddenIndex = {};
        for (const id of message.videoIds) {
          const at = hiddenIndex[id];
          if (at === undefined) continue;
          if (snapshot ? snapshot[id] === at : at <= receipt.at && !receipt.seen.includes(id)) {
            reported[id] = at;
          }
        }
        const eligible = snapshotCycles(hiddenIndex, state.exemptIndex, reported);
        const { changed, hides } = recordSuppressions(videos, eligible, message.videoIds);
        if (hides) {
          stageVideos(updates, changed);
          const day = toLocalDateKey(nowMs);
          const today = state.statsDays[day] ?? createEmptyDayStats();
          state.statsDays[day] = { ...today, hides: today.hides + hides };
          updates[STORAGE_KEYS.statsDays] = pruneStatsDays(state.statsDays);
        }
        const nextReceipt: LoadReceipt = {
          ...receipt,
          lastSeq: message.seq,
          at: nowMs,
          ord: nextReceiptOrd(state.receipts),
        };
        updates[STORAGE_KEYS.receipts] = pruneReceipts(
          { ...state.receipts, [message.loadId]: nextReceipt },
          nowMs,
          message.loadId,
        );
        // Older hides can already have hc set. Repair metadata independently
        // of counting and only for the exact cycle accepted above.
        const repairs: Record<string, VideoRecord> = {};
        let freeSlots: number | undefined;
        for (const [i, id] of message.videoIds.entries()) {
          const at = eligible[id];
          const title = boundedTitle(message.titles?.[i]);
          const video = changed[id] ?? videos[id];
          if (
            at === undefined ||
            !title ||
            title === id ||
            (video?.title && video.title !== id) ||
            repairs[id]
          )
            continue;
          if (!video) {
            // A legacy index may outlive its optional record. Never evict
            // another video or invent passes to reconstruct its label.
            freeSlots ??=
              MAX_TRACKED_VIDEOS - Object.keys(videoRecords(await storage.get(null))).length;
            if (freeSlots <= 0) continue;
            freeSlots--;
          }
          repairs[id] = {
            ...(video ?? { c: 0, n: 0, f: at, l: at, hc: at, ch: null, chn: null }),
            title,
          };
        }
        if (Object.keys(repairs).length) {
          const candidate = { ...updates };
          stageVideos(candidate, repairs);
          const projected =
            (await storage.getBytesInUse(null)) -
            (await storage.getBytesInUse(Object.keys(candidate))) +
            estimateStorageBytes(candidate);
          if (projected < softCapBytes) stageVideos(updates, repairs);
        }
        await commit(updates);
        return { ok: true, type: 'suppressed', deduped: false };
      }

      case 'getRemoved': {
        const state = await loadCoreState();
        const ids = await activeIds(state, nowMs);
        const at = (id: string) => state.hiddenIndex[id]!;
        ids.sort((a, b) => at(b) - at(a) || (a < b ? -1 : 1));
        const total = ids.length;
        const offset = Math.min(
          message.offset,
          Math.floor(Math.max(0, total - 1) / REMOVED_PAGE_SIZE) * REMOVED_PAGE_SIZE,
        );
        const page = ids.slice(offset, offset + REMOVED_PAGE_SIZE);
        const videos = page.length
          ? videoRecords(await storage.get(page.map(videoStorageKey)))
          : {};
        const rows = page.map((videoId) => ({
          videoId,
          hiddenAt: at(videoId),
          title: boundedTitle(videos[videoId]?.title),
          channel: normalizeChannelField(videos[videoId]?.chn),
        }));
        return { ok: true, type: message.type, epoch: state.meta.epoch, total, offset, rows };
      }
      case 'unhide':
      case 'exempt': {
        const state = await loadCoreState();
        if (message.epoch !== state.meta.epoch) {
          return { ok: false, staleEpoch: true, currentEpoch: state.meta.epoch };
        }
        let receipt: LoadReceipt | null = null;
        if (message.type === 'exempt') {
          receipt = findActiveReceipt(state.receipts, message.loadId, state.meta.epoch, nowMs);
          if (!receipt) {
            return { ok: false, code: 'missing_receipt', error: 'Load receipt missing or evicted' };
          }
          if (!receipt.servedDone) {
            return {
              ok: false,
              code: 'served_required',
              error: 'Initial served (seq:0) must complete before exempt',
            };
          }
          if (message.seq <= receipt.lastSeq) {
            return { ok: true, type: 'exempt', deduped: true };
          }
        }
        const isNewExempt = state.exemptIndex[message.videoId] === undefined;
        if (isNewExempt && Object.keys(state.exemptIndex).length >= MAX_EXEMPT_IDS) {
          if (!state.meta.storageFull) await latch(state.meta);
          return {
            ok: false,
            code: 'storage_full',
            storageFull: true,
            error: `Protected exemptIndex cap (${MAX_EXEMPT_IDS}) reached`,
          };
        }

        const {
          hiddenIndex: nextHidden,
          videos,
          updates,
        } = await prepareCycles(state.hiddenIndex, state.settings.hideDurationMs, nowMs, [
          message.videoId,
        ]);
        if (
          message.type === 'unhide' &&
          (!isValidVideoId(message.videoId) ||
            nextHidden[message.videoId] !== message.hiddenAt ||
            !isNewExempt)
        ) {
          if (Object.keys(updates).length) await commit(updates);
          return { ok: false, code: 'stale_hide', error: 'Hide no longer active' };
        }
        updates[STORAGE_KEYS.exemptIndex] = {
          ...state.exemptIndex,
          [message.videoId]:
            EXEMPT_REASON_TO_CODE[message.type === 'unhide' ? 'unhide' : message.reason],
        };
        if (nextHidden[message.videoId] !== undefined) {
          delete nextHidden[message.videoId];
          updates[STORAGE_KEYS.hiddenIndex] = nextHidden;
        }
        stageVideos(updates, clearCycles(videos, [message.videoId]));
        if (message.type === 'exempt' && receipt) {
          const clickedSet = new Set(receipt.clicked);
          if (message.reason === 'click' && !clickedSet.has(message.videoId)) {
            clickedSet.add(message.videoId);
            const todayKey = toLocalDateKey(nowMs);
            const today = state.statsDays[todayKey] ?? createEmptyDayStats();
            today.clicks += 1;
            if (canonicalChannel(message.ch)) {
              const prevCh = today.ch[message.ch] ?? {
                n: message.chn ?? message.ch,
                imp: 0,
                clk: 0,
                lastImp: 0,
              };
              today.ch[message.ch] = { ...prevCh, clk: prevCh.clk + 1 };
            }
            state.statsDays[todayKey] = today;
            updates[STORAGE_KEYS.statsDays] = pruneStatsDays(state.statsDays);
          }

          const nextReceipt: LoadReceipt = {
            ...receipt,
            lastSeq: message.seq,
            clicked: Array.from(clickedSet),
            at: nowMs,
            ord: nextReceiptOrd(state.receipts),
          };
          updates[STORAGE_KEYS.receipts] = pruneReceipts(
            { ...state.receipts, [message.loadId]: nextReceipt },
            nowMs,
            message.loadId,
          );
        }
        if (isNewExempt) {
          needsPostWriteReconcile = true;
        }
        await commit(updates);
        if (isNewExempt) {
          await enforceSoftCap(state.meta, nextHidden, state.settings.hideDurationMs, nowMs);
          needsPostWriteReconcile = false;
        }
        if (message.type === 'unhide') {
          options.onRestore?.(message.videoId, message.epoch);
          return { ok: true, type: 'unhide', epoch: message.epoch };
        }
        return { ok: true, type: 'exempt', deduped: false };
      }

      case 'health': {
        if (tabId !== null) {
          tabHealth.set(tabId, {
            loadId: message.loadId,
            status: message.status,
            ...(message.reason !== undefined ? { reason: message.reason } : {}),
            updatedAt: nowMs,
          });
        }
        return { ok: true, type: 'health' };
      }

      case 'getSettings': {
        const raw = await storage.get([STORAGE_KEYS.settings, STORAGE_KEYS.meta]);
        const settings = clampSettings(raw[STORAGE_KEYS.settings]);
        const { epoch, storageFull } = effectiveMeta(raw);
        return {
          ok: true,
          type: message.type,
          settings,
          epoch,
          storageFull,
          ...(diagnostics.generation ? { logging: true } : {}),
        };
      }
      case 'updateSettings':
      case 'resetHidden':
      case 'deleteAll': {
        if (
          !Number.isSafeInteger(message.epoch) ||
          message.epoch < 1 ||
          (message.type === 'updateSettings' && !isSettingsPatch(message.patch))
        ) {
          return { ok: false, code: 'invalid_payload', error: 'Invalid UI mutation' };
        }
        const state = await loadCoreState();
        const epoch = state.meta.epoch;
        if (message.epoch !== epoch) return { ok: false, staleEpoch: true, currentEpoch: epoch };

        if (message.type === 'updateSettings') {
          const settings = mergeSettings(state.settings, message.patch);
          const { updates } = await prepareCycles(
            state.hiddenIndex,
            state.settings.hideDurationMs,
            nowMs,
            [],
            settings.hideDurationMs,
          );
          await commit({ ...updates, [STORAGE_KEYS.settings]: settings });
          return { ok: true, type: message.type, settings, epoch };
        }

        const all = await storage.get(null);
        const updates: Record<string, unknown> = { [STORAGE_KEYS.hiddenIndex]: {} };
        if (message.type === 'resetHidden') {
          const videos = videoRecords(all);
          stageVideos(updates, clearCycles(videos, Object.keys(videos)));
          if (state.meta.storageFull) {
            await diagnostics.reclaim();
            delete all[LOG_KEY];
            const nextMeta = { ...state.meta, storageFull: false };
            const projected = { ...all, ...updates, meta: nextMeta };
            nextMeta.storageFull =
              Object.keys(state.exemptIndex).length >= MAX_EXEMPT_IDS ||
              shouldMarkStorageFull(estimateStorageBytes(projected), softCapBytes);
            updates[STORAGE_KEYS.meta] = nextMeta;
          }
          await commit(updates);
          for (const id of frozen.keys()) frozen.set(id, {});
          return { ok: true, type: message.type, epoch };
        }

        if (!Number.isSafeInteger(epoch + 1)) throw new Error('Epoch exhausted');
        const videoKeys: string[] = Object.keys(all).filter(isVideoStorageKey);
        if (LOG_KEY in all) videoKeys.push(LOG_KEY);
        for (const key of videoKeys) updates[key] = null;
        // Invalidate every old value in the same write as the epoch. Removal
        // only reclaims empty keys. Re-enter initialization on ambiguous failure.
        initialized = false;
        diagnostics.reset();
        frozen.clear();
        tabHealth.clear();
        const nextMeta = { ...state.meta, epoch: epoch + 1, storageFull: false };
        const deletion = {
          ...updates,
          [STORAGE_KEYS.meta]: nextMeta,
          [STORAGE_KEYS.exemptIndex]: {},
          [STORAGE_KEYS.statsDays]: {},
          [STORAGE_KEYS.statsLastLoad]: createDefaultLastLoad(),
          [STORAGE_KEYS.receipts]: {},
        };
        const after: Record<string, unknown> = { ...all, ...deletion };
        for (const key of videoKeys) delete after[key];
        nextMeta.storageFull = shouldMarkStorageFull(estimateStorageBytes(after), softCapBytes);
        await commit(deletion);
        if (videoKeys.length) await storage.remove(videoKeys);
        initialized = true;
        return { ok: true, type: 'deleteAll', epoch: epoch + 1 };
      }

      case 'getStats': {
        const state = await loadCoreState();
        if (typeof activeLoadId === 'object' && tabId !== null) {
          const { loadId, status, reason } = activeLoadId;
          tabHealth.set(tabId, { loadId, status, ...(reason && { reason }), updatedAt: nowMs });
          activeLoadId = loadId;
        }
        const entry = tabId === null ? undefined : tabHealth.get(tabId);
        const tracing = probe && probe.generation === diagnostics.generation;
        if (tracing) {
          const code =
            probe.details.code !== 'ok'
              ? probe.details.code
              : !entry
                ? 'missing-health'
                : entry.loadId !== activeLoadId
                  ? 'load-mismatch'
                  : 'ok';
          diagnostics.log(
            'HOME_PROBE',
            { ...probe.details, code },
            code === 'ok' ? 'info' : 'warn',
          );
        }
        return {
          ok: true,
          type: 'getStats',
          removedCount: (await activeIds(state, nowMs)).length,
          ...(tracing
            ? { diagnostic: { generation: probe.generation, id: probe.details.id } }
            : {}),
          epoch: state.meta.epoch,
          storageFull: state.meta.storageFull,
          settings: state.settings,
          stats: projectStats(state.statsDays, state.lastLoad, nowMs),
          tabId,
          tabHealth: entry && entry.loadId === activeLoadId ? { ...entry } : null,
        };
      }

      case 'openShield': {
        if (!options.openShield) return { ok: false, reason: 'failed' };
        return options.openShield(message.videoId);
      }

      default:
        return assertNever(message);
    }
  };

  return {
    diagnostics(message) {
      return enqueue(async () => {
        const epoch =
          message.type === 'diagnosticControl'
            ? effectiveMeta(await storage.get(STORAGE_KEYS.meta)).epoch
            : 0;
        return diagnostics.command(message, epoch);
      }).catch(() => ({ ok: false }));
    },
    dispatch(message, tabId = null, activeLoadId, probe) {
      return enqueue(async () => {
        const result = await handleMessage(message, tabId, activeLoadId, probe).catch(
          (error: unknown) => {
            diagnostics.log(message.type === 'openShield' ? 'message.error' : 'storage.error', {
              code: error instanceof StorageFullError ? 'storage_full' : 'failed',
            });
            throw error;
          },
        );
        if (!result.ok && !('reason' in result)) {
          const code = 'code' in result ? result.code : 'stale_epoch';
          diagnostics.log('message.error', { code: isCode(code) ? code : 'failed' });
        }
        return full && result.ok && 'type' in result ? { ...result, storageFull: true } : result;
      }).catch((error: unknown): WriterResponse => {
        if (!(error instanceof StorageFullError)) throw error;
        needsPostWriteReconcile = false;
        return {
          ok: false,
          code: 'storage_full',
          storageFull: true,
          error: 'Local storage is full',
        };
      });
    },
    clearTabHealth(tabId) {
      tabHealth.delete(tabId);
    },
  };
}
