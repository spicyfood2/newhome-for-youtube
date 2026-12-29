// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findHomeGrid, inspectGrid } from '../../src/adapter/page';
import { startTracker } from '../../src/content/tracker';
import type { LoadMessage } from '../../src/content/load-queue';
import * as shield from '../../src/content/shield-button';
import type { HealthMessage, OpenShieldMessage } from '../../src/platform/messages';
import type { WriterResponse } from '../../src/platform/writer';

const fixture = readFileSync(
  path.resolve(import.meta.dirname, '../fixtures/youtube/2026-12-27-home.html'),
  'utf8',
);
const template = new DOMParser().parseFromString(fixture, 'text/html');
const samples = inspectGrid(findHomeGrid(template)!).entries;
const sample = (index = 0) => document.importNode(samples[index]!, true);
const a = 'vid00000001',
  b = 'vid00000002';
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
let abort: AbortController;
let node: Element;
let contents: Element;
let hidden: boolean;
let current: boolean;
type Message = LoadMessage | HealthMessage | OpenShieldMessage;
let log: Message[];
const impressions = () =>
  log.flatMap((m) => (m.type === 'impressions' ? m.items.map((i) => i.videoId) : []));
const exemptions = () => log.flatMap((m) => (m.type === 'exempt' ? [[m.videoId, m.reason]] : []));
const observers = new Map<Element, Observation>();

class Observation {
  target!: Element;
  records: IntersectionObserverEntry[] = [];
  constructor(
    readonly notify: (entries: IntersectionObserverEntry[]) => void,
    readonly options: IntersectionObserverInit,
  ) {}
  observe(target: Element) {
    this.target = target;
    observers.set(target, this);
  }
  disconnect() {
    observers.delete(this.target);
  }
  takeRecords() {
    return this.records.splice(0);
  }
  record(ratio: number, width = 100) {
    this.records.push({
      target: this.target,
      intersectionRatio: ratio,
      isIntersecting: ratio > 0,
      boundingClientRect: { width, height: 100 },
    } as IntersectionObserverEntry);
  }
  emit(ratio: number) {
    this.record(ratio);
    this.notify(this.takeRecords());
  }
}

