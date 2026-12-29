import { describe, expect, it } from 'vitest';
import {
  MAX_IMPRESSION_BATCH_ITEMS,
  MAX_SERVED_BATCH_IDS,
  MAX_SUPPRESSED_BATCH_IDS,
} from '../../src/core/settings';
import {
  MESSAGE_VERSION,
  buildShieldWatchUrl,
  validateMessage,
  isHomeProbe,
  isHomeHealth,
  isRowProbe,
  isStorageFullNotice,
  HOME_PROBE,
  isStatsReply,
  isSettingsReply,
  isSettingsRead,
  isActionReply,
} from '../../src/platform/messages';

const VALID_ID = 'dQw4w9WgXcQ';
it('rejects unbounded removed pages, arbitrary URLs and incomplete hide cycles', () => {
  for (const offset of [-1, 2, 5000, 0.5, null])
    expect(validateMessage({ v: 1, type: 'getRemoved', offset }).ok).toBe(false);
  const valid = { v: 1, type: 'unhide', videoId: VALID_ID, epoch: 2, hiddenAt: 123 };
  expect(validateMessage(valid)).toEqual({ ok: true, message: valid });
  for (const patch of [
    { videoId: 'https://evil.test' },
    { videoId: VALID_ID + '?' },
    { hiddenAt: 0 },
    { epoch: 1.1 },
  ])
    expect(validateMessage({ ...valid, ...patch }).ok).toBe(false);
});

