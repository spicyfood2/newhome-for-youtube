import { stressSeed } from '../fixtures/storage-stress';
import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../../src/core/clock';
import {
  STORAGE_KEYS,
  boundedTitle,
  createDefaultLastLoad,
  createDefaultMeta,
  isVideoStorageKey,
  truncateUtf8,
  utf8ByteLength,
  videoStorageKey,
  type ExemptIndex,
  type HiddenIndex,
  type MetaRecord,
  type ReceiptsMap,
  type StatsDays,
  type VideoRecord,
} from '../../src/core/model';
import {
  evaluateHideAdmission,
  pruneExpiredHides,
  estimateStorageBytes,
  planEmergencyPrune,
  pruneReceipts,
  pruneStatsDays,
  pruneVideoRecords,
  shouldMarkStorageFull,
} from '../../src/core/prune';
import {
  DAY_MS,
  DEFAULT_SETTINGS,
  IDLE_PRUNE_AGE_MS,
  MAX_CHANNEL_FIELD_BYTES,
  MAX_EXEMPT_IDS,
  MAX_HIDDEN_IDS,
  MAX_STATS_DAYS,
  MAX_TRACKED_VIDEOS,
  STORAGE_BUDGET_BYTES,
  STORAGE_SOFT_CAP_BYTES,
} from '../../src/core/settings';
import { createMemoryStorageBackend } from '../../src/platform/store';
import { createStorageWriter } from '../../src/platform/writer';

function makeVideoId(index: number): string {
  return `v${String(index).padStart(10, '0')}`;
}