function observe(target = node) {
  return observers.get(target)!;
}
function show(value: boolean) {
  hidden = !value;
  document.dispatchEvent(new Event('visibilitychange'));
}
function pagehide() {
  window.dispatchEvent(new Event('pagehide'));
}
function recycle(id: string) {
  for (const anchor of node.querySelectorAll('a[href^="/watch"]'))
    anchor.setAttribute('href', '/watch?v=' + id);
}
function click(target: Element) {
  target.addEventListener('click', (e) => e.preventDefault(), { once: true });
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}
function overlay(target = node) {
  target
    .querySelector('a')!
    .append(document.createElement('yt-thumbnail-overlay-progress-bar-view-model'));
}
async function reply(msg: Message): Promise<WriterResponse> {
  switch (msg.type) {
    case 'getLoadSnapshot':
      return {
        ok: true,
        type: msg.type,
        epoch: 1,
        enabled: true,
        shieldEnabled: true,
        hideDurationMs: 1,
        dwellMs: 2000,
        visibleFloor: 8,
        hiddenIds: [],
        storageFull: false,
      };
    case 'openShield':
      return { ok: true };
    case 'health':
      return { ok: true, type: msg.type };
    case 'served':
      return { ok: true, type: msg.type, deduped: false, served: msg.videoIds.length, fresh: 0 };
    case 'impressions':
      return { ok: true, type: msg.type, deduped: false, applied: msg.items.length };
    case 'suppressed':
    case 'exempt':
      return { ok: true, type: msg.type, deduped: false };
  }
}
function start(send = reply, spa = false) {
  return startTracker({
    spa,
    document,
    window,
    clock: { now: () => Date.now() },
    loadId: 'home',
    signal: abort.signal,
    isCurrent: () => current,
    send: (msg) => {
      log.push(msg);
      return send(msg);
    },
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn) =>
    window.setTimeout(() => fn(Date.now()), 0),
  );
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));
  vi.stubGlobal('IntersectionObserver', Observation);
  hidden = false;
  current = true;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
    hidden ? 'hidden' : 'visible',
  );
  abort = new AbortController();
  // Suppress jsdom's default navigation only after all capture handlers have run.
  document.addEventListener('click', (event) => event.preventDefault(), { signal: abort.signal });
  log = [];
  document.documentElement.lang = 'en';
  document.body.replaceChildren(document.importNode(template.body.firstElementChild!, true));
  contents = document.querySelector('#contents')!;
  node = sample();
  contents.replaceChildren(node, document.createElement('ytd-continuation-item-renderer'));
});
afterEach(() => {
  abort.abort();
  expect(observers.size).toBe(0);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('continuous exposure', () => {
  it.each([1000, 1537, 2000])(
    'requires a continuous %i ms from the snapshot and counts once',
    async (dwellMs) => {
      start(async (msg) => {
        const response = await reply(msg);
        return 'type' in response && response.type === 'getLoadSnapshot'
          ? { ...response, dwellMs }
          : response;
      });
      await tick();
      observe().emit(0.5);
      await tick(dwellMs - 1);
      show(false);
      await tick(1);
      expect(impressions()).toEqual([]);
      show(true);
      observe().emit(0.5);
      await tick(dwellMs - 1);
      expect(observers.size).toBe(1);
      await tick(1);
      expect(observers.size).toBe(0);
      pagehide();
      await tick(5000);
      expect(impressions()).toEqual([a]);
    },
  );
  it('rejects zero area and 49%, accepts exactly 50% for 2000ms, flushes on the 5s tick', async () => {
    start();
    await tick();
    const io = observe();
    expect(io.options.threshold).toBe(0.5);
    io.record(1, 0);
    io.notify(io.takeRecords());
    await tick(2500);
    io.emit(0.49);
    await tick(5000);
    expect(impressions()).toEqual([]);
    io.emit(0.5);
    await tick(1999);
    expect(observers.size).toBe(1);
    io.emit(0.8);
    await tick(1);
    expect(observers.size).toBe(0);
    expect(impressions()).toEqual([]);
    await tick(500);
    expect(impressions()).toEqual([a]);
    await tick(10000);
    expect(impressions()).toEqual([a]);
  });
  it('drains pending threshold records on fire, including leave and re-entry in one delivery', async () => {
    start();
    await tick();
    const io = observe();
    io.emit(1);
    await tick(1999);
    io.record(0.49);
    io.record(0.9);
    await tick(2000);
    expect(observers.size).toBe(1);
    await tick(1);
    pagehide();
    expect(impressions()).toEqual([a]);
  });
  it('never accumulates hidden time and requires a fresh observation after resume', async () => {
    hidden = true;
    start();
    await tick(7000);
    expect(observers.size).toBe(0);
    show(true);
    const stale = observe();
    stale.emit(1);
    await tick(1999);
    show(false);
    await tick(12000);
    show(true);
    stale.emit(1);
    await tick(2500);
    expect(impressions()).toEqual([]);
    observe().emit(0.5);
    await tick(1999);
    expect(observers.size).toBe(1);
    await tick(1);
    show(false);
    pagehide();
    expect(impressions()).toEqual([a]);
  });
  it('rechecks document.hidden even before the event fires', async () => {
    start();
    await tick();
    observe().emit(1);
    hidden = true;
    await tick(5500);
    expect(impressions()).toEqual([]);
  });
  it('counts duplicate nodes once across removals and replacement grids', async () => {
    const copy = sample();
    contents.append(copy);
    start();
    await tick();
    expect(log.find((m) => m.type === 'served')).toMatchObject({ videoIds: [a] });
    observe().emit(1);
    observe(copy).emit(0.6);
    await tick(2000);
    const grid = findHomeGrid(document)!;
    grid.replaceWith(grid.cloneNode(true));
    await tick(8000);
    expect(observers.size).toBe(0);
    expect(impressions()).toEqual([a]);
  });
  it('invalidates A → B → A bindings and ignores obsolete observer deliveries', async () => {
    start();
    await tick();
    const old = observe();
    old.emit(1);
    await tick(1999);
    recycle(b);
    await tick();
    const second = observe();
    second.emit(1);
    await tick(1999);
    recycle(a);
    await tick();
    old.emit(1);
    second.emit(1);
    await tick(5000);
    expect(impressions()).toEqual([]);
    observe().emit(0.5);
    await tick(2000);
    recycle(b);
    await tick();
    observe().emit(1);
    await tick(2000);
    pagehide();
    expect(impressions()).toEqual([a, b]);
    expect(log.filter((m) => m.type === 'served')).toHaveLength(1);
  });
  it.each(['detach', 'invalid', 'replace', 'reinsert', 'same-batch reuse'])(
    'cancels partial exposure on %s',
    async (change) => {
      start();
      await tick();
      const old = observe();
      old.emit(1);
      await tick(1999);
      if (change === 'invalid') node.querySelector('a')!.setAttribute('href', '/bad');
      if (change === 'detach') node.remove();
      if (change === 'replace') node.replaceWith(sample());
      if (change === 'same-batch reuse') {
        recycle(b);
        recycle(a);
      }
      if (change === 'reinsert') {
        node.remove();
        contents.append(node);
      }
      await tick();
      old.emit(1);
      await tick(5001);
      expect(impressions()).toEqual([]);
    },
  );
  it('preserves dwell across unrelated metadata mutations', async () => {
    start();
    await tick();
    observe().emit(0.5);
    await tick(1999);
    node.querySelector('span')!.textContent = 'updated';
    node.querySelector('a')!.setAttribute('href', '/watch?v=' + a + '&t=5');
    await tick(1);
    abort.abort();
    expect(impressions()).toEqual([a]);
  });
  it('waits through a bare grid and sends an empty batch for an explicit signed-out nudge', async () => {
    contents.replaceChildren();
    start();
    await tick();
    expect(log.map((m) => m.type)).toEqual(['health']);
    contents.append(document.createElement('ytd-feed-nudge-renderer'));
    await tick(300);
    expect(log.at(-1)).toMatchObject({ type: 'served', seq: 0, videoIds: [] });
    contents.append(node);
    await tick();
    expect(observe()).toBeDefined();
    expect(log.filter((m) => m.type === 'served')).toHaveLength(1);
  });
});

describe('activation and watched precedence', () => {
  it('accepts legacy links and observes late legacy progress independently of click dedupe', async () => {
    contents.replaceChildren(sample(4), document.createElement('ytd-continuation-item-renderer'));
    start();
    await tick();
    const thumb = contents.querySelector('#thumbnail')!;
    click(thumb);
    thumb.append(document.createElement('ytd-thumbnail-overlay-resume-playback-renderer'));
    await tick();
    expect(exemptions()).toEqual([
      ['vid00000005', 'click'],
      ['vid00000005', 'watched'],
    ]);
  });
  it('buffers an early click behind the served acknowledgement and cancels dwell', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    start(async (msg) => {
      if (msg.type === 'served') await gate;
      return reply(msg);
    });
    await tick();
    observe().emit(1);
    click(node.querySelector('a')!);
    await tick(6000);
    expect(log.map((m) => m.type)).toEqual(['health', 'getLoadSnapshot', 'served']);
    release();
    await tick();
    expect(exemptions()).toEqual([[a, 'click']]);
    expect(impressions()).toEqual([]);
  });
  for (const selector of ['h3 a', 'yt-thumbnail-view-model']) {
    it.each(['left', 'middle', 'ctrl', 'cmd', 'Enter', ' '])(
      'accepts ' + selector + ' via %s without cancelling navigation',
      async (action) => {
        start();
        await tick();
        const target = node.querySelector(selector)!;
        const init = { bubbles: true, cancelable: true };
        const event =
          action === 'Enter' || action === ' '
            ? new KeyboardEvent('keydown', { ...init, key: action })
            : new MouseEvent(action === 'middle' ? 'auxclick' : 'click', {
                ...init,
                button: action === 'middle' ? 1 : 0,
                ctrlKey: action === 'ctrl',
                metaKey: action === 'cmd',
              });
        const reachedTarget = vi.fn((e: Event) => e.defaultPrevented);
        target.addEventListener(event.type, reachedTarget, { once: true });
        target.dispatchEvent(event);
        expect(reachedTarget).toHaveReturnedWith(false);
        expect(exemptions()).toEqual([[a, 'click']]);
        click(target);
        await tick(5000);
        expect(exemptions()).toEqual([[a, 'click']]);
        expect(impressions()).toEqual([]);
      },
    );
  }
  it.each([
    'right',
    'menu',
    'channel',
    'whitespace',
    'button in thumbnail',
    'unrelated link',
    'wrong key',
    'repeated key',
    'wrong id',
    'aux left',
    'ignored',
  ])('rejects %s', async (action) => {
    start();
    await tick();
    const title = node.querySelector('h3 a')!;
    const thumb = node.querySelector('a')!;
    switch (action) {
      case 'right':
        title.dispatchEvent(new MouseEvent('auxclick', { button: 2 }));
        break;
      case 'aux left':
        title.dispatchEvent(new MouseEvent('auxclick', { button: 0 }));
        break;
      case 'menu':
        click(node.querySelector('button')!);
        break;
      case 'channel':
        click(node.querySelector('a[href^="/@"]')!);
        break;
      case 'whitespace':
        click(node);
        break;
      case 'button in thumbnail':
        thumb.append(document.createElement('button'));
        click(thumb.lastElementChild!);
        break;
      case 'unrelated link':
        node.append(title.cloneNode(true));
        click(node.lastElementChild!);
        break;
      case 'wrong key':
        title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        break;
      case 'repeated key':
        title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true }));
        break;
      case 'wrong id':
        title.setAttribute('href', '/watch?v=' + b);
        click(title);
        break;
      case 'ignored':
        contents.replaceChildren(sample(6));
        await tick();
        click(contents.querySelector('a')!);
        break;
    }
    await tick();
    expect(exemptions()).toEqual([]);
  });

  it.each([0, 1999, 2001, 5100])(
    'detects overlays at %i ms once, cancels duplicates and preserves later clicks',
    async (ms) => {
      const copy = sample();
      contents.append(copy);
      if (!ms) overlay();
      start();
      await tick();
      if (ms) {
        observe().emit(1);
        observe(copy).emit(1);
        await tick(ms);
        overlay();
        await tick();
      }
      overlay(copy);
      await tick();
      click(copy.querySelector('a')!);
      await tick(5500);
      expect(exemptions()).toEqual([
        [a, 'watched'],
        [a, 'click'],
      ]);
      expect(impressions()).toEqual(ms >= 5000 ? [a] : []);
    },
  );
});

