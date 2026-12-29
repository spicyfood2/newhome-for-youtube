import { describe, expect, it, vi } from 'vitest';
import { createRouteGuard, isHomepagePath } from '../../src/content/route-guard';

class FakeEventTarget {
  private listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    const evt = { type } as Event;
    for (const fn of this.listeners.get(type) ?? []) {
      fn(evt);
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

describe('route-guard', () => {
  it('matches only exact "/" as homepage', () => {
    expect(isHomepagePath('/')).toBe(true);
    expect(isHomepagePath('/watch')).toBe(false);
    expect(isHomepagePath('/results')).toBe(false);
    expect(isHomepagePath('/feed/subscriptions')).toBe(false);
  });

  it('exits immediately in Incognito without attaching any listeners', () => {
    const target = new FakeEventTarget();
    const onEnter = vi.fn();
    const guard = createRouteGuard({
      isIncognito: true,
      getLocation: () => ({ pathname: '/', search: '' }),
      eventTarget: target,
      onEnterHome: onEnter,
    });

    expect(target.listenerCount('yt-navigate-start')).toBe(0);
    expect(guard.isActive()).toBe(false);
    expect(guard.getActiveLoadId()).toBeNull();
    expect(target.listenerCount('yt-navigate-finish')).toBe(0);
    expect(target.listenerCount('popstate')).toBe(0);
    expect(onEnter).not.toHaveBeenCalled();
  });

  it('does not activate on /watch, activates on /watch -> /, and cleans up on / -> /watch', () => {
    const target = new FakeEventTarget();
    let loc = { pathname: '/watch', search: '?v=dQw4w9WgXcQ' };
    let seq = 0;
    const entered: string[] = [];
    const cleaned: string[] = [];
    const exited: string[] = [];
    const signals: AbortSignal[] = [];

    const guard = createRouteGuard({
      isIncognito: false,
      getLocation: () => loc,
      eventTarget: target,
      createLoadId: () => `load-${++seq}`,
      onEnterHome: (loadId, signal) => {
        entered.push(loadId);
        signals.push(signal);
        return () => cleaned.push(loadId);
      },
      onExitHome: (loadId) => exited.push(loadId),
    });

    expect(guard.isActive()).toBe(false);
    expect(entered).toEqual([]);

    // Navigate /watch -> /
    loc = { pathname: '/', search: '' };
    target.dispatch('yt-navigate-finish');
    expect(guard.isActive()).toBe(true);
    expect(guard.getActiveLoadId()).toBe('load-1');
    expect(entered).toEqual(['load-1']);
    expect(signals[0]?.aborted).toBe(false);

    // Duplicate yt-navigate-finish on same '/' keeps single loadId
    target.dispatch('yt-navigate-finish');
    expect(guard.getActiveLoadId()).toBe('load-1');
    expect(entered).toEqual(['load-1']);
    expect(cleaned).toEqual([]);

    // Query change '/?bp=1' starts a new loadId and aborts previous signal
    loc = { pathname: '/', search: '?bp=1' };
    target.dispatch('yt-navigate-finish');
    expect(guard.getActiveLoadId()).toBe('load-2');
    expect(signals[0]?.aborted).toBe(true);
    expect(cleaned).toEqual(['load-1']);
    expect(exited).toEqual(['load-1']);
    expect(entered).toEqual(['load-1', 'load-2']);

    // Navigate to /watch -> teardown
    loc = { pathname: '/watch', search: '?v=abc12345678' };
    target.dispatch('popstate');
    expect(guard.isActive()).toBe(false);
    expect(guard.getActiveLoadId()).toBeNull();
    expect(signals[1]?.aborted).toBe(true);
    expect(cleaned).toEqual(['load-1', 'load-2']);
    expect(exited).toEqual(['load-1', 'load-2']);

    // Destroy removes listeners
    guard.destroy();
    expect(target.listenerCount('yt-navigate-finish')).toBe(0);
    expect(target.listenerCount('popstate')).toBe(0);
  });

  it('generates distinct default loadIds across independent documents even at identical Date.now()', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_798_372_800_000);
    try {
      const targetA = new FakeEventTarget();
      const targetB = new FakeEventTarget();

      const guardA = createRouteGuard({
        isIncognito: false,
        getLocation: () => ({ pathname: '/', search: '' }),
        eventTarget: targetA,
        onEnterHome: () => {},
      });
      const guardB = createRouteGuard({
        isIncognito: false,
        getLocation: () => ({ pathname: '/', search: '' }),
        eventTarget: targetB,
        onEnterHome: () => {},
      });

      const idA = guardA.getActiveLoadId();
      const idB = guardB.getActiveLoadId();
      expect(idA).toBeTruthy();
      expect(idB).toBeTruthy();
      expect(idA).not.toBe(idB);
      expect(idA).toMatch(/^[A-Za-z0-9_.:-]+$/);
      expect(idB).toMatch(/^[A-Za-z0-9_.:-]+$/);
      expect((idA ?? '').length).toBeLessThanOrEqual(64);
      expect((idB ?? '').length).toBeLessThanOrEqual(64);

      // Duplicate yt-navigate-finish preserves the same loadId
      targetA.dispatch('yt-navigate-finish');
      expect(guardA.getActiveLoadId()).toBe(idA);

      guardA.destroy();
      guardB.destroy();
    } finally {
      nowSpy.mockRestore();
    }
  });
});

