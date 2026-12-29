import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HIDE_DURATION_MS,
  DEFAULT_SETTINGS,
  DEFAULT_THRESHOLD,
  MAX_HIDE_DURATION_MS,
  MAX_THRESHOLD,
  MIN_HIDE_DURATION_MS,
  MIN_THRESHOLD,
  clampSettings,
  mergeSettings,
  isSettingsPatch,
} from '../../src/core/settings';

describe('settings defaults & clamping', () => {
  it('exposes expected defaults (threshold=3, hideDurationMs=48h)', () => {
    expect(DEFAULT_THRESHOLD).toBe(3);
    expect(DEFAULT_HIDE_DURATION_MS).toBe(48 * 60 * 60 * 1000);
    expect(DEFAULT_SETTINGS).toEqual({
      enabled: true,
      shieldEnabled: true,
      threshold: 3,
      dwellMs: 2000,
      visibleFloor: 8,
      hideDurationMs: 48 * 60 * 60 * 1000,
    });
  });

  it('clamps out-of-range threshold and hideDurationMs values', () => {
    expect(clampSettings({ threshold: 1, hideDurationMs: 1 })).toEqual({
      enabled: true,
      shieldEnabled: true,
      threshold: MIN_THRESHOLD,
      dwellMs: 2000,
      visibleFloor: 8,
      hideDurationMs: MIN_HIDE_DURATION_MS,
    });

    expect(
      clampSettings({
        threshold: 99,
        hideDurationMs: 365 * 24 * 60 * 60 * 1000,
        enabled: false,
        shieldEnabled: false,
      }),
    ).toEqual({
      enabled: false,
      shieldEnabled: false,
      threshold: MAX_THRESHOLD,
      dwellMs: 2000,
      visibleFloor: 8,
      hideDurationMs: MAX_HIDE_DURATION_MS,
    });
  });

  it('falls back to defaults on null, NaN, Infinity, or wrong types', () => {
    expect(clampSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(
      clampSettings({
        enabled: 'yes',
        shieldEnabled: 1,
        threshold: Number.NaN,
        hideDurationMs: Number.POSITIVE_INFINITY,
      }),
    ).toEqual(DEFAULT_SETTINGS);
  });

  it('repairs invalid stored timing and floor without relaxing patch validation', () => {
    for (const [dwellMs, visibleFloor, dwell, floor] of [
      [999, 3, 1000, 4],
      [2001, 9, 2000, 8],
      [1400.6, 5.2, 1401, 5],
      [NaN, Infinity, 2000, 8],
    ] as const) {
      expect(clampSettings({ dwellMs, visibleFloor })).toEqual({
        ...DEFAULT_SETTINGS,
        dwellMs: dwell,
        visibleFloor: floor,
      });
      expect(isSettingsPatch({ dwellMs, visibleFloor })).toBe(false);
    }
  });

  it('merges partial patches without clobbering unrelated fields', () => {
    const step1 = mergeSettings({ ...DEFAULT_SETTINGS }, { threshold: 5 });
    expect(step1).toEqual({ ...DEFAULT_SETTINGS, threshold: 5 });

    const step2 = mergeSettings(step1, { shieldEnabled: false });
    expect(step2).toEqual({ ...DEFAULT_SETTINGS, threshold: 5, shieldEnabled: false });
  });
});

it('accepts only nonempty, strictly typed edits within inclusive bounds', () => {
  for (const threshold of [1, 2, 3, 4, 5])
    for (const hideDurationMs of [
      MIN_HIDE_DURATION_MS,
      MIN_HIDE_DURATION_MS + 1,
      MAX_HIDE_DURATION_MS,
    ]) {
      expect(isSettingsPatch({ threshold, hideDurationMs })).toBe(true);
    }
  for (const raw of [
    null,
    [],
    {},
    '3',
    { enabled: 0 },
    { threshold: 3, other: true },
    { shieldEnabled: undefined },
  ]) {
    expect(isSettingsPatch(raw)).toBe(false);
  }
  for (const value of [NaN, Infinity, -Infinity, undefined, null, '3', 1.1]) {
    expect(isSettingsPatch({ threshold: value })).toBe(false);
    expect(isSettingsPatch({ hideDurationMs: value })).toBe(false);
  }
});