describe('shutdown', () => {
  it.each(['route', 'locale', 'missing grid', 'unknown layout', 'error'])(
    'tears down on %s including stale callbacks',
    async (reason) => {
      start();
      await tick();
      const old = observe();
      old.emit(1);
      await tick(1999);
      if (reason === 'route') {
        current = false;
        abort.abort();
      }
      if (reason === 'locale') document.documentElement.lang = 'fr';
      if (reason === 'missing grid') findHomeGrid(document)!.remove();
      if (reason === 'unknown layout')
        contents.replaceChildren(document.createElement('unknown-card'));
      if (reason === 'error')
        vi.spyOn(old, 'takeRecords').mockImplementationOnce(() => {
          throw new Error('broken IO');
        });
      await tick(10001);
      if (reason !== 'route')
        expect(log.at(-1)).toMatchObject({ type: 'health', status: 'degraded' });
      expect(observers.size).toBe(0);
      const length = log.length;
      old.emit(1);
      click(node.querySelector('a')!);
      show(false);
      show(true);
      overlay();
      await tick(12000);
      expect(log).toHaveLength(length);
      expect(impressions()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it('drops late startup when the route is aborted during snapshot', async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    start(async (msg) => {
      await gate;
      return reply(msg);
    });
    abort.abort();
    release();
    await tick(8000);
    expect(log.map((m) => m.type)).toEqual(['health', 'getLoadSnapshot']);
    expect(observers.size).toBe(0);
  });
});

describe('live suppression', () => {
  const marker = () => contents.append(document.createElement('ytd-continuation-item-renderer'));
  const hosts = () => document.querySelectorAll('[data-newhome-ui]');
  const suppressed = () => log.flatMap((m) => (m.type === 'suppressed' ? m.videoIds : []));
  async function snapshot(msg: Message) {
    const response = await reply(msg);
    if (response.ok && response.type === 'getLoadSnapshot') response.hiddenIds.push(a);
    return response;
  }

  it.each([true, false])(
    'rolls back all hosts and stops after full suppression (committed=%s)',
    async (committed) => {
      marker();
      contents.prepend(sample(1));
      start(async (msg) =>
        msg.type === 'suppressed'
          ? committed
            ? { ok: true, type: 'suppressed', deduped: false, storageFull: true }
            : { ok: false, code: 'storage_full', error: 'full', storageFull: true }
          : snapshot(msg),
      );
      await tick();
      expect(suppressed()).toEqual([a]);
      expect(hosts()).toHaveLength(0);
      expect(observers.size).toBe(0);
      contents.prepend(sample());
      await tick(6000);
      expect(document.querySelector('.newhome-hidden,[data-newhome-ui]')).toBeNull();
      expect(exemptions()).toEqual([]);
    },
  );
  it('suppresses before observation, excludes hidden duplicates on resume and restores every watched copy', async () => {
    marker();
    const copy = sample();
    contents.prepend(copy);
    start(snapshot);
    await tick();
    expect(log.slice(1)).toMatchObject([
      { type: 'getLoadSnapshot' },
      { type: 'served', seq: 0, videoIds: [a] },
      { type: 'suppressed', seq: 1, videoIds: [a] },
    ]);
    expect(document.querySelectorAll('.newhome-hidden')).toHaveLength(2);
    show(false);
    show(true);
    await tick(2100);
    expect(observers.size).toBe(0);
    overlay(copy);
    await tick(6000);
    expect(exemptions()).toEqual([[a, 'watched']]);
    expect(hosts()).toHaveLength(2);
    expect(document.querySelector('[data-newhome-ui=recovery]')).toBeNull();
    expect(document.querySelectorAll('.newhome-hidden')).toHaveLength(0);
    expect(impressions()).toEqual([]);
  });
  it('checks the latest binding at delayed snapshot and rejects stale dwell on recycling', async () => {
    marker();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    start(async (msg) => {
      if (msg.type === 'getLoadSnapshot') await gate;
      return snapshot(msg);
    });
    recycle(b);
    await tick();
    release();
    await tick();
    expect(suppressed()).toEqual([]);
    const old = observe();
    old.emit(1);
    await tick(1999);
    recycle(a);
    await tick();
    old.emit(1);
    await tick(2100);
    expect(suppressed()).toEqual([a]);
    expect(observers.size).toBe(0);
    expect(node.classList.contains('newhome-hidden')).toBe(true);
    recycle(b);
    await tick();
    expect(node.classList.contains('newhome-hidden')).toBe(false);
    observe().emit(1);
    await tick(2000);
    pagehide();
    expect(impressions()).toEqual([b]);
  });
  it.each(['click', 'watched'])('honors %s before a snapshot can suppress', async (action) => {
    marker();
    if (action === 'watched') overlay();
    start(snapshot);
    if (action === 'click') click(node.querySelector('a')!);
    await tick();
    expect(suppressed()).toEqual([]);
    expect(exemptions()).toEqual([[a, action]]);
    expect(hosts()).toHaveLength(1);
    expect(node.querySelector('[data-newhome-ui=shield]')).not.toBeNull();
  });
  it.each(['route', 'degraded', 'staleEpoch'])(
    'rolls back UI, timers and classes on %s',
    async (mode) => {
      marker();
      start(async (msg) =>
        mode === 'staleEpoch' && msg.type === 'suppressed'
          ? { ok: false, staleEpoch: true, currentEpoch: 2 }
          : snapshot(msg),
      );
      await tick();
      if (mode !== 'staleEpoch') expect(hosts()).toHaveLength(1);
      if (mode === 'route') abort.abort();
      if (mode === 'degraded') document.documentElement.lang = 'de';
      await tick();
      expect(hosts()).toHaveLength(0);
      expect(node.classList.contains('newhome-hidden')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      const count = log.length;
      contents.append(sample(1));
      await tick(10000);
      expect(log).toHaveLength(count);
    },
  );
});

it('keeps independent health monitoring alive while tracking is disabled', async () => {
  start(async (msg) => {
    const response = await reply(msg);
    return response.ok && response.type === 'getLoadSnapshot'
      ? { ...response, enabled: false }
      : response;
  });
  await tick();
  expect(observers.size).toBe(0);
  contents.replaceChildren(document.createElement('future-card'));
  await tick(10000);
  expect(log.map((msg) => msg.type)).toEqual(['health', 'getLoadSnapshot', 'health']);
  expect(log.at(-1)).toMatchObject({ status: 'degraded', reason: 'zero-valid-parses' });
});

describe('Shield integration', () => {
  const hosts = () => document.querySelectorAll('[data-newhome-ui=shield]');
  const opens = () => log.filter((m) => m.type === 'openShield');
  // Observe the post-gesture callback without relaxing isTrusted in production.
  const mounts = () => vi.spyOn(shield, 'createShieldButton');
  it('keeps the control off when disabled and tracking active', async () => {
    start(async (msg) => {
      const res = await reply(msg);
      return res.ok && res.type === 'getLoadSnapshot' ? { ...res, shieldEnabled: false } : res;
    });
    await tick();
    expect(hosts()).toHaveLength(0);
    expect(observe()).toBeDefined();
  });
  it('ignores composed capture events even if a host is moved inside a video link', async () => {
    start();
    await tick();
    const host = hosts()[0]!;
    node.querySelector('a')!.append(host);
    const button = host.shadowRoot!.querySelector('button')!;
    const opts = { bubbles: true, composed: true, cancelable: true };
    for (const event of [
      new KeyboardEvent('keydown', { ...opts, key: 'Enter' }),
      new MouseEvent('click', opts),
      new MouseEvent('auxclick', { ...opts, button: 1 }),
    ])
      button.dispatchEvent(event);
    expect(exemptions()).toEqual([]);
    expect(opens()).toEqual([]);
  });
  it('revalidates before opening, rebinds recycled nodes and removes orphaned hosts on clones and detach', async () => {
    const spy = mounts();
    start();
    await tick();
    const first = hosts()[0]!;
    const activate = spy.mock.calls[0]![1];
    recycle(b);
    activate();
    await tick();
    expect(first.isConnected).toBe(false);
    expect(hosts()).toHaveLength(1);
    activate();
    expect(opens()).toEqual([]);
    spy.mock.calls[1]![1]();
    await tick();
    expect(opens()).toEqual([{ v: 1, type: 'openShield', videoId: b }]);
    expect(exemptions()).toEqual([[b, 'shield']]);
    const clone = node.cloneNode(true) as Element;
    node.replaceWith(clone);
    await tick();
    expect(node.querySelector('[data-newhome-ui]')).toBeNull();
    expect(hosts()).toHaveLength(1);
    expect(hosts()[0]?.shadowRoot).toBeTruthy();
  });
  it('coalesces concurrent duplicate cards, clears buffered dwell and cancels all duplicate observers on success', async () => {
    const spy = mounts();
    const copy = sample();
    contents.append(copy);
    start();
    await tick();
    observe().emit(1);
    await tick(2000);
    for (const [, activate] of spy.mock.calls) activate();
    await tick(6000);
    expect(opens()).toHaveLength(1);
    expect(exemptions()).toEqual([[a, 'shield']]);
    expect(impressions()).toEqual([]);
    expect(observers.size).toBe(0);
  });
  it.each(['recycle', 'exit', 'degrade'])('isolates a late success after %s', async (mode) => {
    const spy = mounts();
    let resolve!: (r: WriterResponse) => void;
    start((msg) =>
      msg.type === 'openShield'
        ? new Promise((done) => {
            resolve = done;
          })
        : reply(msg),
    );
    await tick();
    spy.mock.calls[0]![1]();
    if (mode === 'recycle') recycle(b);
    if (mode === 'exit') abort.abort();
    if (mode === 'degrade') document.documentElement.lang = 'fr';
    await tick();
    resolve({ ok: true });
    await tick();
    expect(exemptions()).toEqual(mode === 'recycle' ? [[a, 'shield']] : []);
    expect(hosts()).toHaveLength(mode === 'recycle' ? 1 : 0);
  });
  it.each(['failed', 'missing', 'lost', 'malformed'])(
    'does not exempt or retry a %s result and preserves dwell',
    async (mode) => {
      const spy = mounts();
      start(async (msg) => {
        if (msg.type !== 'openShield') return reply(msg);
        if (mode === 'lost') throw new Error('closed');
        if (mode === 'missing') return undefined as unknown as WriterResponse;
        if (mode === 'malformed') return { ok: true, type: 'health' };
        return { ok: false, reason: 'policy_blocked' };
      });
      await tick();
      observe().emit(1);
      spy.mock.calls[0]![1]();
      await tick(5500);
      expect(opens()).toHaveLength(1);
      expect(exemptions()).toEqual([]);
      expect(impressions()).toEqual([a]);
      expect(hosts()[0]!.shadowRoot!.querySelector('[role=alert]')?.textContent).toContain(
        mode === 'failed' ? 'administrator' : 'existing window',
      );
    },
  );
  it('keeps Shield available after a feed stall and keeps healthy tracking running', async () => {
    contents.append(sample(1), document.createElement('ytd-continuation-item-renderer'));
    start(async (msg) => {
      const res = await reply(msg);
      if (res.ok && res.type === 'getLoadSnapshot') res.hiddenIds.push(b);
      return res;
    });
    await tick();
    expect(hosts()).toHaveLength(1);
    await tick(5100);
    contents.append(sample());
    await tick();
    expect(hosts()).toHaveLength(3);
    observe().emit(1);
    await tick(5000);
    expect(impressions()).toEqual([a]);
    expect(exemptions()).toEqual([]);
  });

  it('retries only the sequenced exemption after a lost write acknowledgement', async () => {
    const spy = mounts();
    start(async (msg) => {
      if (msg.type === 'exempt') throw new Error('port closed');
      return reply(msg);
    });
    await tick();
    spy.mock.calls[0]![1]();
    await tick();
    expect(opens()).toHaveLength(1);
    const writes = log.filter((m) => m.type === 'exempt');
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({ videoId: a, reason: 'shield', seq: 1 });
    expect(writes[1]).toEqual(writes[0]);
    expect(hosts()).toHaveLength(0);
  });
});

it('defers cold three-card exposure until the twenty-card continuation arrives', async () => {
  contents.replaceChildren(node, sample(1), sample(3));
  start();
  await tick(190);
  expect(observers.size).toBe(0);
  expect(log.map((m) => m.type)).toEqual(['health']);
  for (let i = 4; i <= 20; i++) {
    const clone = sample();
    for (const a of clone.querySelectorAll('a[href^="/watch"]'))
      a.setAttribute('href', '/watch?v=test' + String(i).padStart(7, '0'));
    contents.append(clone);
  }
  contents.append(document.createElement('ytd-continuation-item-renderer'));
  await tick();
  expect(log.filter((m) => m.type === 'served').map((m) => m.videoIds.length)).toEqual([20]);
  expect(observers.size).toBe(20);
});
it('keeps a cached SPA grid provisional through teardown and binds the fresh data event', async () => {
  start(reply, true);
  await tick(190);
  expect(observers.size).toBe(0);
  contents.replaceChildren(sample(1));
  document.dispatchEvent(new Event('yt-page-data-updated', { bubbles: true }));
  await tick(10);
  expect(log.filter((m) => m.type === 'served')).toMatchObject([{ videoIds: [b] }]);
  expect(observers.size).toBe(1);
});
it('ignores preview controls, invalid IDs and stale bindings and exempts one matching link', async () => {
  start();
  await tick();
  const preview = document.createElement('ytd-video-preview');
  const anchor = document.createElement('a');
  const button = document.createElement('button');
  preview.append(anchor);
  anchor.append(button);
  document.body.append(preview);
  anchor.href = '/watch?v=' + b;
  click(anchor);
  anchor.href = '/watch?v=' + a;
  click(button);
  recycle(b);
  click(anchor);
  await tick();
  expect(exemptions()).toEqual([]);
  anchor.href = '/watch?v=' + b;
  click(anchor);
  click(anchor);
  await tick();
  expect(exemptions()).toEqual([[b, 'click']]);
});

it('survives an empty frame between cached SPA teardown and fresh grid mount', async () => {
  start(reply, true);
  const old = findHomeGrid(document)!;
  const parent = old.parentElement!;
  old.remove();
  await tick(100);
  expect(observers.size).toBe(0);
  const fresh = old.cloneNode(false) as Element;
  fresh.append(sample(1));
  parent.append(fresh);
  await tick(300);
  expect(log.filter((m) => m.type === 'served')).toMatchObject([{ videoIds: [b] }]);
});
it('keeps an early click when navigation wins the stabilization timer', async () => {
  start(reply, true);
  click(node.querySelector('a')!);
  current = false;
  abort.abort();
  await tick(400);
  expect(exemptions()).toEqual([[a, 'click']]);
  expect(log.filter((m) => m.type === 'served')).toMatchObject([{ videoIds: [] }]);
  expect(observers.size).toBe(0);
});
