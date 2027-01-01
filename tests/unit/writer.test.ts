import { describe, expect, it, vi } from 'vitest';
import { createRouteGuard } from '../../src/content/route-guard';
import { createFakeClock } from '../../src/core/clock';
import {
  createDefaultMeta,
  STORAGE_KEYS,
  videoStorageKey,
  type ReceiptsMap,
  type StatsDays,
  type StatsLastLoad,
  type VideoRecord,
} from '../../src/core/model';
import {
  DEFAULT_HIDE_DURATION_MS,
  HOUR_MS,
  MAX_HIDDEN_IDS,
  MAX_HIDE_DURATION_MS,
  MAX_RECEIPTS,
  RECEIPT_TTL_MS,
} from '../../src/core/settings';
import { createMemoryStorageBackend } from '../../src/platform/store';
import { createStorageWriter, type StorageWriter } from '../../src/platform/writer';

const VID_A = 'aaaaaaaaaaa';
const VID_B = 'bbbbbbbbbbb';

class MiniEventTarget {
  addEventListener(): void {}
  removeEventListener(): void {}
}

async function beginLoad(
  writer: StorageWriter,
  loadId: string,
  videoIds: string[] = [VID_A],
  epoch = 1,
): Promise<void> {
  const snap = await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId });
  expect(snap.ok).toBe(true);
  const served = await writer.dispatch({
    v: 1,
    type: 'served',
    loadId,
    epoch,
    seq: 0,
    videoIds,
  });
  expect(served.ok).toBe(true);
}

