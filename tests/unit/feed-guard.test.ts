// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFeedGuard } from '../../src/content/feed-guard';

const marker = () => document.createElement('section');
function setup(floor = 8) {
  const fail = vi.fn();
  const guard = createFeedGuard(window, floor, fail);
  const grid = marker();
  const initial = marker();
  const cards = new Map([
    [marker(), { videoId: 'initial', title: 'a', ch: null, chn: null, watched: false }],
  ]);
  function scan(
    visible: number,
    continuation: Element | null = initial,
    feedEvents: (string | Element)[] = [],
    hiding = true,
  ) {
    guard.update({ grid, continuation, feedEvents, cards }, visible, hiding);
  }
  return { fail, guard, scan, initial };
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it.each([4, 5, 6, 7, 8])('waits only below floor %i and restores on a genuine stall', (floor) => {
  const { scan, fail } = setup(floor);
  scan(floor, null);
  vi.advanceTimersByTime(5000);
  expect(fail).not.toHaveBeenCalled();
  scan(floor - 1);
  vi.advanceTimersByTime(4999);
  expect(fail).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(fail).toHaveBeenCalledWith('stall');
});

it('never starts on the untouched nudge or eight items, fails at exactly five seconds with seven', () => {
  const { fail, scan } = setup();
  scan(0, null, [], false);
  scan(8, null);
  vi.advanceTimersByTime(10_000);
  expect(fail).not.toHaveBeenCalled();
  scan(7);
  vi.advanceTimersByTime(4999);
  expect(fail).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(fail).toHaveBeenCalledOnce();
});
it('class churn, old IDs, marker moves and unbounded card mutations cannot buy time', () => {
  const { fail, scan, initial } = setup();
  scan(0);
  vi.advanceTimersByTime(4800);
  const next = marker();
  scan(1, next, ['initial', next]);
  scan(1, next, ['new', initial, next]);
  scan(1, next);
  vi.advanceTimersByTime(200);
  expect(fail).toHaveBeenCalledOnce();
});
it('joins split deliveries, renews on progress and counts two merged replacements to cap exactly once', () => {
  const { fail, scan } = setup();
  const a = marker(),
    b = marker(),
    c = marker();
  scan(1);
  vi.advanceTimersByTime(4900);
  scan(2, null, ['one', 'two']);
  vi.advanceTimersByTime(50);
  scan(2, a, [a]);
  vi.advanceTimersByTime(4900);
  expect(fail).not.toHaveBeenCalled();
  scan(3, c, ['three', b, 'four', c]);
  expect(fail).toHaveBeenCalledOnce();
  scan(3, marker(), ['five', marker()]);
  vi.advanceTimersByTime(10000);
  expect(fail).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('stops the deadline on recovery even on batch three and preserves the per-load cap', () => {
  const { scan, fail } = setup();
  scan(7);
  const end = marker();
  scan(8, end, ['a', marker(), 'b', marker(), 'c', end]);
  vi.advanceTimersByTime(9000);
  expect(fail).not.toHaveBeenCalled();
  scan(7, end);
  expect(fail).toHaveBeenCalledOnce();
});
it('allows progressive hydration and bounds a genuinely missing initial marker', () => {
  const { scan, fail } = setup();
  scan(2, null);
  vi.advanceTimersByTime(190);
  scan(19);
  vi.advanceTimersByTime(5000);
  expect(fail).not.toHaveBeenCalled();
  scan(7, null);
  vi.advanceTimersByTime(1499);
  scan(7, null);
  expect(fail).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(fail).toHaveBeenCalledWith('missing-boundary');
  expect(fail).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('confirms a removed marker across scans without rescheduling', () => {
  const { scan, fail } = setup();
  scan(7);
  scan(7, null);
  vi.advanceTimersByTime(1499);
  scan(7, null);
  expect(fail).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(fail).toHaveBeenCalledOnce();
});
it('cancels both deadlines on teardown', () => {
  const { guard, scan, fail } = setup();
  scan(2);
  scan(2, null);
  guard.destroy();
  scan(2, null);
  vi.advanceTimersByTime(10000);
  expect(fail).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
