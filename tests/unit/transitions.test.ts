import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../../src/core/clock';
import { videoStorageKey, type VideoRecord } from '../../src/core/model';
import { estimateStorageBytes } from '../../src/core/prune';
import {
  HOUR_MS,
  DEFAULT_HIDE_DURATION_MS,
  MAX_HIDE_DURATION_MS,
  STORAGE_SOFT_CAP_BYTES,
} from '../../src/core/settings';
import {
  admitHides,
  applyImpressions,
  clearCycles,
  expireHides,
  recordSuppressions,
  snapshotCycles,
} from '../../src/core/transitions';

const a = 'aaaaaaaaaaa';
const b = 'bbbbbbbbbbb';
const item = (videoId: string) => ({ videoId, ch: null, chn: null });
const video: VideoRecord = Object.freeze({
  c: 2,
  n: 7,
  f: 0,
  l: 10,
  ch: '@kept',
  chn: 'Name',
  hc: null,
});
const space = { bytesInUse: 500, softCapBytes: STORAGE_SOFT_CAP_BYTES, storageFull: false };

describe('pure hiding transitions', () => {
  it.each([1, 2, 3, 4, 5])(
    'requires %i distinct loads and preserves lifetime metadata',
    (threshold) => {
      const clock = createFakeClock(0);
      let records: Record<string, VideoRecord> = {};
      for (let count = 1; count <= threshold; count++) {
        const result = applyImpressions(
          records,
          {},
          {},
          [],
          [item(a), item(a)],
          threshold,
          clock.now(),
        );
        expect(result.inserted).toBe(count === 1);
        expect(result.candidates).toEqual(count === threshold ? [a] : []);
        expect(result.seen).toEqual([a]);
        expect(result.changed[a]).toMatchObject({
          c: count,
          n: count,
          f: 0,
          l: clock.now(),
          hc: null,
        });
        records = result.changed;
        clock.advance(1);
      }
      expect(admitHides({}, [a], clock.now(), space).hiddenIndex).toEqual({ [a]: clock.now() });
    },
  );

  it('rejects seen, active and exempt IDs and never mutates previous records', () => {
    const records = Object.freeze({ [a]: video });
    const result = applyImpressions(
      records,
      { [b]: 0 },
      { watched: 'w' },
      ['seen'],
      [a, b, 'seen', 'watched'].map(item),
      3,
      50,
    );
    expect(result.changed).toEqual({ [a]: { ...video, c: 3, n: 8, l: 50 } });
    expect(result.seen).toEqual(['seen', a]);
    expect(result.candidates).toEqual([a]);
    expect(records[a]).toBe(video);
  });

  it('only removes cycles from the accepted snapshot, even when an ID is hidden again', () => {
    const active = { [a]: 0, [b]: 10 };
    const frozen = snapshotCycles(active, { [b]: 'u' });
    active[b] = 20;
    expect(snapshotCycles(active, {}, frozen)).toEqual({ [a]: 0 });
    expect(snapshotCycles(active, { [a]: 'w' }, frozen)).toEqual({});
    expect(snapshotCycles({ [a]: 100 }, {}, frozen)).toEqual({});
    expect(frozen).toEqual({ [a]: 0 });
  });

  it.each([HOUR_MS, DEFAULT_HIDE_DURATION_MS, MAX_HIDE_DURATION_MS])(
    'expires precisely at %i ms and clears before re-counting',
    (duration) => {
      const clock = createFakeClock(duration - 1);
      const index = Object.freeze({ [a]: 0 });
      const records = { [a]: { ...video, hc: 0 } };
      expect(expireHides(index, duration, clock.now()).hiddenIndex).toEqual(index);
      for (const delta of [0, 1]) {
        clock.set(duration + delta);
        const { hiddenIndex, expiredIds } = expireHides(index, duration, clock.now());
        expect(hiddenIndex).toEqual({});
        expect(expiredIds).toEqual([a]);
        const reset = clearCycles(records, expiredIds);
        expect(reset[a]).toEqual({ ...video, c: 0, hc: null });
        const next = applyImpressions(reset, hiddenIndex, {}, [], [item(a)], 2, clock.now());
        expect(next.changed[a]).toMatchObject({ c: 1, n: 8 });
        expect(next.candidates).toEqual([]);
      }
    },
  );

  it('expires by the earlier deadline on duration edits and preserves the original start', () => {
    const index = { [a]: 0, [b]: 1 };
    expect(expireHides(index, HOUR_MS, HOUR_MS, MAX_HIDE_DURATION_MS).hiddenIndex).toEqual({
      [b]: 1,
    });
    expect(expireHides(index, MAX_HIDE_DURATION_MS, HOUR_MS, HOUR_MS).hiddenIndex).toEqual({
      [b]: 1,
    });
  });

  it('charges each protected record and index entry before admitting the next candidate', () => {
    const disposable = { [a]: video, [b]: video };
    const cost =
      estimateStorageBytes({ [videoStorageKey(a)]: video, hiddenIndex: { [a]: 0 } }) -
      estimateStorageBytes({ hiddenIndex: {} });
    const budget = { ...space, disposable, bytesInUse: space.softCapBytes - cost };
    expect(admitHides({}, [a], 0, budget)).toEqual({
      hiddenIndex: {},
      storageFull: true,
      needsPruning: false,
    });
    expect(admitHides({}, [a], 0, { ...space, bytesInUse: STORAGE_SOFT_CAP_BYTES })).toMatchObject({
      needsPruning: true,
    });
    expect(admitHides({}, [a, b], 0, { ...budget, bytesInUse: budget.bytesInUse - 1 })).toEqual({
      hiddenIndex: { [a]: 0 },
      storageFull: true,
      needsPruning: false,
    });
    expect(admitHides({ [a]: 0 }, [b], 1, { ...space, storageFull: true })).toEqual({
      hiddenIndex: { [a]: 0 },
      storageFull: true,
      needsPruning: false,
    });
  });

  it('counts only distinct eligible cycles with metadata, including timestamp zero', () => {
    const records = { [a]: video, [b]: video };
    const result = recordSuppressions(records, { [a]: 0, missing: 1 }, [a, b, a, 'missing']);
    expect(result).toEqual({ changed: { [a]: { ...video, hc: 0 } }, hides: 1 });
    expect(recordSuppressions(result.changed, { [a]: 0 }, [a]).hides).toBe(0);
    expect(recordSuppressions(result.changed, { [a]: 1 }, [a]).hides).toBe(1);
    expect(clearCycles({ [a]: { ...video, c: 0 } }, [a, b])).toEqual({});
  });
});