describe('idempotent single-writer FIFO queue', () => {
  it('counts simultaneous independent tabs at identical Date.now() without loadId collision and deduplicates replay after SW restart', async () => {
    const fixedNow = 1_798_372_800_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      const clock = createFakeClock(fixedNow);
      const storage = createMemoryStorageBackend();
      const writer1 = createStorageWriter({ storage, clock });

      const guard1 = createRouteGuard({
        isIncognito: false,
        getLocation: () => ({ pathname: '/', search: '' }),
        eventTarget: new MiniEventTarget(),
        onEnterHome: () => {},
      });
      const guard2 = createRouteGuard({
        isIncognito: false,
        getLocation: () => ({ pathname: '/', search: '' }),
        eventTarget: new MiniEventTarget(),
        onEnterHome: () => {},
      });

      const loadId1 = guard1.getActiveLoadId()!;
      const loadId2 = guard2.getActiveLoadId()!;
      expect(loadId1).not.toBe(loadId2);

      // Interleaved multi-tab handshake and impressions via Promise.all
      await Promise.all([
        writer1.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: loadId1 }, 1),
        writer1.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: loadId2 }, 2),
      ]);
      await Promise.all([
        writer1.dispatch(
          { v: 1, type: 'served', loadId: loadId1, epoch: 1, seq: 0, videoIds: [VID_A] },
          1,
        ),
        writer1.dispatch(
          { v: 1, type: 'served', loadId: loadId2, epoch: 1, seq: 0, videoIds: [VID_A] },
          2,
        ),
      ]);
      const [imp1, imp2] = await Promise.all([
        writer1.dispatch(
          {
            v: 1,
            type: 'impressions',
            loadId: loadId1,
            epoch: 1,
            seq: 1,
            items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
          },
          1,
        ),
        writer1.dispatch(
          {
            v: 1,
            type: 'impressions',
            loadId: loadId2,
            epoch: 1,
            seq: 1,
            items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
          },
          2,
        ),
      ]);
      expect(imp1).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });
      expect(imp2).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });

      // Restart writer and replay both batches -> total must remain 2
      const writer2 = createStorageWriter({ storage, clock });
      const replay1 = await writer2.dispatch(
        {
          v: 1,
          type: 'impressions',
          loadId: loadId1,
          epoch: 1,
          seq: 1,
          items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
        },
        1,
      );
      const replay2 = await writer2.dispatch(
        {
          v: 1,
          type: 'impressions',
          loadId: loadId2,
          epoch: 1,
          seq: 1,
          items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
        },
        2,
      );
      expect(replay1).toEqual({ ok: true, type: 'impressions', deduped: true, applied: 0 });
      expect(replay2).toEqual({ ok: true, type: 'impressions', deduped: true, applied: 0 });

      const rec = storage.snapshot()[videoStorageKey(VID_A)] as VideoRecord;
      expect(rec.c).toBe(2);
      expect(rec.n).toBe(2);

      guard1.destroy();
      guard2.destroy();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('deduplicates replayed batch after lost reply + concurrent Tab B + simulated SW restart', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    const storage = createMemoryStorageBackend();

    const writer1 = createStorageWriter({ storage, clock });

    await beginLoad(writer1, 'tab-a-load-1');
    await beginLoad(writer1, 'tab-b-load-1');

    // Tab A commits seq:1 (imagine reply is lost after write)
    const rA1 = await writer1.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'tab-a-load-1',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
    });
    expect(rA1).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });

    // Tab B commits seq:1 for the same video
    const rB1 = await writer1.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'tab-b-load-1',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
    });
    expect(rB1).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });

    // Simulated SW restart: brand-new writer instance against the same persisted storage
    const writer2 = createStorageWriter({ storage, clock });

    // Tab A replays seq:1 because it never received the first ack
    const rAReplay = await writer2.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'tab-a-load-1',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
    });
    expect(rAReplay).toEqual({ ok: true, type: 'impressions', deduped: true, applied: 0 });

    const snap = storage.snapshot();
    const rec = snap[videoStorageKey(VID_A)] as VideoRecord;
    expect(rec.c).toBe(2);
    expect(rec.n).toBe(2);
  });

  it('rejects out-of-order impressions/suppressed/exempt before initial served (seq:0) without mutating state', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    const storage = createMemoryStorageBackend();
    const writer = createStorageWriter({ storage, clock });

    // 1. Unregistered loadId (no getLoadSnapshot)
    const unregImp = await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'unregistered-load',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: null, chn: null }],
    });
    expect(unregImp).toMatchObject({ ok: false, code: 'missing_receipt' });
    expect(storage.snapshot()[videoStorageKey(VID_A)]).toBeUndefined();

    // 2. Registered via getLoadSnapshot, but served (seq:0) has NOT run yet
    await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'fresh-load' });
    const earlyImp = await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'fresh-load',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: null, chn: null }],
    });
    expect(earlyImp).toMatchObject({ ok: false, code: 'served_required' });
    expect(storage.snapshot()[videoStorageKey(VID_A)]).toBeUndefined();

    const earlyExempt = await writer.dispatch({
      v: 1,
      type: 'exempt',
      loadId: 'fresh-load',
      epoch: 1,
      seq: 1,
      videoId: VID_A,
      ch: '@chanA',
      chn: 'Chan A',
      reason: 'click',
    });
    expect(earlyExempt).toMatchObject({ ok: false, code: 'served_required' });

    // 3. Subsequent served (seq:0) still succeeds cleanly and updates stats:lastLoad
    const served = await writer.dispatch({
      v: 1,
      type: 'served',
      loadId: 'fresh-load',
      epoch: 1,
      seq: 0,
      videoIds: [VID_A, VID_B],
    });
    expect(served).toEqual({ ok: true, type: 'served', deduped: false, fresh: 2, served: 2 });
    const lastLoad = storage.snapshot()[STORAGE_KEYS.statsLastLoad] as StatsLastLoad;
    expect(lastLoad.served).toBe(2);
    expect(lastLoad.fresh).toBe(2);
  });

  it('prevents double counting on stale retries of served, impressions, and click exempt after receipt eviction + SW restart', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    const storage = createMemoryStorageBackend();
    const writer1 = createStorageWriter({ storage, clock });

    // Commit load A: getLoadSnapshot -> served (seq:0) -> impressions (seq:1) -> click exempt (seq:2)
    await beginLoad(writer1, 'load-A', [VID_A, VID_B]);
    const impA = await writer1.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'load-A',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
    });
    expect(impA).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });

    const clickA = await writer1.dispatch({
      v: 1,
      type: 'exempt',
      loadId: 'load-A',
      epoch: 1,
      seq: 2,
      videoId: VID_B,
      ch: '@chanB',
      chn: 'Chan B',
      reason: 'click',
    });
    expect(clickA).toEqual({ ok: true, type: 'exempt', deduped: false });

    const statsBeforeEviction = Object.values(
      storage.snapshot()[STORAGE_KEYS.statsDays] as StatsDays,
    )[0]!;
    expect(statsBeforeEviction.clicks).toBe(1);
    const servedBeforeEviction = statsBeforeEviction.served;

    // Advance 1 ms per dispatch and commit MAX_RECEIPTS (32) distinct loads to evict load-A's receipt
    for (let i = 0; i < MAX_RECEIPTS; i++) {
      clock.advance(1);
      await beginLoad(writer1, `evictor-load-${i}`, [VID_A]);
    }

    const servedAfterEvictors = Object.values(
      storage.snapshot()[STORAGE_KEYS.statsDays] as StatsDays,
    )[0]!.served;
    expect(servedAfterEvictors).toBe(servedBeforeEviction + MAX_RECEIPTS);

    // Restart SW (new writer against same storage) and replay stale load-A seq:0, seq:1, seq:2
    const writer2 = createStorageWriter({ storage, clock });

    const staleServed = await writer2.dispatch({
      v: 1,
      type: 'served',
      loadId: 'load-A',
      epoch: 1,
      seq: 0,
      videoIds: [VID_A, VID_B],
    });
    expect(staleServed).toMatchObject({ ok: false, code: 'missing_receipt' });

    const staleImp = await writer2.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'load-A',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: '@chanA', chn: 'Chan A' }],
    });
    expect(staleImp).toMatchObject({ ok: false, code: 'missing_receipt' });

    const staleClick = await writer2.dispatch({
      v: 1,
      type: 'exempt',
      loadId: 'load-A',
      epoch: 1,
      seq: 2,
      videoId: VID_B,
      ch: '@chanB',
      chn: 'Chan B',
      reason: 'click',
    });
    expect(staleClick).toMatchObject({ ok: false, code: 'missing_receipt' });

    // Confirm zero double-counting across impressions, served, and clicks
    const recA = storage.snapshot()[videoStorageKey(VID_A)] as VideoRecord;
    expect(recA.c).toBe(1);
    expect(recA.n).toBe(1);

    const statsAfterReplays = Object.values(
      storage.snapshot()[STORAGE_KEYS.statsDays] as StatsDays,
    )[0]!;
    expect(statsAfterReplays.served).toBe(servedAfterEvictors);
    expect(statsAfterReplays.clicks).toBe(1);
    expect(statsAfterReplays.ch['@chanB']?.clk).toBe(1);
  });

  it('rejects stale retries once receipt exceeds 24h TTL even without other loads', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    const storage = createMemoryStorageBackend();
    const writer = createStorageWriter({ storage, clock });

    await beginLoad(writer, 'load-ttl', [VID_A]);
    const first = await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'load-ttl',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: null, chn: null }],
    });
    expect(first).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });

    clock.advance(RECEIPT_TTL_MS + 1);
    const expiredRetry = await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'load-ttl',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: null, chn: null }],
    });
    expect(expiredRetry).toMatchObject({ ok: false, code: 'missing_receipt' });

    const rec = storage.snapshot()[videoStorageKey(VID_A)] as VideoRecord;
    expect(rec.c).toBe(1);
  });

  it('recovers cleanly after a storage write failure before commit and applies retry once', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    let failNextImpressionWrite = true;
    const storage = createMemoryStorageBackend({
      onBeforeSet: (items) => {
        if (failNextImpressionWrite && Object.keys(items).includes(videoStorageKey(VID_A))) {
          failNextImpressionWrite = false;
          throw new Error('Simulated transient storage write error');
        }
      },
    });
    const writer = createStorageWriter({ storage, clock });
    await beginLoad(writer, 'load-fail-1');

    await expect(
      writer.dispatch({
        v: 1,
        type: 'impressions',
        loadId: 'load-fail-1',
        epoch: 1,
        seq: 1,
        items: [{ videoId: VID_A, ch: null, chn: null }],
      }),
    ).rejects.toThrow('Simulated transient storage write error');

    // Queue must not be stalled; retry succeeds and counts exactly once
    const retryRes = await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'load-fail-1',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: null, chn: null }],
    });
    expect(retryRes).toEqual({ ok: true, type: 'impressions', deduped: false, applied: 1 });
    const rec = storage.snapshot()[videoStorageKey(VID_A)] as VideoRecord;
    expect(rec.c).toBe(1);
  });

  it('deduplicates duplicate served (seq:0) and duplicate click exemptions in the same loadId', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    const storage = createMemoryStorageBackend();
    const writer = createStorageWriter({ storage, clock });

    await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'load-served' });
    const s1 = await writer.dispatch({
      v: 1,
      type: 'served',
      loadId: 'load-served',
      epoch: 1,
      seq: 0,
      videoIds: [VID_A, VID_B, VID_A],
    });
    expect(s1).toEqual({ ok: true, type: 'served', deduped: false, fresh: 2, served: 2 });

    const s2 = await writer.dispatch({
      v: 1,
      type: 'served',
      loadId: 'load-served',
      epoch: 1,
      seq: 0,
      videoIds: [VID_A, VID_B],
    });
    expect(s2).toEqual({ ok: true, type: 'served', deduped: true, fresh: 0, served: 0 });

    await writer.dispatch({
      v: 1,
      type: 'exempt',
      loadId: 'load-served',
      epoch: 1,
      seq: 1,
      videoId: VID_A,
      ch: '@chanA',
      chn: 'Chan A',
      reason: 'click',
    });
    // Exact seq:1 replay -> deduped
    const dupClickSeq = await writer.dispatch({
      v: 1,
      type: 'exempt',
      loadId: 'load-served',
      epoch: 1,
      seq: 1,
      videoId: VID_A,
      ch: '@chanA',
      chn: 'Chan A',
      reason: 'click',
    });
    expect(dupClickSeq).toEqual({ ok: true, type: 'exempt', deduped: true });

    // Same video clicked again in same loadId with higher seq -> click count must stay 1
    await writer.dispatch({
      v: 1,
      type: 'exempt',
      loadId: 'load-served',
      epoch: 1,
      seq: 2,
      videoId: VID_A,
      ch: '@chanA',
      chn: 'Chan A',
      reason: 'click',
    });

    const days = storage.snapshot()[STORAGE_KEYS.statsDays] as StatsDays;
    const onlyDay = Object.values(days)[0];
    expect(onlyDay?.served).toBe(2);
    expect(onlyDay?.fresh).toBe(2);
    expect(onlyDay?.clicks).toBe(1);
    expect(onlyDay?.ch['@chanA']?.clk).toBe(1);
  });

  it('serializes concurrent popup + options updateSettings patches without clobbering', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    const storage = createMemoryStorageBackend();
    const writer = createStorageWriter({ storage, clock });

    const [p1, p2] = await Promise.all([
      writer.dispatch({ v: 1, type: 'updateSettings', epoch: 1, patch: { enabled: false } }),
      writer.dispatch({ v: 1, type: 'updateSettings', epoch: 1, patch: { threshold: 5 } }),
    ]);

    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    const stats = await writer.dispatch({ v: 1, type: 'getStats' });
    expect(stats.ok).toBe(true);
    if (stats.ok && stats.type === 'getStats') {
      expect(stats.settings.enabled).toBe(false);
      expect(stats.settings.threshold).toBe(5);
    }
  });

  it('increments meta.epoch on deleteAll and rejects late buffered batches from old tabs', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    const storage = createMemoryStorageBackend();
    const writer = createStorageWriter({ storage, clock });

    await beginLoad(writer, 'old-tab-load');
    await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'old-tab-load',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: null, chn: null }],
    });

    const delRes = await writer.dispatch({ v: 1, type: 'deleteAll', epoch: 1 });
    expect(delRes).toEqual({ ok: true, type: 'deleteAll', epoch: 2 });
    expect(storage.snapshot()[videoStorageKey(VID_A)]).toBeUndefined();

    const lateRes = await writer.dispatch({
      v: 1,
      type: 'impressions',
      loadId: 'old-tab-load',
      epoch: 1,
      seq: 2,
      items: [{ videoId: VID_B, ch: null, chn: null }],
    });
    expect(lateRes).toEqual({ ok: false, staleEpoch: true, currentEpoch: 2 });
    expect(storage.snapshot()[videoStorageKey(VID_B)]).toBeUndefined();
  });

  it('awaits cold-start ensureInitialized() exactly once before reducing first message', async () => {
    const clock = createFakeClock(1_798_372_800_000);
    const storage = createMemoryStorageBackend();
    const onInitialized = vi.fn();
    const writer = createStorageWriter({ storage, clock, onInitialized });

    const [s1, s2] = await Promise.all([
      writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'boot-1' }),
      writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'boot-2' }),
    ]);

    expect(onInitialized).toHaveBeenCalledTimes(1);
    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);
  });

  it('retains newly registered receipts at full 32-slot capacity when wall clock rolls back (F010)', async () => {
    const startMs = 1_798_372_800_000;
    const clock = createFakeClock(startMs);
    const storage = createMemoryStorageBackend();
    const writer1 = createStorageWriter({ storage, clock });

    const makeUuid = (n: number): string =>
      `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

    // Fill all 32 receipt slots with forward-moving timestamps
    for (let i = 0; i < MAX_RECEIPTS; i++) {
      clock.advance(1);
      await beginLoad(writer1, makeUuid(i), [VID_A]);
    }

    // Move system wall clock backward by 60 seconds
    clock.set(clock.now() - 60_000);

    const freshLoadId = makeUuid(32);
    const snapRes = await writer1.dispatch({
      v: 1,
      type: 'getLoadSnapshot',
      loadId: freshLoadId,
    });
    expect(snapRes).toMatchObject({ ok: true, type: 'getLoadSnapshot', enabled: true, epoch: 1 });

    const receiptsAfterSnap = storage.snapshot()[STORAGE_KEYS.receipts] as ReceiptsMap;
    expect(Object.keys(receiptsAfterSnap)).toHaveLength(MAX_RECEIPTS);
    expect(receiptsAfterSnap[freshLoadId]).toBeDefined();
    expect(receiptsAfterSnap[makeUuid(0)]).toBeUndefined();

    // Immediate served succeeds once
    const served1 = await writer1.dispatch({
      v: 1,
      type: 'served',
      loadId: freshLoadId,
      epoch: 1,
      seq: 0,
      videoIds: [VID_B],
    });
    expect(served1).toEqual({ ok: true, type: 'served', deduped: false, fresh: 1, served: 1 });

    // Restart writer while clock is still rolled back: replay dedupes
    const writer2 = createStorageWriter({ storage, clock });
    const servedReplay = await writer2.dispatch({
      v: 1,
      type: 'served',
      loadId: freshLoadId,
      epoch: 1,
      seq: 0,
      videoIds: [VID_B],
    });
    expect(servedReplay).toEqual({ ok: true, type: 'served', deduped: true, fresh: 0, served: 0 });

    // A second fresh UUID registered after restart during rollback also persists without evicting freshLoadId
    const secondFreshId = makeUuid(33);
    const snap2 = await writer2.dispatch({
      v: 1,
      type: 'getLoadSnapshot',
      loadId: secondFreshId,
    });
    expect(snap2).toMatchObject({ ok: true, type: 'getLoadSnapshot', enabled: true, epoch: 1 });

    const receiptsAfterSecond = storage.snapshot()[STORAGE_KEYS.receipts] as ReceiptsMap;
    expect(Object.keys(receiptsAfterSecond)).toHaveLength(MAX_RECEIPTS);
    expect(receiptsAfterSecond[secondFreshId]).toBeDefined();
    expect(receiptsAfterSecond[freshLoadId]).toBeDefined();
    expect(receiptsAfterSecond[makeUuid(1)]).toBeUndefined();

    const served2 = await writer2.dispatch({
      v: 1,
      type: 'served',
      loadId: secondFreshId,
      epoch: 1,
      seq: 0,
      videoIds: [VID_B],
    });
    expect(served2).toEqual({ ok: true, type: 'served', deduped: false, fresh: 1, served: 1 });

    // Evicted load cannot add served or impression counts
    const evictedServed = await writer2.dispatch({
      v: 1,
      type: 'served',
      loadId: makeUuid(0),
      epoch: 1,
      seq: 0,
      videoIds: [VID_A],
    });
    expect(evictedServed).toMatchObject({ ok: false, code: 'missing_receipt' });

    const evictedImp = await writer2.dispatch({
      v: 1,
      type: 'impressions',
      loadId: makeUuid(0),
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: null, chn: null }],
    });
    expect(evictedImp).toMatchObject({ ok: false, code: 'missing_receipt' });
    expect(storage.snapshot()[videoStorageKey(VID_A)]).toBeUndefined();
  });

  it('retains newly registered receipts at full 32-slot capacity when timestamps tie (F010)', async () => {
    const fixedNow = 1_798_372_800_000;
    const clock = createFakeClock(fixedNow);
    const storage = createMemoryStorageBackend();
    const writer1 = createStorageWriter({ storage, clock });

    const makeUuid = (n: number): string =>
      `11111111-1111-4000-8000-${String(n).padStart(12, '0')}`;

    // Register and serve 32 distinct loads at the exact same timestamp
    for (let i = 0; i < MAX_RECEIPTS; i++) {
      await beginLoad(writer1, makeUuid(i), [VID_A]);
    }

    // 33rd registration at the identical timestamp must persist and evict the oldest
    const freshLoadId = makeUuid(32);
    const snapRes = await writer1.dispatch({
      v: 1,
      type: 'getLoadSnapshot',
      loadId: freshLoadId,
    });
    expect(snapRes).toMatchObject({ ok: true, type: 'getLoadSnapshot', enabled: true, epoch: 1 });

    const receipts = storage.snapshot()[STORAGE_KEYS.receipts] as ReceiptsMap;
    expect(Object.keys(receipts)).toHaveLength(MAX_RECEIPTS);
    expect(receipts[freshLoadId]).toBeDefined();
    expect(receipts[makeUuid(0)]).toBeUndefined();

    // Served succeeds once and deduplicates across restart
    const served1 = await writer1.dispatch({
      v: 1,
      type: 'served',
      loadId: freshLoadId,
      epoch: 1,
      seq: 0,
      videoIds: [VID_B],
    });
    expect(served1).toEqual({ ok: true, type: 'served', deduped: false, fresh: 1, served: 1 });

    const writer2 = createStorageWriter({ storage, clock });
    const servedReplay = await writer2.dispatch({
      v: 1,
      type: 'served',
      loadId: freshLoadId,
      epoch: 1,
      seq: 0,
      videoIds: [VID_B],
    });
    expect(servedReplay).toEqual({ ok: true, type: 'served', deduped: true, fresh: 0, served: 0 });

    // Evicted load cannot add counts
    const evictedImp = await writer2.dispatch({
      v: 1,
      type: 'impressions',
      loadId: makeUuid(0),
      epoch: 1,
      seq: 1,
      items: [{ videoId: VID_A, ch: null, chn: null }],
    });
    expect(evictedImp).toMatchObject({ ok: false, code: 'missing_receipt' });
    expect(storage.snapshot()[videoStorageKey(VID_A)]).toBeUndefined();
  });
});

const start = new Date(2026, 11, 27, 23, 59, 59).getTime();
const keyA = videoStorageKey(VID_A);
const keyB = videoStorageKey(VID_B);
const record: VideoRecord = {
  c: 2,
  n: 5,
  f: start - 1000,
  l: start,
  ch: null,
  chn: null,
  hc: null,
};

function lifecycle(initial: Record<string, unknown> = {}, softCapBytes?: number) {
  const clock = createFakeClock(start);
  const storage = createMemoryStorageBackend({ initial });
  const writer = createStorageWriter({ clock, storage, softCapBytes });
  return { clock, storage, writer };
}
function snapshot(writer: StorageWriter, loadId: string) {
  return writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId });
}
function impress(writer: StorageWriter, loadId: string, seq = 1, ids = [VID_A]) {
  return writer.dispatch({
    v: 1,
    type: 'impressions',
    loadId,
    epoch: 1,
    seq,
    items: ids.map((videoId) => ({ videoId, ch: null, chn: null })),
  });
}
function suppress(writer: StorageWriter, loadId: string, seq = 1, videoIds = [VID_A]) {
  return writer.dispatch({ v: 1, type: 'suppressed', loadId, epoch: 1, seq, videoIds });
}
function duration(writer: StorageWriter, hideDurationMs: number) {
  return writer.dispatch({ v: 1, type: 'updateSettings', epoch: 1, patch: { hideDurationMs } });
}
function totalHides(days: unknown) {
  return Object.values(days as StatsDays).reduce((n, day) => n + day.hides, 0);
}

describe('removed list and title lifetime', () => {
  const list = { v: 1, type: 'getRemoved', offset: 0 } as const;
  const unhide = { v: 1, type: 'unhide', epoch: 1, videoId: VID_A, hiddenAt: start } as const;
  const initial = { hiddenIndex: { [VID_A]: start }, [keyA]: { ...record, title: 'Active' } };
  it('repairs active legacy titles even for counted or index-only hides without replaying stats', async () => {
    const { writer, storage } = lifecycle({
      hiddenIndex: { [VID_A]: start, [VID_B]: start },
      [keyA]: { ...record, hc: start },
    });
    await beginLoad(writer, 'legacy');
    const report = {
      v: 1,
      type: 'suppressed',
      loadId: 'legacy',
      epoch: 1,
      seq: 1,
      videoIds: [VID_A, VID_B],
      titles: ['界'.repeat(60), 'Index only'],
    } as const;
    const writes = vi.spyOn(storage, 'set');
    await writer.dispatch(report);
    expect(writes).toHaveBeenCalledOnce();
    expect(await writer.dispatch(report)).toMatchObject({ deduped: true });
    await writer.dispatch({ ...report, seq: 2, titles: ['Overwrite', 'Other'] });
    expect(storage.snapshot()[keyA]).toEqual({ ...record, hc: start, title: '界'.repeat(39) });
    expect(storage.snapshot()[keyB]).toMatchObject({ title: 'Index only', c: 0, n: 0 });
    expect(totalHides(storage.snapshot()['stats:days'] ?? {})).toBe(0);
    await writer.dispatch(unhide);
    await writer.dispatch({ ...report, seq: 3 });
    expect(storage.snapshot()[keyA]).not.toHaveProperty('title');
  });

  it('skips optional title repairs at the soft cap while committing suppression', async () => {
    const { writer, storage } = lifecycle({ hiddenIndex: { [VID_A]: start }, [keyA]: record });
    await beginLoad(writer, 'pressure');
    const used = vi.spyOn(storage, 'getBytesInUse');
    used.mockResolvedValueOnce(10_485_760);
    await writer.dispatch({
      v: 1,
      type: 'suppressed',
      loadId: 'pressure',
      epoch: 1,
      seq: 1,
      videoIds: [VID_A],
      titles: ['Optional'],
    });
    expect(storage.snapshot()[keyA]).toEqual({ ...record, hc: start });
    expect(totalHides(storage.snapshot()['stats:days'])).toBe(1);
  });

  it('only persists bounded titles on admission and commits one exemption for duplicate clicks', async () => {
    const { writer, storage } = lifecycle();
    const title = '界'.repeat(38) + '🚀';
    for (let i = 1; i <= 3; i++) {
      const loadId = 'pass' + i;
      await beginLoad(writer, loadId);
      await writer.dispatch({
        v: 1,
        type: 'impressions',
        epoch: 1,
        seq: 1,
        loadId,
        items: [{ videoId: VID_A, title: title + 'extra', ch: null, chn: 'One' }],
      });
      if (i < 3) expect(storage.snapshot()[keyA]).not.toHaveProperty('title');
    }
    expect(await writer.dispatch(list)).toMatchObject({
      total: 1,
      rows: [{ videoId: VID_A, title, hiddenAt: start, channel: 'One' }],
    });
    const [first, second] = await Promise.all([writer.dispatch(unhide), writer.dispatch(unhide)]);
    expect(first).toMatchObject({ ok: true, type: 'unhide' });
    expect(second).toMatchObject({ ok: false, code: 'stale_hide' });
    expect(storage.snapshot()).toMatchObject({
      hiddenIndex: {},
      exemptIndex: { [VID_A]: 'u' },
      [keyA]: { c: 0, hc: null, n: 3 },
    });
    expect(storage.snapshot()[keyA]).not.toHaveProperty('title');
  });
  it('refuses stale epochs and cycles without altering a newer hide', async () => {
    const { writer, storage } = lifecycle(initial);
    expect(await writer.dispatch({ ...unhide, epoch: 2 })).toMatchObject({ staleEpoch: true });
    expect(await writer.dispatch({ ...unhide, hiddenAt: start - 1 })).toMatchObject({
      code: 'stale_hide',
    });
    expect(storage.snapshot()).toMatchObject(initial);
  });
  it.each(['resetHidden', 'deleteAll', 'expiry', 'shorten'] as const)(
    'purges titles on %s',
    async (action) => {
      const { writer, clock, storage } = lifecycle(initial);
      if (action === 'expiry') clock.advance(DEFAULT_HIDE_DURATION_MS);
      else if (action === 'shorten') {
        clock.advance(HOUR_MS);
        await duration(writer, HOUR_MS);
      } else await writer.dispatch({ v: 1, type: action, epoch: 1 });
      expect(await writer.dispatch(list)).toMatchObject({ total: 0, rows: [] });
      expect(storage.snapshot()[keyA] ?? {}).not.toHaveProperty('title');
      expect(storage.snapshot().hiddenIndex).toEqual({});
    },
  );
  it('reclaims titles under pressure before sacrificing protected cycles', async () => {
    const { storage, writer } = lifecycle(initial);
    await writer.dispatch(list);
    const softCapBytes = await storage.getBytesInUse(null);
    const cold = createStorageWriter({ storage, clock: createFakeClock(start), softCapBytes });
    expect(await cold.dispatch(list)).toMatchObject({ total: 1, rows: [{ title: '' }] });
    expect(storage.snapshot()[keyA]).not.toHaveProperty('title');
    expect(storage.snapshot().meta).toMatchObject({ storageFull: false });
  });
  it('orders every active cycle, pages at 5000 and handles old title-less records', async () => {
    const ids = Array.from({ length: 5000 }, (_, i) => String(i).padStart(11, '0'));
    const { writer } = lifecycle({
      hiddenIndex: Object.fromEntries(ids.map((id, i) => [id, start - i])),
    });
    for (const offset of [0, 25, 4975]) {
      const page = await writer.dispatch({ ...list, offset });
      expect(page).toMatchObject({
        total: 5000,
        offset,
        rows: ids.slice(offset, offset + 25).map((videoId) => ({ videoId, title: '' })),
      });
    }
  });
});

describe('service-worker hiding lifecycle', () => {
  it.each([1, 2, 3, 5])(
    'freezes both tabs before threshold %i and skips further active impressions',
    async (threshold) => {
      const { writer, storage } = lifecycle();
      await writer.dispatch({ v: 1, type: 'updateSettings', epoch: 1, patch: { threshold } });
      await beginLoad(writer, 'open');
      for (let i = 1; i <= threshold; i++) {
        const load = 'load' + i;
        await beginLoad(writer, load);
        expect(storage.snapshot().hiddenIndex).toEqual({});
        expect(await impress(writer, load, 1, [VID_A, VID_A])).toMatchObject({ applied: 1 });
        expect(await impress(writer, load, 2)).toMatchObject({ applied: 0 });
        expect(await snapshot(writer, load)).toMatchObject({ hiddenIds: [] });
      }
      expect(await snapshot(writer, 'open')).toMatchObject({ hiddenIds: [] });
      expect(await impress(writer, 'open')).toMatchObject({ applied: 0 });
      await suppress(writer, 'open', 2);
      expect(await snapshot(writer, 'fresh')).toMatchObject({ hiddenIds: [VID_A] });
      expect(storage.snapshot()[keyA]).toMatchObject({ c: threshold, n: threshold, hc: null });
      expect(totalHides(storage.snapshot()['stats:days'])).toBe(0);
    },
  );

  it.each(['click', 'watched', 'unhide', 'shield'] as const)(
    'immediately removes a frozen hide on %s',
    async (reason) => {
      const { writer, storage } = lifecycle({
        hiddenIndex: { [VID_A]: start },
        [keyA]: { ...record, title: 'Active' },
      });
      await beginLoad(writer, 'a');
      await beginLoad(writer, 'b');
      expect(await snapshot(writer, 'a')).toMatchObject({ hiddenIds: [VID_A] });
      await writer.dispatch({
        v: 1,
        type: 'exempt',
        loadId: 'b',
        epoch: 1,
        seq: 1,
        reason,
        videoId: VID_A,
        ch: null,
        chn: null,
      });
      expect(await snapshot(writer, 'a')).toMatchObject({ hiddenIds: [] });
      expect(storage.snapshot()[keyA]).not.toHaveProperty('title');
      expect(await snapshot(writer, 'new')).toMatchObject({ hiddenIds: [] });
      await suppress(writer, 'a');
      expect(await impress(writer, 'a', 2)).toMatchObject({ applied: 0 });
      expect(storage.snapshot()).toMatchObject({
        hiddenIndex: {},
        [keyA]: { c: 0, n: 5, hc: null },
      });
      expect(totalHides(storage.snapshot()['stats:days'])).toBe(0);
    },
  );

  it('expires on snapshot without resurrecting after extension, including unrelated expired IDs', async () => {
    const { clock, writer, storage } = lifecycle({
      hiddenIndex: { [VID_A]: start, [VID_B]: start + 1 },
      [keyA]: record,
      [keyB]: record,
    });
    clock.advance(DEFAULT_HIDE_DURATION_MS - 1);
    expect(await snapshot(writer, 'before')).toMatchObject({ hiddenIds: [VID_A, VID_B] });
    clock.advance(1);
    expect(await snapshot(writer, 'boundary')).toMatchObject({ hiddenIds: [VID_B] });
    expect(storage.snapshot()[keyA]).toMatchObject({ c: 0, n: 5 });
    await duration(writer, MAX_HIDE_DURATION_MS);
    clock.advance(1);
    expect(await snapshot(writer, 'after')).toMatchObject({ hiddenIds: [VID_B] });
    expect(storage.snapshot().hiddenIndex).toEqual({ [VID_B]: start + 1 });
  });

  it.each([true, false])(
    'does not resurrect expired hides when extending without an intervening snapshot (shortened=%s)',
    async (shortened) => {
      const { clock, writer, storage } = lifecycle({
        hiddenIndex: { [VID_A]: start },
        [keyA]: record,
      });
      clock.advance(shortened ? HOUR_MS : DEFAULT_HIDE_DURATION_MS);
      if (shortened) await duration(writer, HOUR_MS);
      await duration(writer, MAX_HIDE_DURATION_MS);
      expect(storage.snapshot().hiddenIndex).toEqual({});
      expect(storage.snapshot()[keyA]).toMatchObject({ c: 0, n: 5 });
    },
  );

  it('expires in an impression batch, counts a full fresh cycle and ignores reports from the old one', async () => {
    const { clock, writer, storage } = lifecycle({
      hiddenIndex: { [VID_A]: start },
      [keyA]: { ...record, hc: start },
    });
    await duration(writer, HOUR_MS);
    await beginLoad(writer, 'old');
    await beginLoad(writer, 'first');
    clock.advance(HOUR_MS);
    await impress(writer, 'first');
    expect(storage.snapshot().hiddenIndex).toEqual({});
    expect(storage.snapshot()[keyA]).toMatchObject({ c: 1, n: 6, hc: null });
    await beginLoad(writer, 'second');
    await impress(writer, 'second');
    expect(storage.snapshot().hiddenIndex).toEqual({});
    await beginLoad(writer, 'third');
    await impress(writer, 'third');
    expect(storage.snapshot().hiddenIndex).toEqual({ [VID_A]: clock.now() });
    await suppress(writer, 'old');
    expect(totalHides(storage.snapshot()['stats:days'])).toBe(0);
    await beginLoad(writer, 'new');
    await suppress(writer, 'new');
    expect(totalHides(storage.snapshot()['stats:days'])).toBe(1);
    expect(storage.snapshot()[keyA]).toMatchObject({ c: 3, n: 8, hc: clock.now() });
  });

  it('commits hc, receipt and daily hides together once across tabs, midnight and restart', async () => {
    const { writer, clock, storage } = lifecycle({
      hiddenIndex: { [VID_A]: start, [VID_B]: start },
      [keyA]: record,
      [keyB]: record,
    });
    await beginLoad(writer, 'a');
    await beginLoad(writer, 'b');
    const writes = vi.spyOn(storage, 'set');
    await suppress(writer, 'a', 1, [VID_A, VID_A]);
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        receipts: expect.objectContaining({ a: expect.objectContaining({ lastSeq: 1 }) }),
        [keyA]: expect.objectContaining({ hc: start }),
        'stats:days': expect.objectContaining({
          '2026-12-27': expect.objectContaining({ hides: 1 }),
        }),
      }),
    );
    clock.advance(2000);
    const restarted = createStorageWriter({ storage, clock });
    expect(await suppress(restarted, 'a')).toMatchObject({ deduped: true });
    await Promise.all([
      suppress(restarted, 'a', 2, [VID_A, VID_B]),
      suppress(restarted, 'b', 1, [VID_A, VID_B]),
    ]);
    expect(storage.snapshot()['stats:days']).toMatchObject({
      '2026-12-27': { hides: 1 },
      '2026-12-28': { hides: 1 },
    });
    expect(storage.snapshot()[keyB]).toMatchObject({ hc: start });
  });

  it('fails open on an uncached snapshot retry and rejects newer cycles after restart', async () => {
    const { writer, clock, storage } = lifecycle({ [keyA]: record });
    await beginLoad(writer, 'early');
    await beginLoad(writer, 'retry');
    clock.advance(1);
    await beginLoad(writer, 'crossing');
    await impress(writer, 'crossing');
    const restarted = createStorageWriter({ storage, clock });
    expect(await snapshot(restarted, 'retry')).toMatchObject({ hiddenIds: [] });
    await suppress(restarted, 'early');
    await suppress(restarted, 'crossing', 2);
    expect(totalHides(storage.snapshot()['stats:days'])).toBe(0);
    expect(await snapshot(restarted, 'later')).toMatchObject({ hiddenIds: [VID_A] });
  });

  it('clears all counts on reset but keeps stats, lifetime history and exemptions', async () => {
    const { writer, storage } = lifecycle({
      hiddenIndex: { [VID_A]: start },
      exemptIndex: { ccccccccccc: 'w' },
      [keyA]: record,
      [keyB]: record,
    });
    await beginLoad(writer, 'a');
    await suppress(writer, 'a');
    const before = storage.snapshot();
    await writer.dispatch({ v: 1, type: 'resetHidden', epoch: 1 });
    expect(storage.snapshot()).toEqual({
      ...before,
      hiddenIndex: {},
      [keyA]: { ...record, c: 0 },
      [keyB]: { ...record, c: 0 },
    });
    await suppress(writer, 'a', 2);
    expect(storage.snapshot()['stats:days']).toEqual(before['stats:days']);
    expect(await snapshot(writer, 'a')).toMatchObject({ hiddenIds: [] });
  });
  it('ignores expired and stale-epoch suppression without counting', async () => {
    const { writer, clock, storage } = lifecycle({
      hiddenIndex: { [VID_A]: start },
      [keyA]: record,
    });
    await duration(writer, HOUR_MS);
    await beginLoad(writer, 'a');
    clock.advance(HOUR_MS);
    await suppress(writer, 'a');
    expect(storage.snapshot().hiddenIndex).toEqual({});
    expect(storage.snapshot()[keyA]).toMatchObject({ c: 0, hc: null });
    expect(totalHides(storage.snapshot()['stats:days'])).toBe(0);
    await writer.dispatch({ v: 1, type: 'deleteAll', epoch: 1 });
    const before = storage.snapshot();
    expect(await suppress(writer, 'a', 2)).toMatchObject({ staleEpoch: true });
    expect(storage.snapshot()).toEqual(before);
  });

  it('survives failure before a threshold commit and lost reply after suppression', async () => {
    const { writer, clock, storage } = lifecycle({ [keyA]: record });
    await beginLoad(writer, 'a');
    const before = storage.snapshot();
    const commit = storage.set.bind(storage);
    const writes = vi.spyOn(storage, 'set').mockRejectedValueOnce(new Error('write failed'));
    await expect(impress(writer, 'a')).rejects.toThrow('write failed');
    expect(storage.snapshot()).toEqual(before);
    await impress(writer, 'a');
    expect(storage.snapshot().hiddenIndex).toEqual({ [VID_A]: start });
    await beginLoad(writer, 'b');
    writes.mockImplementationOnce(async (items) => {
      await commit(items);
      throw new Error('lost reply');
    });
    await expect(suppress(writer, 'b')).rejects.toThrow('lost reply');
    const restarted = createStorageWriter({ storage, clock });
    expect(await suppress(restarted, 'b')).toMatchObject({ deduped: true });
    expect(totalHides(storage.snapshot()['stats:days'])).toBe(1);
    expect(storage.snapshot()[keyA]).toMatchObject({ hc: start, c: 3, n: 6 });
  });

  it('honors an existing full flag without removing active or exempt entries', async () => {
    const hiddenIndex = { [VID_B]: start };
    const exemptIndex = { ccccccccccc: 'u' };
    const { writer, storage } = lifecycle({
      meta: { ...createDefaultMeta(start), storageFull: true },
      // Receipt from before the latch, so a late batch must still respect it.
      receipts: { a: { epoch: 1, at: start, lastSeq: 0, servedDone: true, seen: [], clicked: [] } },
      [keyA]: record,
      hiddenIndex,
      exemptIndex,
    });
    expect(await impress(writer, 'a')).toMatchObject({ ok: true, storageFull: true, applied: 1 });
    expect(storage.snapshot().hiddenIndex).toEqual(hiddenIndex);
    expect(storage.snapshot().exemptIndex).toEqual(exemptIndex);
    const set = vi.spyOn(storage, 'set');
    expect(await snapshot(writer, 'b')).toMatchObject({ storageFull: true, hiddenIds: [VID_B] });
    expect(set).not.toHaveBeenCalled();
    expect(storage.snapshot().receipts).not.toHaveProperty('b');
  });

  it('uses the last free slot only once within a batch and persists storageFull', async () => {
    const active = Object.fromEntries(
      Array.from({ length: MAX_HIDDEN_IDS - 1 }, (_, i) => [String(i).padStart(11, '0'), start]),
    );
    const { writer, storage } = lifecycle({ hiddenIndex: active, [keyA]: record, [keyB]: record });
    await beginLoad(writer, 'a');
    expect(await impress(writer, 'a', 1, [VID_A, VID_B])).toMatchObject({
      ok: true,
      storageFull: true,
    });
    expect(storage.snapshot().hiddenIndex).toEqual({ ...active, [VID_A]: start });
    expect(storage.snapshot().meta).toMatchObject({ storageFull: true });
  });

  it.each([true, false])(
    'checks projected protected bytes after pruning (room for new hide=%s)',
    async (room) => {
      const spare = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [
          videoStorageKey(String(i).padStart(11, '0')),
          record,
        ]),
      );
      const { writer, storage } = lifecycle(
        {
          ...spare,
          receipts: {
            a: { epoch: 1, at: start, lastSeq: 0, servedDone: true, seen: [], clicked: [] },
          },
          hiddenIndex: { [VID_B]: start },
          exemptIndex: { ccccccccccc: 'u' },
          [keyA]: record,
          [keyB]: record,
        },
        room ? 1600 : 200,
      );
      await beginLoad(writer, 'a');
      await impress(writer, 'a');
      const after = storage.snapshot();
      expect(after.hiddenIndex).toEqual(
        room ? { [VID_B]: start, [VID_A]: start } : { [VID_B]: start },
      );
      expect(after.exemptIndex).toEqual({ ccccccccccc: 'u' });
      expect(after[keyB]).toEqual(record);
      expect(after.meta).toMatchObject({ storageFull: !room });
      if (room) {
        expect(after[keyA]).toMatchObject({ c: 3 });
        expect(await storage.getBytesInUse(null)).toBeLessThan(1600);
      } else expect(after[keyA]).toBeUndefined();
    },
  );
});

it.each([true, false])(
  'dispatches openShield once without an implicit click, write or exemption (success=%s)',
  async (ok) => {
    const storage = createMemoryStorageBackend();
    const result = ok ? ({ ok: true } as const) : ({ ok: false, reason: 'failed' } as const);
    const openShield = vi.fn(async () => result);
    const writer = createStorageWriter({ storage, clock: createFakeClock(100), openShield });
    await beginLoad(writer, 'home');
    const before = storage.snapshot();
    expect(await writer.dispatch({ v: 1, type: 'openShield', videoId: VID_A })).toEqual(result);
    expect(openShield.mock.calls).toEqual([[VID_A]]);
    expect(storage.snapshot()).toEqual(before);
    if (ok) {
      const msg = {
        v: 1,
        type: 'exempt',
        videoId: VID_A,
        loadId: 'home',
        epoch: 1,
        seq: 1,
        ch: '@one',
        chn: 'One',
        reason: 'shield',
      } as const;
      expect(await writer.dispatch(msg)).toMatchObject({ ok: true, deduped: false });
      expect(await writer.dispatch(msg)).toMatchObject({ ok: true, deduped: true });
      expect(storage.snapshot()).toMatchObject({
        exemptIndex: { [VID_A]: 's' },
        receipts: { home: { clicked: [] } },
        'stats:days': before['stats:days'],
      });
    }
  },
);
describe('projected popup reads in FIFO order', () => {
  const read = { v: 1, type: 'getStats' } as const;
  it('projects arrival-time freshness for delayed loads, duplicate IDs, and click before dwell', async () => {
    const { writer, clock, storage } = lifecycle();
    await snapshot(writer, 'slow');
    await beginLoad(writer, 'fast', [VID_A, VID_A]);
    const card = { ch: '@test', chn: 'Example', videoId: VID_A };
    const base = { v: 1, epoch: 1, loadId: 'fast' } as const;
    await writer.dispatch({ ...base, ...card, type: 'exempt', seq: 1, reason: 'click' });
    expect(
      await writer.dispatch({ ...base, type: 'impressions', seq: 2, items: [card] }),
    ).toMatchObject({ applied: 0 });
    clock.advance(1500);
    const late = {
      ...base,
      loadId: 'slow',
      type: 'served',
      seq: 0,
      videoIds: [VID_A, VID_B, VID_B],
    } as const;
    await writer.dispatch(late);
    await writer.dispatch(late);
    await writer.dispatch({
      ...base,
      loadId: 'slow',
      type: 'impressions',
      seq: 1,
      items: [{ ...card, videoId: VID_B }],
    });
    expect(storage.snapshot()['stats:days']).toMatchObject({
      '2026-12-27': { served: 1, imp: 0, clicks: 1 },
      '2026-12-28': { served: 2, imp: 1, clicks: 0 },
    });
    expect(await writer.dispatch(read)).toMatchObject({
      stats: { hidden7d: 0, freshLatest: 1 / 2, fresh7d: 2 / 3, pushy: [] },
    });
    await beginLoad(writer, 'empty', []);
    expect(await writer.dispatch(read)).toMatchObject({
      stats: { freshLatest: null, fresh7d: 2 / 3 },
    });
  });
  it('counts a cycle once and returns only the selected live tab/load and computed stats', async () => {
    const { writer, clock, storage } = lifecycle({
      hiddenIndex: { [VID_A]: start },
      [keyA]: record,
    });
    await beginLoad(writer, 'home');
    await suppress(writer, 'home');
    await suppress(writer, 'home', 2);
    await writer.dispatch({ v: 1, type: 'health', loadId: 'home', status: 'ok' }, 1);
    await writer.dispatch({ v: 1, type: 'health', loadId: 'broken', status: 'degraded' }, 2);
    const result = await writer.dispatch(read, 1, 'home');
    expect(result).toEqual({
      ok: true,
      type: 'getStats',
      removedCount: 1,
      epoch: 1,
      settings: expect.any(Object),
      storageFull: false,
      stats: { hidden7d: 1, pushy: [], freshLatest: 0, fresh7d: 0 },
      tabId: 1,
      tabHealth: { loadId: 'home', status: 'ok', updatedAt: start },
    });
    expect(await writer.dispatch(read, 2, 'broken')).toMatchObject({
      tabHealth: { status: 'degraded' },
    });
    expect(await writer.dispatch(read, 1, 'broken')).toMatchObject({ tabHealth: null });
    expect(await writer.dispatch(read, 1)).toMatchObject({ tabHealth: null });
    writer.clearTabHealth(1);
    expect(await writer.dispatch(read, 1, 'home')).toMatchObject({ tabHealth: null });
    expect(await createStorageWriter({ storage, clock }).dispatch(read, 2, 'broken')).toMatchObject(
      { tabHealth: null },
    );
  });
});
it('commits only accepted impressions with the receipt, excluding duplicates and cached attribution', async () => {
  const { writer, storage } = lifecycle({ [keyB]: { ...record, ch: '@cached' } });
  await beginLoad(writer, 'load', [VID_A, VID_B]);
  const writes = vi.spyOn(storage, 'set');
  const card = { videoId: VID_A, ch: '@channel', chn: 'Channel' };
  const message = {
    v: 1,
    type: 'impressions',
    loadId: 'load',
    epoch: 1,
    seq: 1,
    items: [card, card, { videoId: VID_B, ch: null, chn: null }],
  } as const;
  await writer.dispatch(message);
  await writer.dispatch(message);
  expect(writes).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      receipts: expect.objectContaining({ load: expect.objectContaining({ lastSeq: 1 }) }),
      'stats:days': expect.objectContaining({
        '2026-12-27': expect.objectContaining({
          imp: 2,
          ch: { '@channel': { n: 'Channel', imp: 1, clk: 0, lastImp: start } },
        }),
      }),
    }),
  );
  expect(await writer.dispatch({ v: 1, type: 'getStats' })).toMatchObject({
    stats: { pushy: [{ name: 'Channel', key: '@channel', impressions: 1 }] },
  });
});

describe('Options mutations in the SW FIFO', () => {
  const read = { v: 1, type: 'getSettings' } as const;
  const edit = { v: 1, type: 'updateSettings', epoch: 1 } as const;
  const deletion = { v: 1, type: 'deleteAll', epoch: 1 } as const;

  it('revalidates edits before writes even for direct dispatch', async () => {
    const { storage, writer } = lifecycle();
    await writer.dispatch(read);
    const set = vi.spyOn(storage, 'set');
    for (const patch of [
      {},
      { threshold: 0 },
      { threshold: 1, dwellMs: 999, visibleFloor: 4 },
      { dwellMs: 2001 },
      { dwellMs: 1500.1 },
      { visibleFloor: 3 },
      { visibleFloor: 9 },
      { visibleFloor: 5.5 },
      { threshold: 6 },
      { threshold: 2.25 },
      { hideDurationMs: HOUR_MS - 1 },
      { hideDurationMs: MAX_HIDE_DURATION_MS + 1 },
      { hideDurationMs: HOUR_MS + 0.5 },
      ...[NaN, Infinity, -Infinity].flatMap((value) => [
        { threshold: value },
        { dwellMs: value },
        { visibleFloor: value },
        { hideDurationMs: value },
      ]),
    ]) {
      expect(await writer.dispatch({ ...edit, patch })).toMatchObject({
        ok: false,
        code: 'invalid_payload',
      });
    }
    for (const epoch of [0, NaN, Infinity, 1.5]) {
      expect(await writer.dispatch({ ...deletion, epoch })).toMatchObject({
        ok: false,
        code: 'invalid_payload',
      });
    }
    expect(set).not.toHaveBeenCalled();
    for (const [threshold, hideDurationMs] of [
      [1, HOUR_MS],
      [5, MAX_HIDE_DURATION_MS],
    ] as const) {
      const patch = { threshold, hideDurationMs };
      expect(await writer.dispatch({ ...edit, patch })).toMatchObject({
        ok: true,
        settings: patch,
        epoch: 1,
      });
    }
  });

  it.each([true, false])(
    'merges concurrent controls and orders repeated fields, popup first %s',
    async (first) => {
      const { writer, storage } = lifecycle();
      const popup = [{ enabled: false }, { shieldEnabled: false }];
      const options = [
        { hideDurationMs: HOUR_MS },
        { threshold: 1, dwellMs: 1000, visibleFloor: 4 },
      ];
      const patches = [
        ...(first ? [...popup, ...options] : [...options, ...popup]),
        { threshold: 2 },
      ];
      const replies = await Promise.all(
        patches.map((patch) => writer.dispatch({ ...edit, patch })),
      );
      expect(replies[3]).toMatchObject({
        epoch: 1,
        settings: {
          threshold: 1,
          dwellMs: 1000,
          visibleFloor: 4,
          hideDurationMs: HOUR_MS,
          enabled: false,
          shieldEnabled: false,
        },
      });
      expect(storage.snapshot().settings).toEqual({
        threshold: 2,
        dwellMs: 1000,
        visibleFloor: 4,
        hideDurationMs: HOUR_MS,
        enabled: false,
        shieldEnabled: false,
      });
    },
  );

  it('rejects stale tabs, both UIs and duplicate deletion queued behind one atomic wipe', async () => {
    const { writer, storage, clock } = lifecycle({
      [keyA]: record,
      [keyB]: record,
      exemptIndex: { [VID_B]: 'c' },
      hiddenIndex: { [VID_A]: start },
    });
    await beginLoad(writer, 'late');
    const set = vi.spyOn(storage, 'set');
    const base = { v: 1, loadId: 'late', epoch: 1 } as const;
    const replies = await Promise.all([
      writer.dispatch({ ...edit, patch: { threshold: 5 } }),
      writer.dispatch(deletion),
      writer.dispatch({ ...base, type: 'served', seq: 0, videoIds: [VID_A] }),
      impress(writer, 'late'),
      suppress(writer, 'late'),
      writer.dispatch({
        ...base,
        type: 'exempt',
        seq: 1,
        videoId: VID_A,
        reason: 'click',
        ch: null,
        chn: null,
      }),
      writer.dispatch({ ...edit, patch: { enabled: false } }),
      writer.dispatch({ ...edit, patch: { hideDurationMs: HOUR_MS } }),
      writer.dispatch({ ...deletion, type: 'resetHidden' }),
      writer.dispatch(deletion),
    ]);
    expect(replies[1]).toEqual({ ok: true, type: 'deleteAll', epoch: 2 });
    for (const result of replies.slice(2))
      expect(result).toEqual({ ok: false, staleEpoch: true, currentEpoch: 2 });
    expect(set).toHaveBeenCalledTimes(2);
    expect(set.mock.calls[1]?.[0]).toMatchObject({
      [keyA]: null,
      [keyB]: null,
      meta: { epoch: 2, storageFull: false },
      receipts: {},
      exemptIndex: {},
      hiddenIndex: {},
      'stats:days': {},
      'stats:lastLoad': { served: 0, fresh: 0 },
    });
    const after = storage.snapshot();
    expect(after.settings).toMatchObject({ threshold: 5, enabled: true });
    expect(after).not.toHaveProperty(keyA);
    expect(after).not.toHaveProperty(keyB);
    const restarted = createStorageWriter({ storage, clock });
    expect(await impress(restarted, 'late')).toMatchObject({ staleEpoch: true });
    expect(await restarted.dispatch({ ...edit, patch: { threshold: 3 } })).toMatchObject({
      staleEpoch: true,
    });
    expect(storage.snapshot()).toEqual(after);
    await beginLoad(restarted, 'new', [VID_A], 2);
  });
  it.each(['before', 'lost reply', 'remove', 'restart'])(
    'recovers from deletion failure at %s',
    async (stage) => {
      const { writer, storage, clock } = lifecycle({ [keyA]: record });
      await beginLoad(writer, 'prior');
      const before = storage.snapshot();
      const error = new Error('interrupted');
      const commit = storage.set.bind(storage);
      if (stage === 'before') vi.spyOn(storage, 'set').mockRejectedValueOnce(error);
      else if (stage === 'lost reply')
        vi.spyOn(storage, 'set').mockImplementationOnce(async (values) => {
          await commit(values);
          throw error;
        });
      else vi.spyOn(storage, 'remove').mockRejectedValueOnce(error);
      await expect(writer.dispatch(deletion)).rejects.toThrow('interrupted');
      if (stage === 'before') {
        expect(storage.snapshot()).toEqual(before);
        expect(await writer.dispatch(read)).toMatchObject({ epoch: 1 });
        return;
      }
      expect(storage.snapshot()).toMatchObject({ [keyA]: null, meta: { epoch: 2 }, receipts: {} });
      const next = stage === 'restart' ? createStorageWriter({ storage, clock }) : writer;
      expect(await next.dispatch(deletion)).toMatchObject({ staleEpoch: true, currentEpoch: 2 });
      expect(storage.snapshot()[keyA]).toBeUndefined();
      expect(await next.dispatch(read)).toMatchObject({ epoch: 2 });
    },
  );
});

describe('quota pressure in the FIFO', () => {
  const now = 1800000000000;
  const clock = createFakeClock(now);
  const quota = new Error('Resource::kQuotaBytes quota exceeded (QUOTA_BYTES)');
  const read = { v: 1, type: 'getSettings' } as const;
  const reset = { v: 1, type: 'resetHidden', epoch: 1 } as const;
  const edit = { v: 1, type: 'updateSettings', epoch: 1, patch: { threshold: 4 } } as const;
  const rec = { c: 2, n: 7, f: now - 100, l: now, ch: null, chn: null, hc: now };
  const initial = {
    hiddenIndex: { [VID_A]: now },
    exemptIndex: { [VID_B]: 'u' },
    ['v:' + VID_A]: rec,
    'v:ddddddddddd': rec,
    'v:ccccccccccc': rec,
  };
  it('retries only the atomic write, protects pending and active cycles and dedupes replay', async () => {
    const storage = createMemoryStorageBackend({ initial });
    const writer = createStorageWriter({ storage, clock });
    await beginLoad(writer, 'current', ['ccccccccccc']);
    const set = vi.spyOn(storage, 'set').mockRejectedValueOnce(quota);
    const remove = vi.spyOn(storage, 'remove');
    const msg = { v: 1, type: 'impressions', epoch: 1, loadId: 'current', seq: 1 } as const;
    const run = (w: StorageWriter) =>
      w.dispatch({ ...msg, items: [{ videoId: 'ccccccccccc', ch: null, chn: null }] });
    expect(await run(writer)).toMatchObject({ ok: true, applied: 1 });
    expect(set).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledExactlyOnceWith(['v:ddddddddddd']);
    expect(storage.snapshot()).toMatchObject({
      hiddenIndex: { [VID_A]: now, ccccccccccc: now },
      exemptIndex: initial.exemptIndex,
      ['v:' + VID_A]: rec,
      'v:ccccccccccc': { n: 8 },
    });
    expect(await run(createStorageWriter({ storage, clock }))).toMatchObject({ deduped: true });
    expect(set).toHaveBeenCalledTimes(2);
  });
  it('survives a lost reply after quota retry without reapplying the reduction', async () => {
    const storage = createMemoryStorageBackend({ initial });
    const writer = createStorageWriter({ storage, clock });
    await beginLoad(writer, 'prior');
    const original = storage.set.bind(storage);
    const set = vi
      .spyOn(storage, 'set')
      .mockRejectedValueOnce(new Error('QUOTA_BYTES quota exceeded'))
      .mockImplementationOnce(async (delta) => {
        await original(delta);
        throw new Error('lost reply after retry');
      });
    const batch = {
      v: 1,
      type: 'exempt',
      loadId: 'prior',
      epoch: 1,
      seq: 1,
      videoId: VID_A,
      reason: 'click',
      ch: null,
      chn: null,
    } as const;
    await expect(writer.dispatch(batch)).rejects.toThrow('lost reply after retry');
    const committed = storage.snapshot();
    expect(committed).toMatchObject({
      hiddenIndex: {},
      exemptIndex: { [VID_A]: 'c', [VID_B]: 'u' },
      receipts: { prior: { lastSeq: 1 } },
    });
    expect(await createStorageWriter({ storage, clock }).dispatch(batch)).toMatchObject({
      ok: true,
      deduped: true,
    });
    expect(storage.snapshot()).toEqual(committed);
    expect(set).toHaveBeenCalledTimes(2);
  });
  it('keeps UI reads available after failed bootstrap and recovers on confirmed deletion', async () => {
    const storage = createMemoryStorageBackend();
    const set = vi.spyOn(storage, 'set').mockRejectedValue(quota);
    const onStorageFull = vi.fn();
    const writer = createStorageWriter({ storage, clock, onStorageFull });
    expect(await writer.dispatch(read)).toMatchObject({ ok: true, storageFull: true, epoch: 1 });
    expect(await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'stop' })).toMatchObject({
      storageFull: true,
    });
    expect(set).toHaveBeenCalledTimes(3);
    expect(onStorageFull).toHaveBeenCalledTimes(1);
    set.mockRestore();
    expect(await writer.dispatch({ v: 1, type: 'deleteAll', epoch: 1 })).toMatchObject({
      ok: true,
      epoch: 2,
    });
    expect(await writer.dispatch(read)).toMatchObject({ storageFull: false, epoch: 2 });
  });
  it('bounds failed retries and latches even if the flag cannot persist', async () => {
    const storage = createMemoryStorageBackend();
    const writer = createStorageWriter({ storage, clock });
    await writer.dispatch(read);
    const set = vi.spyOn(storage, 'set').mockRejectedValue(quota);
    expect(await writer.dispatch(edit)).toMatchObject({
      ok: false,
      code: 'storage_full',
      storageFull: true,
    });
    expect(set).toHaveBeenCalledTimes(3);
    expect(await writer.dispatch(read)).toMatchObject({
      storageFull: true,
      settings: { threshold: 3 },
    });
    set.mockRestore();
    expect(await writer.dispatch(reset)).toMatchObject({ ok: true });
    expect(await writer.dispatch(read)).toMatchObject({ storageFull: false });
  });
  it('recovers a quota failure at bootstrap and never retries unrelated errors', async () => {
    const storage = createMemoryStorageBackend();
    const writer = createStorageWriter({ storage, clock });
    const set = vi.spyOn(storage, 'set').mockRejectedValueOnce(quota);
    expect(await writer.dispatch(read)).toMatchObject({ ok: true, epoch: 1 });
    expect(set).toHaveBeenCalledTimes(2);
    set.mockRejectedValueOnce(new Error('unrelated quota policy'));
    await expect(writer.dispatch(edit)).rejects.toThrow('unrelated quota policy');
    expect(set).toHaveBeenCalledTimes(3);
    expect(await writer.dispatch(read)).toMatchObject({ storageFull: false });
  });
  it('keeps protections across remove failure, restart, and reset with insufficient space', async () => {
    const storage = createMemoryStorageBackend({ initial });
    const writer = createStorageWriter({ storage, clock });
    await writer.dispatch(read);
    const set = vi.spyOn(storage, 'set').mockRejectedValueOnce(quota);
    vi.spyOn(storage, 'remove').mockRejectedValueOnce(new Error('delete failed'));
    expect(await writer.dispatch(edit)).toMatchObject({ code: 'storage_full' });
    expect(set).toHaveBeenCalledTimes(2);
    expect(storage.snapshot()).toMatchObject({ ...initial, meta: { storageFull: true } });
    const next = createStorageWriter({ storage, clock, softCapBytes: 10 });
    expect(await next.dispatch(reset)).toMatchObject({ ok: true, storageFull: true });
    expect(storage.snapshot()).toMatchObject({
      hiddenIndex: {},
      exemptIndex: initial.exemptIndex,
      meta: { storageFull: true },
    });
    const recovered = createStorageWriter({ storage, clock });
    await recovered.dispatch(reset);
    expect(storage.snapshot()).toMatchObject({
      meta: { storageFull: false },
      exemptIndex: initial.exemptIndex,
    });
  });
});

it('rehydrates tabHealth from live status after worker loss without sharing it across tabs', async () => {
  const { storage, clock } = lifecycle();
  const read = { v: 1, type: 'getStats' } as const;
  const fresh = createStorageWriter({ storage, clock });
  const paused = { loadId: 'home', status: 'paused', reason: 'missing-boundary' } as const;
  expect(await fresh.dispatch(read, 4, paused)).toMatchObject({ tabHealth: paused });
  expect(await fresh.dispatch(read, 4, 'home')).toMatchObject({ tabHealth: paused });
  expect(await fresh.dispatch(read, 5, 'home')).toMatchObject({ tabHealth: null });
});

describe('runtime storage boundary validation', () => {
  it('sanitizes malformed chrome.storage.local records instead of leaking corrupt types or NaN', async () => {
    const storage = createMemoryStorageBackend({
      initial: {
        hiddenIndex: {
          [VID_A]: start,
          'bad-id': start,
          [VID_B]: 'not-a-timestamp',
          ccccccccccc: NaN,
        },
        exemptIndex: {
          ddddddddddd: 'w',
          [VID_A]: 'invalid-reason',
          'bad-id': 'c',
        },
        [keyA]: { c: 3, n: 3, f: start, l: start, ch: '@ok', chn: 'Ok', hc: null, title: 'Valid' },
        [keyB]: { c: 'corrupt', n: NaN, f: null, l: 'nope' },
        'v:ccccccccccc': ['not-an-object'],
        'stats:lastLoad': { at: 'bad', served: -5, fresh: NaN },
        'stats:days': {
          '2026-12-27': { imp: 'corrupt', hides: 2, clicks: 0, served: 4, fresh: 2, ch: 'bad' },
          'not-a-date': { imp: 9, hides: 9, clicks: 0, served: 9, fresh: 9, ch: {} },
        },
        receipts: {
          badReceipt: { epoch: 'wrong', lastSeq: 'bad', servedDone: 'yes', seen: 'nope' },
        },
      },
    });
    const writer = createStorageWriter({ storage, clock: createFakeClock(start) });

    const statsReply = await writer.dispatch({ v: 1, type: 'getStats' });
    expect(statsReply).toMatchObject({
      ok: true,
      type: 'getStats',
      removedCount: 1,
      stats: {
        hidden7d: 0,
        freshLatest: null,
        fresh7d: null,
        pushy: [],
      },
    });

    const removedReply = await writer.dispatch({ v: 1, type: 'getRemoved', offset: 0 });
    expect(removedReply).toMatchObject({
      ok: true,
      type: 'getRemoved',
      total: 1,
      rows: [{ videoId: VID_A, hiddenAt: start, title: 'Valid', channel: 'Ok' }],
    });

    const snapReply = await writer.dispatch({ v: 1, type: 'getLoadSnapshot', loadId: 'clean-1' });
    expect(snapReply).toMatchObject({
      ok: true,
      type: 'getLoadSnapshot',
      hiddenIds: [VID_A],
    });
  });
});