it('consumes only a paired same-home refresh and cancels superseded intent', () => {
  const target = new FakeEventTarget();
  const loc = { pathname: '/', search: '' };
  const aborts: AbortSignal[] = [];
  const cleanup = vi.fn();
  const guard = createRouteGuard({
    isIncognito: false,
    getLocation: () => loc,
    eventTarget: target,
    onEnterHome: (_, signal) => {
      aborts.push(signal);
      return cleanup;
    },
  });
  const start = () => target.dispatch('yt-navigate-start');
  const finish = () => target.dispatch('yt-navigate-finish');
  const initial = guard.getActiveLoadId();
  finish();
  start();
  start();
  expect(guard.getActiveLoadId()).toBe(initial);
  finish();
  finish();
  expect(guard.getActiveLoadId()).not.toBe(initial);
  expect(aborts[0]?.aborted).toBe(true);
  expect(cleanup).toHaveBeenCalledTimes(1);
  start();
  target.dispatch('yt-navigate-cancel');
  finish();
  start();
  target.dispatch('popstate');
  finish();
  expect(aborts).toHaveLength(2);
  start();
  loc.search = '?new';
  finish();
  finish();
  expect(aborts).toHaveLength(3);
  start();
  loc.pathname = '/watch';
  finish();
  loc.pathname = '/';
  target.dispatch('popstate');
  start(); // History navigation also emits a paired start and finish on live Home.
  finish();
  expect(aborts).toHaveLength(4);
  start();
  finish();
  expect(aborts).toHaveLength(5);
  start();
  guard.destroy();
  finish();
  expect(cleanup).toHaveBeenCalledTimes(5);
  for (const name of ['yt-navigate-start', 'yt-navigate-finish', 'yt-navigate-cancel', 'popstate'])
    expect(target.listenerCount(name)).toBe(0);
});

it('distinguishes initial document entry from history returns and refreshes', () => {
  const target = new FakeEventTarget();
  const loc = { pathname: '/', search: '' };
  const spa: boolean[] = [];
  createRouteGuard({
    eventTarget: target,
    isIncognito: false,
    getLocation: () => loc,
    onEnterHome: (_id, _signal, _refresh, returned) => {
      spa.push(returned);
    },
  });
  loc.pathname = '/watch';
  target.dispatch('yt-navigate-finish');
  loc.pathname = '/';
  target.dispatch('popstate');
  target.dispatch('yt-navigate-finish');
  target.dispatch('yt-navigate-start');
  target.dispatch('yt-navigate-finish');
  expect(spa).toEqual([false, true, true]);
});
