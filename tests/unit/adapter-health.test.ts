// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDiagnostics } from '../../src/content/diagnostics';
import { startHealth, setHidden } from '../../src/adapter/health';
import { findHomeGrid, inspectGrid } from '../../src/adapter/page';
import { validateMessage, type HealthMessage } from '../../src/platform/messages';

const fixture = readFileSync(
  path.resolve(import.meta.dirname, '../fixtures/youtube/2026-12-27-home.html'),
  'utf8',
);
const template = new DOMParser().parseFromString(fixture, 'text/html');
const samples = inspectGrid(findHomeGrid(template)!).entries;
const sample = (index: number) => document.importNode(samples[index]!, true);
const unknown = () => document.createElement('future-video');
const ok = { v: 1, type: 'health', loadId: 'load-adapter', status: 'ok' };
const degraded = (reason: string) => ({ ...ok, status: 'degraded', reason });

let grid: Element;
let contents: Element;
let abort: AbortController;
let messages: HealthMessage[];
let current: boolean;

function start(
  send: (message: HealthMessage) => void | Promise<unknown> = (msg) => {
    messages.push(msg);
  },
) {
  return startHealth({
    document,
    loadId: ok.loadId,
    signal: abort.signal,
    isCurrent: () => current,
    send,
    timers: window,
  });
}

function seedRollback() {
  const first = document.createElement('article');
  first.className = 'native newhome-hidden';
  const second = document.createElement('div');
  second.className = 'newhome-hidden';
  const host = document.createElement('aside');
  host.dataset.newhomeUi = 'panel';
  document.body.append(first, host);
  grid.append(second, host.cloneNode());
  return () => {
    expect(first.isConnected && second.isConnected).toBe(true);
    expect(first.className).toBe('native');
    expect(document.querySelectorAll('.newhome-hidden,[data-newhome-ui]')).toHaveLength(0);
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn) =>
    window.setTimeout(() => fn(Date.now()), 0),
  );
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));
  abort = new AbortController();
  messages = [];
  current = true;
  document.documentElement.lang = 'en';
  document.body.replaceChildren(document.importNode(template.body.firstElementChild!, true));
  grid = findHomeGrid(document)!;
  contents = grid.querySelector('#contents')!;
});

