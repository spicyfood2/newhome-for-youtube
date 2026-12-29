import { describe, expect, it } from 'vitest';
import { createFakeClock, toLocalDateKey } from '../../src/core/clock';
import { UnsupportedSchemaVersionError, planMigration } from '../../src/core/migrations';
import { STORAGE_KEYS, VIDEO_KEY_PREFIX } from '../../src/core/model';
import { DEFAULT_SETTINGS, SCHEMA_VERSION } from '../../src/core/settings';

describe('schema migrations & injected clock', () => {
  it('opens an existing pre-release profile without rewriting settings or history', () => {
    const settings = { ...DEFAULT_SETTINGS, threshold: 4, dwellMs: 1250, visibleFloor: 6 };
    const profile = {
      meta: { schemaVersion: 1, installedAt: 10, epoch: 3, storageFull: false },
      settings,
      hiddenIndex: { vid00000001: 100 },
      exemptIndex: { vid00000002: 'u' },
      'v:vid00000001': { c: 4, n: 7, f: 20, l: 100, ch: null, chn: null, hc: 100 },
      'stats:days': {},
      'stats:lastLoad': { at: 100, served: 10, fresh: 6 },
      receipts: {},
    };
    expect(VIDEO_KEY_PREFIX).toBe('v:');
    expect(planMigration(profile, createFakeClock(200))).toEqual({
      migrated: false,
      updates: {},
      settings,
      meta: profile.meta,
    });
  });

  it('bootstraps empty storage deterministically using the injected clock', () => {
    const fixedNow = Date.UTC(2026, 11, 27, 12, 0, 0);
    const clock = createFakeClock(fixedNow);

    const res = planMigration({}, clock);
    expect(res.migrated).toBe(true);
    expect(res.meta).toEqual({
      schemaVersion: SCHEMA_VERSION,
      installedAt: fixedNow,
      epoch: 1,
      storageFull: false,
    });
    expect(res.settings).toEqual(DEFAULT_SETTINGS);
    expect(res.updates[STORAGE_KEYS.exemptIndex]).toEqual({});
    expect(res.updates[STORAGE_KEYS.hiddenIndex]).toEqual({});
    expect(res.updates[STORAGE_KEYS.statsDays]).toEqual({});
    expect(res.updates[STORAGE_KEYS.receipts]).toEqual({});
  });

  it('is idempotent when re-run against an already valid v1 store', () => {
    const clock = createFakeClock(1_700_000_000_000);
    const first = planMigration({}, clock);
    clock.advance(60_000);

    const second = planMigration(first.updates, clock);
    expect(second.migrated).toBe(false);
    expect(second.updates).toEqual({});
    expect(second.meta.installedAt).toBe(1_700_000_000_000);
  });

  it('backfills only missing preferences once without changing epoch or legacy choices', () => {
    const clock = createFakeClock(100);
    const legacy = { enabled: false, shieldEnabled: false, threshold: 5, hideDurationMs: 3600000 };
    const store = { ...planMigration({}, clock).updates, settings: legacy };
    const next = planMigration(store, clock);
    expect(next.updates).toEqual({ settings: { ...legacy, dwellMs: 2000, visibleFloor: 8 } });
    expect(planMigration({ ...store, ...next.updates }, clock).updates).toEqual({});
  });

  it('clamps out-of-range settings during migration without resetting meta.epoch', () => {
    const clock = createFakeClock(1_700_000_000_000);
    const existing = {
      [STORAGE_KEYS.meta]: {
        schemaVersion: 1,
        installedAt: 1_600_000_000_000,
        epoch: 4,
        storageFull: false,
      },
      [STORAGE_KEYS.settings]: {
        enabled: true,
        shieldEnabled: true,
        threshold: 99,
        hideDurationMs: 10,
      },
      [STORAGE_KEYS.exemptIndex]: {},
      [STORAGE_KEYS.hiddenIndex]: {},
      [STORAGE_KEYS.statsDays]: {},
      [STORAGE_KEYS.statsLastLoad]: { at: 0, served: 0, fresh: 0 },
      [STORAGE_KEYS.receipts]: {},
    };

    const res = planMigration(existing, clock);
    expect(res.migrated).toBe(true);
    expect(res.meta.epoch).toBe(4);
    expect(res.settings.threshold).toBe(5);
    expect(res.settings.hideDurationMs).toBe(60 * 60 * 1000);
    expect(res.updates[STORAGE_KEYS.meta]).toBeUndefined();
    expect(res.updates[STORAGE_KEYS.settings]).toEqual(res.settings);
  });

  it('throws UnsupportedSchemaVersionError for future schema versions', () => {
    const clock = createFakeClock(1_700_000_000_000);
    expect(() =>
      planMigration(
        { [STORAGE_KEYS.meta]: { schemaVersion: 99, installedAt: 1, epoch: 1 } },
        clock,
      ),
    ).toThrow(UnsupportedSchemaVersionError);
  });

  it('formats local date keys consistently via fake clock', () => {
    const localNoon = new Date(2026, 11, 27, 12, 0, 0).getTime();
    const clock = createFakeClock(localNoon);
    expect(toLocalDateKey(clock.now())).toBe('2026-12-27');
    clock.advance(24 * 60 * 60 * 1000);
    expect(toLocalDateKey(clock.now())).toBe('2026-12-28');
  });
});