describe('storage byte budget, cap enforcement & protection-first admission', () => {
  it('counts JSON escapes, quotes and multibyte characters in the title budget', () => {
    expect(boundedTitle('x'.repeat(150))).toBe('x'.repeat(118));
    expect(boundedTitle('🚀'.repeat(50))).toBe('🚀'.repeat(29));
    expect(boundedTitle('"'.repeat(120))).toBe('"'.repeat(59));
    expect(boundedTitle('<'.repeat(100))).toBe('<'.repeat(19));
    expect(boundedTitle(null)).toBe('');
  });
  it('sheds labels before protected video records on emergency retry', () => {
    const store = {
      'v:aaaaaaaaaaa': { l: 1, title: 'A'.repeat(100) },
      hiddenIndex: { aaaaaaaaaaa: 100 },
      'v:bbbbbbbbbbb': { l: 2 },
    };
    const { retry, remove } = planEmergencyPrune(store, { flag: true }, 100, 1, 980, 1000);
    expect(remove).toEqual([]);
    expect(retry).toEqual({ flag: true, 'v:aaaaaaaaaaa': { l: 1 } });
  });
  it('truncates multibyte UTF-8 strings without ever splitting surrogate pairs', () => {
    // 4-byte emoji repeated 20 times = 80 UTF-8 bytes
    const emojis = '🚀'.repeat(20);
    const truncated = truncateUtf8(emojis, MAX_CHANNEL_FIELD_BYTES);
    expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(MAX_CHANNEL_FIELD_BYTES);
    expect(truncated).toBe('🚀'.repeat(16));
    // Verify no lone surrogates exist
    for (let i = 0; i < truncated.length; i++) {
      const code = truncated.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = truncated.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
        i += 1;
      }
    }

    // 3-byte CJK chars (21 * 3 = 63 <= 64)
    const cjk = '日本語'.repeat(10);
    const truncCjk = truncateUtf8(cjk, MAX_CHANNEL_FIELD_BYTES);
    expect(utf8ByteLength(truncCjk)).toBeLessThanOrEqual(MAX_CHANNEL_FIELD_BYTES);
    expect(utf8ByteLength(truncCjk)).toBe(63);
  });

  it('stays strictly under 5 MB at worst-case caps with maximum-length channel and receipt shapes', async () => {
    const now = 1_798_372_800_000;
    const store = stressSeed(now);
    const sample = store[videoStorageKey(makeVideoId(100000))] as VideoRecord;
    for (const value of [sample.ch!, sample.chn!]) {
      expect(utf8ByteLength(value)).toBe(64);
      expect(truncateUtf8(value + 'a', 64)).toBe(value);
    }
    expect(Object.keys(store).filter(isVideoStorageKey)).toHaveLength(10000);
    expect(Object.keys(store.hiddenIndex as HiddenIndex)).toHaveLength(5000);
    expect(Object.keys(store.exemptIndex as ExemptIndex)).toHaveLength(20000);
    const backend = createMemoryStorageBackend({ initial: store });
    const bytesInUse = await backend.getBytesInUse(null);

    expect(bytesInUse).toBeGreaterThan(3_000_000);
    expect(bytesInUse).toBeLessThan(STORAGE_SOFT_CAP_BYTES);
    expect(bytesInUse).toBeLessThan(STORAGE_BUDGET_BYTES);
    expect(shouldMarkStorageFull(bytesInUse)).toBe(false);
  });

  it('evaluates pure hide admission at soft cap, storageFull flag, and hiddenIndex cap without dropping protections', () => {
    expect(
      evaluateHideAdmission({
        bytesInUse: STORAGE_SOFT_CAP_BYTES - 1,
        storageFull: false,
        hiddenCount: MAX_HIDDEN_IDS - 1,
      }),
    ).toEqual({ allowNewHide: true, nextStorageFull: false, reason: 'ok' });

    expect(
      evaluateHideAdmission({
        bytesInUse: STORAGE_SOFT_CAP_BYTES,
        storageFull: false,
        hiddenCount: 100,
      }),
    ).toEqual({ allowNewHide: false, nextStorageFull: true, reason: 'soft_cap_reached' });

    expect(
      evaluateHideAdmission({
        bytesInUse: 1000,
        storageFull: true,
        hiddenCount: 0,
      }),
    ).toEqual({ allowNewHide: false, nextStorageFull: true, reason: 'storage_full' });

    expect(
      evaluateHideAdmission({
        bytesInUse: 1000,
        storageFull: false,
        hiddenCount: MAX_HIDDEN_IDS,
      }),
    ).toEqual({ allowNewHide: false, nextStorageFull: true, reason: 'hidden_cap_reached' });
  });

  it('enforces exact cap and cap+1 through writer for MAX_TRACKED_VIDEOS (10k) and MAX_EXEMPT_IDS (20k) while preserving protected entries', async () => {
    const now = 1_798_372_800_000;
    const clock = createFakeClock(now);

    const seed: Record<string, unknown> = {
      [STORAGE_KEYS.meta]: createDefaultMeta(now),
      [STORAGE_KEYS.settings]: DEFAULT_SETTINGS,
      [STORAGE_KEYS.statsDays]: {},
      [STORAGE_KEYS.statsLastLoad]: createDefaultLastLoad(),
      [STORAGE_KEYS.receipts]: {},
    };

    // Seed exact 20,000 protected exemptions
    const exemptIndex: ExemptIndex = {};
    for (let i = 0; i < MAX_EXEMPT_IDS; i++) {
      exemptIndex[makeVideoId(i)] = 'c';
    }
    seed[STORAGE_KEYS.exemptIndex] = exemptIndex;

    // Seed 1 actively hidden video (must never be evicted even with oldest timestamp)
    const activeHiddenId = makeVideoId(50_000);
    seed[STORAGE_KEYS.hiddenIndex] = { [activeHiddenId]: now - 1000 };
    seed[videoStorageKey(activeHiddenId)] = {
      c: 3,
      n: 3,
      f: now - 100_000,
      l: now - 100_000,
      ch: null,
      chn: null,
      hc: now - 1000,
    } satisfies VideoRecord;

    // Seed 9,999 disposable v:* records -> exact MAX_TRACKED_VIDEOS (10,000) total v:* keys
    const oldestDisposableId = makeVideoId(100_000);
    for (let i = 0; i < MAX_TRACKED_VIDEOS - 1; i++) {
      const id = makeVideoId(100_000 + i);
      seed[videoStorageKey(id)] = {
        c: 1,
        n: 1,
        f: now - 50_000 + i,
        l: now - 50_000 + i,
        ch: null,
        chn: null,
        hc: null,
      } satisfies VideoRecord;
    }

    const storage = createMemoryStorageBackend({ initial: seed });
    const writer = createStorageWriter({ storage, clock });

    const newVideoId = makeVideoId(999_999);
    const extraExemptId = makeVideoId(888_888);

    // Load handshake
    await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'cap-load-1' });
    await writer.dispatch({
      v: 1,
      type: 'served',
      loadId: 'cap-load-1',
      epoch: 1,
      seq: 0,
      videoIds: [newVideoId],
    });

    // Cap + 1 disposable impression -> evicts oldest non-hidden disposable, keeps <= 10,000 & protects active hidden
    const impRes = await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'cap-load-1',
      epoch: 1,
      seq: 1,
      items: [{ videoId: newVideoId, ch: '@newch', chn: 'New Channel' }],
    });
    expect(impRes).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });

    const snapAfterImp = storage.snapshot();
    const videoKeysAfterImp = Object.keys(snapAfterImp).filter(isVideoStorageKey);
    expect(videoKeysAfterImp.length).toBe(MAX_TRACKED_VIDEOS);
    expect(snapAfterImp[videoStorageKey(newVideoId)]).toBeDefined();
    expect(snapAfterImp[videoStorageKey(activeHiddenId)]).toBeDefined();
    expect(snapAfterImp[videoStorageKey(oldestDisposableId)]).toBeUndefined();

    // Cap + 1 exempt -> refused with storage_full, sets meta.storageFull = true, preserves all 20,000 exemptions
    const exRes = await writer.dispatch({
      v: 1,
      type: 'exempt',
      loadId: 'cap-load-1',
      epoch: 1,
      seq: 2,
      videoId: extraExemptId,
      ch: null,
      chn: null,
      reason: 'click',
    });
    expect(exRes).toMatchObject({ ok: false, code: 'storage_full', storageFull: true });

    const snapAfterEx = storage.snapshot();
    const finalExempt = snapAfterEx[STORAGE_KEYS.exemptIndex] as ExemptIndex;
    const finalMeta = snapAfterEx[STORAGE_KEYS.meta] as MetaRecord;
    expect(Object.keys(finalExempt).length).toBe(MAX_EXEMPT_IDS);
    expect(finalExempt[extraExemptId]).toBeUndefined();
    expect(finalExempt[makeVideoId(0)]).toBe('c');
    expect(finalMeta.storageFull).toBe(true);

    // Snapshot reflects storageFull = true and pure admission refuses new hides
    const nextSnap = await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'cap-load-2' });
    expect(nextSnap.ok).toBe(true);
    if (nextSnap.ok && nextSnap.type === 'getLoadSnapshot') {
      expect(nextSnap.storageFull).toBe(true);
      expect(nextSnap.hiddenIds).toContain(activeHiddenId);
      const decision = evaluateHideAdmission({
        bytesInUse: await storage.getBytesInUse(null),
        storageFull: nextSnap.storageFull,
        hiddenCount: nextSnap.hiddenIds.length,
      });
      expect(decision.allowNewHide).toBe(false);
    }
    expect(await writer.dispatch({ v: 1, type: 'resetHidden', epoch: 1 })).toMatchObject({
      ok: true,
      storageFull: true,
    });
    expect(storage.snapshot().exemptIndex).toEqual(finalExempt);
    await writer.dispatch({ v: 1, type: 'deleteAll', epoch: 1 });
    expect(storage.snapshot()).toMatchObject({
      meta: { storageFull: false, epoch: 2 },
      exemptIndex: {},
    });
    expect(Object.keys(storage.snapshot().exemptIndex as object)).toHaveLength(0);
  });

  it('prunes disposable v:* first at soft cap and marks storageFull without evicting protected keys', async () => {
    const now = 1_798_372_800_000;
    const clock = createFakeClock(now);
    const activeHiddenId = makeVideoId(10);
    const exemptId = makeVideoId(20);
    const disposableId = makeVideoId(30);
    const newId = makeVideoId(40);

    const seed: Record<string, unknown> = {
      [STORAGE_KEYS.meta]: createDefaultMeta(now),
      [STORAGE_KEYS.settings]: DEFAULT_SETTINGS,
      [STORAGE_KEYS.exemptIndex]: { [exemptId]: 's' } satisfies ExemptIndex,
      [STORAGE_KEYS.hiddenIndex]: { [activeHiddenId]: now - 1000 } satisfies HiddenIndex,
      [STORAGE_KEYS.statsDays]: {},
      [STORAGE_KEYS.statsLastLoad]: createDefaultLastLoad(),
      [STORAGE_KEYS.receipts]: {},
      [videoStorageKey(activeHiddenId)]: {
        c: 3,
        n: 3,
        f: now - 5000,
        l: now - 5000,
        ch: null,
        chn: null,
        hc: now - 1000,
      } satisfies VideoRecord,
      [videoStorageKey(disposableId)]: {
        c: 1,
        n: 1,
        f: now - 5000,
        l: now - 5000,
        ch: null,
        chn: null,
        hc: null,
      } satisfies VideoRecord,
    };

    const storage = createMemoryStorageBackend({ initial: seed });
    // Choose a soft cap smaller than protected keys so even after pruning disposable v:* it remains full
    const writer = createStorageWriter({ storage, clock, softCapBytes: 200 });

    await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'soft-cap-load' });
    await writer.dispatch({
      v: 1,
      type: 'served',
      loadId: 'soft-cap-load',
      epoch: 1,
      seq: 0,
      videoIds: [newId],
    });
    await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'soft-cap-load',
      epoch: 1,
      seq: 1,
      items: [{ videoId: newId, ch: null, chn: null }],
    });

    const snap = storage.snapshot();
    // Disposable v:* records were pruned first
    expect(snap[videoStorageKey(disposableId)]).toBeUndefined();
    expect(snap[videoStorageKey(newId)]).toBeUndefined();
    // Protected exemptIndex and active hiddenIndex survived intact
    expect((snap[STORAGE_KEYS.exemptIndex] as ExemptIndex)[exemptId]).toBe('s');
    expect((snap[STORAGE_KEYS.hiddenIndex] as HiddenIndex)[activeHiddenId]).toBe(now - 1000);
    expect(snap[videoStorageKey(activeHiddenId)]).toBeDefined();
    // storageFull marked true so new hides are refused
    expect((snap[STORAGE_KEYS.meta] as MetaRecord).storageFull).toBe(true);
  });

  it('prunes idle and excess disposable v:* records without ever evicting active hiddenIndex entries', () => {
    const now = 1_800_000_000_000;
    const hiddenId = makeVideoId(1);
    const idleId = makeVideoId(2);
    const oldNonHiddenId = makeVideoId(3);
    const recentNonHiddenId = makeVideoId(4);

    const hiddenIndex: HiddenIndex = { [hiddenId]: now - 1000 };
    const videos: Record<string, VideoRecord> = {
      [hiddenId]: {
        c: 3,
        n: 3,
        f: 1,
        l: now - IDLE_PRUNE_AGE_MS - DAY_MS,
        ch: null,
        chn: null,
        hc: null,
      },
      [idleId]: { c: 1, n: 1, f: 1, l: now - IDLE_PRUNE_AGE_MS - 1, ch: null, chn: null, hc: null },
      [oldNonHiddenId]: { c: 1, n: 1, f: 1, l: now - 5000, ch: null, chn: null, hc: null },
      [recentNonHiddenId]: { c: 1, n: 1, f: 1, l: now - 1000, ch: null, chn: null, hc: null },
    };

    const res = pruneVideoRecords(videos, hiddenIndex, now, 2);
    expect(res.kept[hiddenId]).toBeDefined();
    expect(res.kept[recentNonHiddenId]).toBeDefined();
    expect(res.kept[idleId]).toBeUndefined();
    expect(res.kept[oldNonHiddenId]).toBeUndefined();
    expect(res.removedKeys).toContain(videoStorageKey(idleId));
    expect(res.removedKeys).toContain(videoStorageKey(oldNonHiddenId));
  });

  it('marks storageFull at the 4.5 MB soft cap and prunes expired hides/receipts/stats days', () => {
    expect(shouldMarkStorageFull(STORAGE_SOFT_CAP_BYTES - 1)).toBe(false);
    expect(shouldMarkStorageFull(STORAGE_SOFT_CAP_BYTES)).toBe(true);

    const now = 1_800_000_000_000;
    const { hiddenIndex, expiredIds } = pruneExpiredHides(
      { [makeVideoId(1)]: now - 48 * 3600 * 1000, [makeVideoId(2)]: now - 1000 },
      48 * 3600 * 1000,
      now,
    );
    expect(expiredIds).toEqual([makeVideoId(1)]);
    expect(Object.keys(hiddenIndex)).toEqual([makeVideoId(2)]);

    const prunedReceipts = pruneReceipts(
      {
        old: {
          epoch: 1,
          lastSeq: 1,
          servedDone: true,
          seen: [],
          clicked: [],
          at: now - 25 * 3600 * 1000,
        },
        fresh: { epoch: 1, lastSeq: 1, servedDone: true, seen: [], clicked: [], at: now - 1000 },
      },
      now,
    );
    expect(Object.keys(prunedReceipts)).toEqual(['fresh']);

    const days: StatsDays = {};
    for (let i = 1; i <= 10; i++) {
      days[`2026-12-${String(i).padStart(2, '0')}`] = {
        imp: i,
        hides: 0,
        clicks: 0,
        served: 0,
        fresh: 0,
        ch: {},
      };
    }
    const prunedDays = pruneStatsDays(days);
    expect(Object.keys(prunedDays)).toHaveLength(MAX_STATS_DAYS);
    expect(prunedDays['2026-12-01']).toBeUndefined();
    expect(prunedDays['2026-12-10']).toBeDefined();
  });

  it('keeps <= 10,000 video records after rejected remove on same-worker retry and after restart', async () => {
    const now = 1_798_372_800_000;
    const clock = createFakeClock(now);
    const activeHiddenId = makeVideoId(50_000);
    const exemptId = makeVideoId(60_000);
    const oldestDisposableId = makeVideoId(0);
    const newVideoId = 'aaaaaaaaaaa';

    const seed: Record<string, unknown> = {
      [STORAGE_KEYS.meta]: createDefaultMeta(now),
      [STORAGE_KEYS.settings]: DEFAULT_SETTINGS,
      [STORAGE_KEYS.exemptIndex]: { [exemptId]: 'c' } satisfies ExemptIndex,
      [STORAGE_KEYS.hiddenIndex]: { [activeHiddenId]: now - 1000 } satisfies HiddenIndex,
      [STORAGE_KEYS.statsDays]: {},
      [STORAGE_KEYS.statsLastLoad]: createDefaultLastLoad(),
      [STORAGE_KEYS.receipts]: {},
      [videoStorageKey(activeHiddenId)]: {
        c: 3,
        n: 3,
        f: now - 100_000,
        l: now - 100_000,
        ch: null,
        chn: null,
        hc: now - 1000,
      } satisfies VideoRecord,
    };

    for (let i = 0; i < MAX_TRACKED_VIDEOS - 1; i++) {
      const id = makeVideoId(i);
      seed[videoStorageKey(id)] = {
        c: 1,
        n: 1,
        f: now - 50_000 + i,
        l: now - 50_000 + i,
        ch: null,
        chn: null,
        hc: null,
      } satisfies VideoRecord;
    }

    let failFirstRemove = true;
    const storage = createMemoryStorageBackend({
      initial: seed,
      onBeforeRemove: () => {
        if (failFirstRemove) {
          failFirstRemove = false;
          throw new Error('Simulated transient storage.remove failure');
        }
      },
    });

    const writer = createStorageWriter({ storage, clock });
    await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'prune-retry-load' });
    await writer.dispatch({
      v: 1,
      type: 'served',
      loadId: 'prune-retry-load',
      epoch: 1,
      seq: 0,
      videoIds: [newVideoId],
    });

    const batch = {
      v: 1 as const,
      type: 'impressions' as const,
      loadId: 'prune-retry-load',
      epoch: 1,
      seq: 1,
      items: [{ videoId: newVideoId, ch: '@chanA', chn: 'Chan A' }],
    };

    // First attempt fails during storage.remove
    await expect(writer.dispatch(batch)).rejects.toThrow(
      'Simulated transient storage.remove failure',
    );

    // Same-worker retry succeeds and enforces <= 10,000 video records
    const retryRes = await writer.dispatch(batch);
    expect(retryRes).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });

    const snapAfterRetry = storage.snapshot();
    expect(Object.keys(snapAfterRetry).filter(isVideoStorageKey)).toHaveLength(MAX_TRACKED_VIDEOS);
    expect((snapAfterRetry[videoStorageKey(newVideoId)] as VideoRecord).c).toBe(1);
    expect((snapAfterRetry[videoStorageKey(newVideoId)] as VideoRecord).n).toBe(1);
    expect(snapAfterRetry[videoStorageKey(oldestDisposableId)]).toBeUndefined();
    expect(snapAfterRetry[videoStorageKey(activeHiddenId)]).toBeDefined();
    expect((snapAfterRetry[STORAGE_KEYS.exemptIndex] as ExemptIndex)[exemptId]).toBe('c');

    // Restarted writer replay deduplicates without exceeding cap or double-counting
    const restarted = createStorageWriter({ storage, clock });
    const replayRes = await restarted.dispatch(batch);
    expect(replayRes).toEqual({ ok: true, type: 'impressions', deduped: true, applied: 0 });

    const snapAfterRestart = storage.snapshot();
    expect(Object.keys(snapAfterRestart).filter(isVideoStorageKey)).toHaveLength(
      MAX_TRACKED_VIDEOS,
    );
    expect((snapAfterRestart[videoStorageKey(newVideoId)] as VideoRecord).c).toBe(1);
    expect((snapAfterRestart[videoStorageKey(newVideoId)] as VideoRecord).n).toBe(1);
    expect(snapAfterRestart[videoStorageKey(oldestDisposableId)]).toBeUndefined();
    expect(snapAfterRestart[videoStorageKey(activeHiddenId)]).toBeDefined();
    expect((snapAfterRestart[STORAGE_KEYS.exemptIndex] as ExemptIndex)[exemptId]).toBe('c');
  });

  it('recovers <= 10,000 video records after onAfterSet crash and cold-start over-cap storage', async () => {
    const now = 1_798_372_800_000;
    const clock = createFakeClock(now);
    const activeHiddenId = makeVideoId(50_000);
    const exemptId = makeVideoId(60_000);
    const oldestDisposableId = makeVideoId(0);
    const newVideoId = 'aaaaaaaaaaa';

    const makeSeed = (): Record<string, unknown> => {
      const seed: Record<string, unknown> = {
        [STORAGE_KEYS.meta]: createDefaultMeta(now),
        [STORAGE_KEYS.settings]: DEFAULT_SETTINGS,
        [STORAGE_KEYS.exemptIndex]: { [exemptId]: 's' } satisfies ExemptIndex,
        [STORAGE_KEYS.hiddenIndex]: { [activeHiddenId]: now - 1000 } satisfies HiddenIndex,
        [STORAGE_KEYS.statsDays]: {},
        [STORAGE_KEYS.statsLastLoad]: createDefaultLastLoad(),
        [STORAGE_KEYS.receipts]: {},
        [videoStorageKey(activeHiddenId)]: {
          c: 3,
          n: 3,
          f: now - 100_000,
          l: now - 100_000,
          ch: null,
          chn: null,
          hc: now - 1000,
        } satisfies VideoRecord,
      };
      for (let i = 0; i < MAX_TRACKED_VIDEOS - 1; i++) {
        const id = makeVideoId(i);
        seed[videoStorageKey(id)] = {
          c: 1,
          n: 1,
          f: now - 50_000 + i,
          l: now - 50_000 + i,
          ch: null,
          chn: null,
          hc: null,
        } satisfies VideoRecord;
      }
      return seed;
    };

    // Case A: worker crashes in onAfterSet immediately after video write
    let crashAfterVideoSet = true;
    const storageA = createMemoryStorageBackend({
      initial: makeSeed(),
      onAfterSet: (items) => {
        if (
          crashAfterVideoSet &&
          Object.prototype.hasOwnProperty.call(items, videoStorageKey(newVideoId))
        ) {
          crashAfterVideoSet = false;
          throw new Error('Simulated worker stop right after storage.set');
        }
      },
    });
    const writerA1 = createStorageWriter({ storage: storageA, clock });
    await writerA1.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'crash-after-set' });
    await writerA1.dispatch({
      v: 1,
      type: 'served',
      loadId: 'crash-after-set',
      epoch: 1,
      seq: 0,
      videoIds: [newVideoId],
    });
    const batchA = {
      v: 1 as const,
      type: 'impressions' as const,
      loadId: 'crash-after-set',
      epoch: 1,
      seq: 1,
      items: [{ videoId: newVideoId, ch: null, chn: null }],
    };
    await expect(writerA1.dispatch(batchA)).rejects.toThrow(
      'Simulated worker stop right after storage.set',
    );

    const writerA2 = createStorageWriter({ storage: storageA, clock });
    const replayA = await writerA2.dispatch(batchA);
    expect(replayA).toEqual({ ok: true, type: 'impressions', deduped: true, applied: 0 });
    const snapA = storageA.snapshot();
    expect(Object.keys(snapA).filter(isVideoStorageKey)).toHaveLength(MAX_TRACKED_VIDEOS);
    expect((snapA[videoStorageKey(newVideoId)] as VideoRecord).c).toBe(1);
    expect(snapA[videoStorageKey(oldestDisposableId)]).toBeUndefined();
    expect(snapA[videoStorageKey(activeHiddenId)]).toBeDefined();
    expect((snapA[STORAGE_KEYS.exemptIndex] as ExemptIndex)[exemptId]).toBe('s');

    // Case B: pre-existing 10,001 records + committed receipt on cold start (interrupted post-set cleanup)
    const seedB = makeSeed();
    seedB[videoStorageKey(newVideoId)] = {
      c: 1,
      n: 1,
      f: now,
      l: now,
      ch: null,
      chn: null,
      hc: null,
    } satisfies VideoRecord;
    seedB[STORAGE_KEYS.receipts] = {
      'interrupted-load': {
        epoch: 1,
        lastSeq: 1,
        servedDone: true,
        seen: [newVideoId],
        clicked: [],
        at: now,
        ord: 1,
      },
    } satisfies ReceiptsMap;

    const storageB = createMemoryStorageBackend({ initial: seedB });
    expect(Object.keys(storageB.snapshot()).filter(isVideoStorageKey)).toHaveLength(
      MAX_TRACKED_VIDEOS + 1,
    );

    const writerB = createStorageWriter({ storage: storageB, clock });
    const replayB = await writerB.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'interrupted-load',
      epoch: 1,
      seq: 1,
      items: [{ videoId: newVideoId, ch: null, chn: null }],
    });
    expect(replayB).toEqual({ ok: true, type: 'impressions', deduped: true, applied: 0 });

    const snapB = storageB.snapshot();
    expect(Object.keys(snapB).filter(isVideoStorageKey)).toHaveLength(MAX_TRACKED_VIDEOS);
    expect((snapB[videoStorageKey(newVideoId)] as VideoRecord).c).toBe(1);
    expect(snapB[videoStorageKey(oldestDisposableId)]).toBeUndefined();
    expect(snapB[videoStorageKey(activeHiddenId)]).toBeDefined();
    expect((snapB[STORAGE_KEYS.exemptIndex] as ExemptIndex)[exemptId]).toBe('s');
  });
});