afterEach(() => {
  abort.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('initial verdict', () => {
  it.each(['en', 'en-US', 'EN-gb', ' en-Latn-US '])(
    'accepts %s and emits a typed message once',
    async (lang) => {
      document.documentElement.lang = lang;
      start();
      contents.append(unknown());
      await vi.advanceTimersByTimeAsync(0);
      contents.prepend(sample(1));
      await vi.advanceTimersByTimeAsync(15000);
      expect(messages).toEqual([ok]);
      expect(validateMessage(messages[0]).ok).toBe(true);
      expect(document.querySelector('.newhome-hidden,[data-newhome-ui]')).toBeNull();
    },
  );

  it.each(['fr', 'enough', 'en-', 'en_US', ''])(
    'fails open immediately for locale "%s"',
    (lang) => {
      if (lang) document.documentElement.lang = lang;
      else document.documentElement.removeAttribute('lang');
      const restored = seedRollback();
      start();
      expect(messages).toEqual([degraded('unsupported-locale')]);
      restored();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('does not accept a different cached browse grid', async () => {
    const home = document.querySelector('ytd-browse')!;
    const channel = home.cloneNode(true) as Element;
    channel.setAttribute('page-subtype', 'channels');
    home.before(channel);
    grid.remove();
    start();
    await vi.advanceTimersByTimeAsync(9999);
    document.body.append(unknown());
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
    home.append(grid);
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toEqual([degraded('missing-grid')]);
  });

  it('keeps loading, nudge, continuation and known-only states healthy', async () => {
    contents.replaceChildren();
    start();
    const section = document.createElement('ytd-rich-section-renderer');
    section.append(document.createElement('ytd-feed-nudge-renderer'));
    contents.append(section);
    expect(inspectGrid(grid)).toEqual({ entries: [], continuation: null, hasNudge: true });
    await vi.advanceTimersByTimeAsync(11000);
    contents.replaceChildren(document.createElement('ytd-continuation-item-renderer'));
    await vi.advanceTimersByTimeAsync(11000);
    contents.append(...[5, 6, 7, 8, 9, 10].map(sample));
    await vi.advanceTimersByTimeAsync(11000);
    expect(messages).toEqual([ok]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('sustained zero-valid-parse window', () => {
  it('holds the first verdict and resists churn, ignored entries and nudge masking', async () => {
    const restored = seedRollback();
    const item = unknown();
    contents.replaceChildren(item, sample(6), document.createElement('ytd-feed-nudge-renderer'));
    start();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(9999);
    item.replaceChildren(unknown());
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(messages).toEqual([degraded('zero-valid-parses')]);
    restored();
    contents.append(sample(0));
    await vi.advanceTimersByTimeAsync(11000);
    expect(messages).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rechecks the live DOM even before queued observer delivery at the deadline', () => {
    contents.replaceChildren(unknown());
    start();
    vi.advanceTimersByTime(9999);
    contents.append(sample(0));
    vi.advanceTimersByTime(1);
    expect(messages).toEqual([ok]);
  });

  it('cancels on a valid rebind and rearms for newly broken markup after ok', async () => {
    const item = sample(0);
    const heading = item.querySelector('h3 a')!;
    heading.setAttribute('href', '/watch?v=bad');
    contents.replaceChildren(item);
    start();
    await vi.advanceTimersByTimeAsync(9000);
    heading.setAttribute('href', '/watch?v=vid00000001');
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toEqual([ok]);
    expect(vi.getTimerCount()).toBe(0);
    heading.firstChild!.textContent = ' ';
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9999);
    expect(messages).toEqual([ok]);
    await vi.advanceTimersByTimeAsync(1);
    expect(messages).toEqual([ok, degraded('zero-valid-parses')]);
  });

  it('rebinds to a replacement grid and fails on its subsequent removal', async () => {
    start();
    const replacement = grid.cloneNode(true) as Element;
    grid.replaceWith(replacement);
    await vi.advanceTimersByTimeAsync(0);
    replacement.querySelector('#contents')!.replaceChildren(unknown());
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    replacement.remove();
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toEqual([ok, degraded('missing-grid')]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('degrades exactly once when the document switches language', async () => {
    start();
    document.documentElement.lang = 'de';
    await vi.advanceTimersByTimeAsync(0);
    document.documentElement.lang = 'en';
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toEqual([ok, degraded('unsupported-locale')]);
  });

  it('continues watching after the same grid moves into a new wrapper', async () => {
    start();
    const wrapper = document.createElement('div');
    grid.before(wrapper);
    wrapper.append(grid);
    await vi.advanceTimersByTimeAsync(0);
    grid.remove();
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toEqual([ok, degraded('missing-grid')]);
  });
});

describe('fail-open and lifetime', () => {
  it.each(['startup', 'observer', 'deadline'])(
    'rolls back a thrown %s scan and silences later work',
    async (phase) => {
      const restored = seedRollback();
      const lookup = vi.spyOn(document, 'querySelector');
      const raise = () =>
        lookup.mockImplementationOnce(() => {
          throw new Error('untrusted details');
        });
      if (phase === 'startup') raise();
      start();
      if (phase !== 'startup') {
        contents.replaceChildren(unknown());
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(1);
        raise();
        if (phase === 'observer') contents.append(unknown());
        await vi.advanceTimersByTimeAsync(10000);
      }
      restored();
      expect(messages).toEqual([...(phase === 'startup' ? [] : [ok]), degraded('adapter-error')]);
      expect(vi.getTimerCount()).toBe(0);
      lookup.mockClear();
      contents.append(sample(0));
      await vi.advanceTimersByTimeAsync(0);
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('ignores mutations confined to extension UI hosts', async () => {
    start();
    const lookup = vi.spyOn(document, 'querySelector');
    const host = document.createElement('div');
    host.dataset.newhomeUi = '';
    contents.append(host);
    await vi.advanceTimersByTimeAsync(0);
    host.append(unknown());
    await vi.advanceTimersByTimeAsync(0);
    host.remove();
    await vi.advanceTimersByTimeAsync(0);
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(['throw', 'reject'])(
    'contains transport failures (%s) without blocking cleanup or recursion',
    async (mode) => {
      const restored = seedRollback();
      const send = vi.fn(() => {
        if (mode === 'throw') throw new Error();
        return Promise.reject(new Error());
      });
      start(send);
      document.documentElement.lang = 'de';
      await vi.advanceTimersByTimeAsync(0);
      expect(send.mock.calls).toHaveLength(2);
      restored();
    },
  );

  it.each(['abort', 'destroy', 'stale'])(
    'drops queued updates and deadlines after %s',
    async (mode) => {
      contents.replaceChildren(unknown());
      const controller = start();
      const lookup = vi.spyOn(document, 'querySelector');
      contents.append(sample(0));
      if (mode === 'abort') abort.abort();
      if (mode === 'destroy') controller.destroy();
      if (mode === 'stale') current = false;
      await vi.advanceTimersByTimeAsync(11000);
      controller.destroy();
      controller.destroy();
      expect(messages).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('does zero DOM work for an already stale route', () => {
    current = false;
    const lookup = vi.spyOn(document, 'querySelector');
    start();
    expect(lookup).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('retains the ordered ephemeral continuation boundaries of a merged feed delivery', async () => {
  const scans: import('../../src/adapter/health').GridScan[] = [];
  startHealth({
    document,
    loadId: 'scan',
    signal: abort.signal,
    isCurrent: () => true,
    send: () => {},
    timers: window,
    onScan: (scan) => scans.push(scan),
  });
  const initial = inspectGrid(grid).continuation!;
  expect(scans[0]?.continuation).toBe(initial);
  const middle = initial.cloneNode() as Element,
    last = initial.cloneNode();
  initial.replaceWith(sample(0), middle);
  middle.replaceWith(sample(1), last);
  await vi.advanceTimersByTimeAsync(0);
  expect(scans.at(-1)?.continuation).toBe(last);
  expect(scans.at(-1)?.feedEvents).toEqual(['vid00000001', middle, 'vid00000002', last]);
});

describe('initial hydration', () => {
  it.each(['stamp', 'unhide', 'subtype', 'grid'])(
    'discovers a late home via %s then narrows observation',
    async (mode) => {
      const home = document.querySelector('ytd-browse')!;
      const unrelated = document.createElement('div');
      document.body.append(unrelated);
      if (mode === 'stamp') home.remove();
      if (mode === 'unhide') home.setAttribute('hidden', '');
      if (mode === 'subtype') home.removeAttribute('page-subtype');
      if (mode === 'grid') grid.setAttribute('hidden', '');
      start();
      expect(messages).toEqual([]);
      await vi.advanceTimersByTimeAsync(9999);
      if (mode === 'stamp') document.body.append(home);
      if (mode === 'unhide') home.removeAttribute('hidden');
      if (mode === 'subtype') home.setAttribute('page-subtype', 'home');
      if (mode === 'grid') grid.removeAttribute('hidden');
      await vi.advanceTimersByTimeAsync(0);
      expect(messages).toEqual([ok]);
      expect(vi.getTimerCount()).toBe(0);
      const lookup = vi.spyOn(document, 'querySelector');
      unrelated.append(unknown());
      await vi.advanceTimersByTimeAsync(0);
      expect(lookup).not.toHaveBeenCalled();
      grid.remove();
      await vi.advanceTimersByTimeAsync(0);
      expect(messages).toEqual([ok, degraded('missing-grid')]);
    },
  );

  it('rechecks at expiry and grants unknown entries their own parse window', async () => {
    grid.remove();
    contents.replaceChildren(unknown());
    start();
    vi.advanceTimersByTime(9999);
    document.querySelector('ytd-browse')!.append(grid);
    vi.advanceTimersByTime(1);
    await vi.advanceTimersByTimeAsync(9999);
    expect(messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(messages).toEqual([degraded('zero-valid-parses')]);
  });

  it.each(['abort', 'locale', 'stale', 'exception'])('stops discovery on %s', async (mode) => {
    grid.remove();
    start();
    if (mode === 'abort') abort.abort();
    if (mode === 'stale') current = false;
    if (mode === 'locale') document.documentElement.lang = 'fr';
    if (mode === 'exception')
      vi.spyOn(document, 'querySelector').mockImplementationOnce(() => {
        throw Error();
      });
    document.body.append(unknown());
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    document.querySelector('ytd-browse')!.append(grid);
    await vi.advanceTimersByTimeAsync(11000);
    expect(messages).toEqual(
      mode === 'locale'
        ? [degraded('unsupported-locale')]
        : mode === 'exception'
          ? [degraded('adapter-error')]
          : [],
    );
  });
});

it('filters owned writes while keeping ordered mixed changes for one frame and logging tags only', async () => {
  const scan = vi.fn(),
    trace = vi.fn();
  startHealth({
    document,
    loadId: 'live',
    timers: window,
    isCurrent: () => true,
    signal: abort.signal,
    send: () => {},
    onScan: scan,
    trace,
  });
  const first = contents.firstElementChild!;
  setHidden(first, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(scan).toHaveBeenCalledOnce();
  const unknown = document.createElement('ytd-new-renderer');
  unknown.textContent = 'secret';
  unknown.setAttribute('id', 'secret');
  contents.append(unknown);
  await Promise.resolve();
  setHidden(first, false);
  first.classList.add('native');
  await Promise.resolve();
  unknown.append('secret');
  await vi.advanceTimersByTimeAsync(0);
  expect(scan).toHaveBeenCalledTimes(2);
  expect(scan.mock.calls[1]![0].changes).toHaveLength(3);
  expect(trace).toHaveBeenCalledWith(
    'adapter.parse',
    expect.objectContaining({ tags: ['ytd-new-renderer'] }),
  );
  expect(JSON.stringify(trace.mock.calls)).not.toContain('secret');
});

it('deduplicates parse counts across intervening events and flushes per Home load', async () => {
  const send = vi.fn(async (_message: unknown) => ({ ok: true, generation: crypto.randomUUID() }));
  const counts = { matched: 2, ignored: 1, unknown: 0 };
  for (const refresh of [false, true]) {
    const logger = startDiagnostics(refresh, abort.signal, send);
    logger.trace('adapter.parse', counts);
    await vi.advanceTimersByTimeAsync(300);
    logger.trace('dwell.start');
    logger.trace('adapter.parse', counts);
    logger.trace('adapter.parse', { ...counts, matched: 3 });
    logger.close();
  }
  const parsed = send.mock.calls
    .flatMap(
      ([message]) =>
        (message as { entries?: { event: string; details: { matched: number } }[] }).entries ?? [],
    )
    .filter((e) => e.event === 'adapter.parse');
  expect(parsed.map((e) => e.details.matched)).toEqual([2, 3, 2, 3]);
});