describe('message payload validation & bounds', () => {
  it('accepts valid messages and normalizes channel fields', () => {
    const res = validateMessage({
      v: MESSAGE_VERSION,
      type: 'impressions',
      loadId: 'load-1',
      epoch: 1,
      seq: 1,
      items: [{ videoId: VALID_ID, ch: ' @channel ', chn: 'Channel Name' }],
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.message.type === 'impressions') {
      expect(res.message.items[0]?.ch).toBe('@channel');
    }
  });

  it('accepts only bounded suppression labels aligned with video IDs', () => {
    const batch = {
      v: 1,
      type: 'suppressed',
      loadId: 'load',
      epoch: 1,
      seq: 1,
      videoIds: [VALID_ID],
    };
    expect(validateMessage(batch).ok).toBe(true);
    expect(validateMessage({ ...batch, titles: ['Ready'] })).toMatchObject({
      ok: true,
      message: { titles: ['Ready'] },
    });
    for (const titles of [[], [false], ['界'.repeat(40)], ['Extra', 'Other'], {}])
      expect(validateMessage({ ...batch, titles }).ok).toBe(false);
  });

  it('rejects oversized batches for served, impressions, and suppressed', () => {
    const tooManyServed = Array.from({ length: MAX_SERVED_BATCH_IDS + 1 }, () => VALID_ID);
    expect(
      validateMessage({
        v: 1,
        type: 'served',
        loadId: 'l1',
        epoch: 1,
        seq: 0,
        videoIds: tooManyServed,
      }).ok,
    ).toBe(false);

    const tooManyImp = Array.from({ length: MAX_IMPRESSION_BATCH_ITEMS + 1 }, () => ({
      videoId: VALID_ID,
      ch: null,
      chn: null,
    }));
    expect(
      validateMessage({
        v: 1,
        type: 'impressions',
        loadId: 'l1',
        epoch: 1,
        seq: 1,
        items: tooManyImp,
      }).ok,
    ).toBe(false);

    const tooManySup = Array.from({ length: MAX_SUPPRESSED_BATCH_IDS + 1 }, () => VALID_ID);
    expect(
      validateMessage({
        v: 1,
        type: 'suppressed',
        loadId: 'l1',
        epoch: 1,
        seq: 1,
        videoIds: tooManySup,
      }).ok,
    ).toBe(false);
  });

  it('rejects malformed videoIds, wrong seq ordering, unknown types, and unknown settings keys', () => {
    expect(validateMessage({ v: 1, type: 'openShield', videoId: 'bad-id' }).ok).toBe(false);
    expect(
      validateMessage({
        v: 1,
        type: 'served',
        loadId: 'l1',
        epoch: 1,
        seq: 1,
        videoIds: [VALID_ID],
      }).ok,
    ).toBe(false);
    expect(
      validateMessage({
        v: 1,
        type: 'impressions',
        loadId: 'l1',
        epoch: 1,
        seq: 0,
        items: [{ videoId: VALID_ID }],
      }).ok,
    ).toBe(false);
    expect(validateMessage({ v: 1, type: 'unknownOp' }).ok).toBe(false);
    expect(validateMessage({ v: 2, type: 'getStats' }).ok).toBe(false);
    expect(
      validateMessage({ v: 1, type: 'updateSettings', epoch: 1, patch: { evilFlag: true } }).ok,
    ).toBe(false);
  });

  it('builds fixed watch URLs only for valid 11-char videoIds', () => {
    expect(buildShieldWatchUrl(VALID_ID)).toBe(`https://www.youtube.com/watch?v=${VALID_ID}`);
    expect(() => buildShieldWatchUrl('https://evil.test')).toThrow();
  });
});

it('accepts only the Shield ID, strips caller URLs and rejects malformed IDs', () => {
  const input = { v: 1, type: 'openShield', videoId: 'A-12345678_' };
  expect(validateMessage({ ...input, url: 'https://evil.test/', incognito: false })).toEqual({
    ok: true,
    message: input,
  });
  for (const videoId of [
    null,
    {},
    12345678901,
    '1234567890',
    '123456789012',
    '1234567890&',
    VALID_ID + '\n',
    VALID_ID + '&list=RD',
  ]) {
    expect(validateMessage({ ...input, videoId }).ok).toBe(false);
  }
});
it('keeps home probes out of writer commands and drops forged tab selectors', () => {
  expect(isHomeProbe(HOME_PROBE)).toBe(true);
  expect(isHomeProbe({ v: 0, type: 'getHomeLoad' })).toBe(false);
  expect(validateMessage(HOME_PROBE).ok).toBe(false);
  const read = { v: 1, type: 'getStats' };
  expect(validateMessage({ ...read, tabId: 77, loadId: 'spoof' })).toEqual({
    ok: true,
    message: read,
  });
  expect(
    validateMessage({ v: 1, type: 'updateSettings', epoch: 1, patch: { enabled: 'yes' } }).ok,
  ).toBe(false);
});

it('rejects malformed popup acknowledgements and unsafe projections', () => {
  const settings = {
    dwellMs: 2000,
    visibleFloor: 8,
    enabled: true,
    shieldEnabled: true,
    threshold: 3,
    hideDurationMs: 3600000,
  };
  const stats = { hidden7d: 0, pushy: [], freshLatest: 0, fresh7d: null };
  const result = {
    ok: true,
    type: 'getStats',
    removedCount: 0,
    epoch: 1,
    settings,
    stats,
    tabId: 2,
    tabHealth: null,
    storageFull: false,
  };
  expect(isStatsReply(result)).toBe(true);
  expect(isSettingsReply(result)).toBe(false);
  expect(
    isSettingsReply({ ...result, type: 'updateSettings', epoch: 1, settings: { enabled: true } }),
  ).toBe(false);
  expect(isStatsReply({ ...result, tabHealth: { 1: { status: 'ok' } } })).toBe(false);
  for (const patch of [
    { fresh7d: Infinity },
    { freshLatest: NaN },
    { freshLatest: -1 },
    { hidden7d: -1 },
    { pushy: [null] },
  ]) {
    expect(isStatsReply({ ...result, stats: { ...stats, ...patch } })).toBe(false);
  }
});

it('requires a safe epoch on mutations and typed acknowledgements', () => {
  const settings = {
    dwellMs: 2000,
    visibleFloor: 8,
    enabled: true,
    shieldEnabled: false,
    threshold: 2,
    hideDurationMs: 3600000,
  };
  for (const epoch of [
    undefined,
    null,
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    '3',
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    for (const type of ['resetHidden', 'deleteAll', 'updateSettings']) {
      expect(validateMessage({ v: 1, type, patch: settings, epoch }).ok).toBe(false);
    }
    expect(isSettingsRead({ type: 'getSettings', ok: true, settings, epoch })).toBe(false);
  }
  for (const type of ['deleteAll', 'resetHidden', 'getSettings', 'updateSettings']) {
    expect(validateMessage({ v: 1, type, epoch: 2, patch: settings }).ok).toBe(true);
  }
  expect(isActionReply({ ok: true, type: 'deleteAll', epoch: 2 }, 'deleteAll', 2)).toBe(false);
  expect(isActionReply({ ok: true, type: 'resetHidden', epoch: 2 }, 'resetHidden', 2)).toBe(true);
  expect(
    isSettingsRead({ type: 'getSettings', ok: true, epoch: 2, settings, storageFull: true }),
  ).toBe(true);
  expect(
    isSettingsRead({ type: 'getSettings', ok: true, epoch: 2, settings, storageFull: 'false' }),
  ).toBe(false);
  expect(
    isActionReply({ ok: true, type: 'resetHidden', epoch: 2, storageFull: 1 }, 'resetHidden', 2),
  ).toBe(false);
  expect(validateMessage({ v: 1, type: 'getLoadSnapshot', loadId: 'a', retry: 'true' }).ok).toBe(
    false,
  );
});
it('rejects malformed and mixed valid/invalid patches without silently dropping fields', () => {
  const edit = { v: 1, type: 'updateSettings', epoch: 1 };
  for (const patch of [
    {},
    null,
    [],
    { enabled: true, extra: 1 },
    { enabled: 1 },
    { shieldEnabled: 'yes' },
  ]) {
    expect(validateMessage({ ...edit, patch }).ok).toBe(false);
  }
  for (const [key, lo, hi] of [
    ['threshold', 1, 5],
    ['dwellMs', 1000, 2000],
    ['visibleFloor', 4, 8],
    ['hideDurationMs', 3600000, 7776000000],
  ] as const) {
    for (const value of [lo, hi])
      expect(validateMessage({ ...edit, patch: { [key]: value } }).ok).toBe(true);
    for (const value of [lo - 1, hi + 1, lo + 0.5, NaN, Infinity, -Infinity, String(lo), null]) {
      const patch = { enabled: false, [key]: value };
      expect(validateMessage({ ...edit, patch }).ok).toBe(false);
      expect(
        isSettingsReply({
          ...edit,
          ok: true,
          settings: {
            enabled: true,
            shieldEnabled: true,
            threshold: 3,
            dwellMs: 2000,
            visibleFloor: 8,
            hideDurationMs: 3600000,
            [key]: value,
          },
        }),
      ).toBe(false);
    }
  }
});

it('accepts only a versioned current-load storage notice and never as a writer command', () => {
  const notice = { v: 1, type: 'storageFull', loadId: 'active' };
  expect(isStorageFullNotice(notice, 'active')).toBe(true);
  expect(isStorageFullNotice(notice, 'stale')).toBe(false);
  expect(isStorageFullNotice({ ...notice, v: 2 }, 'active')).toBe(false);
  expect(validateMessage(notice).ok).toBe(false);
});

it('bounds the live health and per-page Home row protocols', () => {
  const loadId = 'live';
  for (const status of ['ok', 'pending', 'degraded', 'paused'])
    expect(isHomeHealth({ loadId, status })).toBe(true);
  for (const invalid of [
    loadId,
    { loadId, status: 'unknown' },
    { loadId, status: 'paused', reason: 'personal text' },
  ])
    expect(isHomeHealth(invalid)).toBe(false);
  const rows = { v: 1, type: 'getHomeRows', loadId, epoch: 1, ids: Array(25).fill(VALID_ID) };
  expect(isRowProbe(rows)).toBe(true);
  expect(isRowProbe({ ...rows, ids: [...rows.ids, VALID_ID] })).toBe(false);
  expect(isRowProbe({ ...rows, ids: ['bad'] })).toBe(false);
  expect(validateMessage(rows).ok).toBe(false);
});