it('uses stable ties and trims stale maps without reviving old entries on retry', () => {
  const now = new Date(2026, 11, 28, 12).getTime();
  const live = { at: now, epoch: 1 };
  const stale = { at: now, epoch: 2 };
  const receipts = { live, stale, expired: { ...live, at: now - DAY_MS - 1 } };
  const days = { '2026-12-21': {}, '2026-12-22': {} };
  const pending = { receipts, 'stats:days': days };
  const store = {
    ...pending,
    'v:bbbbbbbbbbb': { l: now },
    'v:aaaaaaaaaaa': { l: now },
    'v:ccccccccccc': { l: 0 },
  };
  const plan = planEmergencyPrune(store, pending, now, 1, 2000, 1000);
  expect(plan.remove).toEqual(['v:ccccccccccc', 'v:aaaaaaaaaaa', 'v:bbbbbbbbbbb']);
  expect(plan.retry).toEqual({ receipts: { live }, 'stats:days': { '2026-12-22': {} } });
  expect(pending.receipts.stale).toEqual(stale);
});

it('accounts for Chrome numeric storage widths when sizing retries near quota', () => {
  const bytes = (n: number) => estimateStorageBytes({ sample: { at: n } });
  expect(bytes(1798372800123)).toBe(31);
  expect(bytes(1798372800120)).toBe(30);
  expect(bytes(1798372800000)).toBe(26);
  expect(bytes(2592000000)).toBe(25);
  expect(bytes(2147483647)).toBe(23);
  const plan = planEmergencyPrune(
    { 'v:aaaaaaaaaaa': { l: 1 }, 'v:bbbbbbbbbbb': { l: 2 } },
    { sample: { at: 1798372800123 } },
    1798372800123,
    1,
    990,
    1000,
  );
  expect(plan.remove).toEqual(['v:aaaaaaaaaaa', 'v:bbbbbbbbbbb']);
});
