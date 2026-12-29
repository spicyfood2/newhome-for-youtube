import { describe, it, expect } from 'vitest';
import { createEmptyDayStats, createDefaultLastLoad, type StatsDays } from '../../src/core/model';
import { projectStats } from '../../src/core/stats';

const midnight = new Date(2027, 0, 1).getTime();
const empty = createDefaultLastLoad();
const day = createEmptyDayStats;
const row = (imp: number, lastImp: number, clk = 0, n = 'Same name') => ({ imp, lastImp, clk, n });

describe('fixed local feed traces', () => {
  it('returns finite empty defaults without inventing a zero percent', () => {
    expect(projectStats({}, empty, midnight)).toEqual({
      hidden7d: 0,
      pushy: [],
      freshLatest: null,
      fresh7d: null,
    });
    expect(projectStats({}, { at: midnight, served: 2, fresh: 0 }, midnight)).toMatchObject({
      freshLatest: 0,
      fresh7d: null,
    });
  });
  it('drops the oldest local date at midnight and ignores missing and future dates', () => {
    const days = {
      '2026-12-25': { ...day(), hides: 10, served: 2, fresh: 1, ch: { '@old': row(7, 1) } },
      '2026-12-26': { ...day(), hides: 2 },
      '2027-01-01': { ...day(), hides: 1, served: 3, fresh: 3 },
      '2027-01-02': { ...day(), hides: 90 },
    };
    expect(projectStats(days, empty, midnight - 1)).toMatchObject({
      hidden7d: 12,
      fresh7d: 0.5,
      pushy: [{ key: '@old' }],
    });
    expect(projectStats(days, empty, midnight)).toMatchObject({
      hidden7d: 3,
      fresh7d: 1,
      pushy: [],
    });
  });
  it.each([
    [2, 9, '2026-03-03', '2026-03-08', '2026-03-09'],
    [10, 2, '2026-10-27', '2026-11-01', '2026-11-02'],
  ] as const)(
    'counts each local date once across DST month index %i',
    (month, date, first, change, last) => {
      const days = {
        [first]: { ...day(), hides: 2 },
        [change]: { ...day(), hides: 4 },
        [last]: { ...day(), hides: 8 },
      };
      expect(projectStats(days, empty, new Date(2026, month, date, 0, 1).getTime()).hidden7d).toBe(
        14,
      );
    },
  );
  it('weights unequal loads by served IDs and treats a later empty load independently', () => {
    const days = {
      '2026-12-31': { ...day(), served: 1, fresh: 1 },
      '2027-01-01': { ...day(), served: 3, fresh: 1 },
    };
    expect(projectStats(days, { at: midnight, served: 3, fresh: 1 }, midnight)).toMatchObject({
      freshLatest: 1 / 3,
      fresh7d: 2 / 4,
    });
    expect(projectStats(days, { ...empty, at: midnight + 1 }, midnight + 1)).toMatchObject({
      freshLatest: null,
      fresh7d: 2 / 4,
    });
  });
  it('sums before sorting, using latest impression then stable key at the fifth-place tie', () => {
    const days: StatsDays = {
      '2027-01-01': {
        ...day(),
        ch: {
          '@z': row(2, 9),
          '@y': row(2, 9),
          '@x': row(2, 10),
          '@a': row(2, 8),
          '@b': row(3, 4),
          '@c': row(1, 5, 0, 'New name'),
          UC1234567890123456789012: row(3, 6),
          unknown: row(100, 7),
        },
      },
      '2026-12-31': { ...day(), ch: { '@c': row(3, 1, 0, 'Old name') } },
    };
    const copy = structuredClone(days);
    const actual = projectStats(days, empty, midnight + 11);
    expect(actual.pushy.map((c) => [c.key, c.impressions])).toEqual([
      ['@c', 4],
      ['UC1234567890123456789012', 3],
      ['@b', 3],
      ['@x', 2],
      ['@y', 2],
    ]);
    expect(actual.pushy[0]?.name).toBe('New name');
    expect(days).toEqual(copy);
    expect(projectStats(days, empty, midnight + 11)).toEqual(actual);
  });
  it('keeps click-before-dwell exclusions even when the click-only day has no impressions', () => {
    const days = {
      '2026-12-31': { ...day(), ch: { '@first': row(0, 0, 1), '@late': row(8, 3) } },
      '2027-01-01': {
        ...day(),
        ch: { '@first': row(2, 4), '@late': row(0, 0, 1), '@empty': row(0, 0) },
      },
    };
    expect(projectStats(days, empty, midnight + 5).pushy).toEqual([]);
  });
});
