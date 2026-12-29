// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CardInfo } from '../../src/adapter/parse-card';
import { createHider } from '../../src/content/hider';

const a = 'vid00000001',
  b = 'vid00000002';
const card = (videoId: string) => ({
  videoId,
  title: videoId,
  watched: false,
  ch: null,
  chn: null,
});
function setup() {
  const grid = document.createElement('main');
  const first = document.createElement('article');
  first.className = 'native';
  const copy = first.cloneNode() as HTMLElement;
  const continuation = document.createElement('footer');
  grid.append(first, copy, continuation);
  document.body.append(grid);
  const cards = new Map<Element, CardInfo>([
    [first, card(a)],
    [copy, card(a)],
  ]);
  const suppress = vi.fn(),
    unhide = vi.fn();
  const onFailOpen = vi.fn();
  const hider = createHider({
    document,
    timers: window,
    visibleFloor: 8,
    hiddenIds: [a, b],
    guarded: (fn) => fn(),
    onFailOpen,
    suppress,
    unhide,
  });
  const scan = () =>
    hider.reconcile({ grid, continuation, cards, feedEvents: [], confirmed: true, changes: [] });
  return { first, copy, cards, hider, suppress, unhide, scan, onFailOpen };
}
const ui = () => document.querySelector('[data-newhome-ui]')?.shadowRoot;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

it('owns only the hide class, suppresses duplicates once and cleans detached and reused nodes', () => {
  const { first, copy, cards, hider, suppress, scan } = setup();
  scan();
  scan();
  expect(first.className).toBe('native newhome-hidden');
  expect(copy.className).toBe(first.className);
  expect(suppress.mock.calls).toEqual([[[card(a)]]]);
  expect(ui()?.querySelector('aside')?.textContent).toContain('1 hidden');
  first.remove();
  cards.delete(first);
  cards.set(copy, card('other'));
  scan();
  expect(first.className).toBe('native');
  expect(copy.className).toBe('native');
  cards.set(copy, card(b));
  scan();
  expect(suppress.mock.calls).toEqual([[[card(a)]], [[card(b)]]]);
  expect(ui()?.querySelectorAll('li')).toHaveLength(2);
  hider.destroy();
  hider.destroy();
  expect(copy.className).toBe('native');
  expect(ui()).toBeUndefined();
});
it('dismissal lasts through new arrivals, exemptions immediately restore duplicates', () => {
  const { first, copy, cards, hider, scan } = setup();
  scan();
  ui()!.querySelectorAll('aside button')[1]!.dispatchEvent(new MouseEvent('click'));
  expect(ui()).toBeUndefined();
  expect(first.classList.contains('newhome-hidden')).toBe(true);
  hider.exempt(a);
  scan();
  expect([first.className, copy.className]).toEqual(['native', 'native']);
  cards.set(first, card(b));
  scan();
  expect(ui()).toBeUndefined();
  expect(first.classList.contains('newhome-hidden')).toBe(true);
  hider.destroy();
});
it('restores everything on stall without creating an exemption or hiding later arrivals', () => {
  const { first, copy, cards, scan, unhide, suppress, onFailOpen } = setup();
  scan();
  vi.advanceTimersByTime(5000);
  cards.set(first, card(b));
  scan();
  expect([first.className, copy.className]).toEqual(['native', 'native']);
  expect(ui()).toBeUndefined();
  expect(unhide).not.toHaveBeenCalled();
  expect(onFailOpen).toHaveBeenCalledOnce();
  expect(suppress).toHaveBeenCalledOnce();
});
it('a native hidden card does not count towards eight visible items', () => {
  const { first, cards, scan } = setup();
  for (let i = 0; i < 8; i++) {
    const node = document.createElement('div');
    node.hidden = i === 0;
    first.after(node);
    cards.set(node, card(String(i)));
  }
  scan();
  vi.advanceTimersByTime(5000);
  expect(first.className).toBe('native');
});

it('ignores CSS-suppressed items in the visible count and clears stale classes on cloned cards', () => {
  const { first, cards, scan } = setup();
  scan();
  const clone = first.cloneNode(true) as Element;
  first.after(clone);
  cards.set(clone, card('other'));
  for (let i = 0; i < 7; i++) {
    const node = document.createElement('article');
    first.after(node);
    node.checkVisibility = () => i !== 0;
    cards.set(node, card(String(i)));
  }
  scan();
  expect(clone.classList.contains('newhome-hidden')).toBe(false);
  vi.advanceTimersByTime(5000);
  expect(first.className).toBe('native');
});

it('drops virtualized history only on an early SPA replacement', () => {
  const { first, copy, cards, hider, scan } = setup();
  scan();
  cards.clear();
  first.remove();
  copy.remove();
  scan();
  expect(hider.hasRemoved(a)).toBe(true);
  const grid = document.createElement('main');
  const fresh = document.createElement('article');
  grid.append(fresh);
  document.body.append(grid);
  cards.set(fresh, card(b));
  hider.reconcile(
    {
      grid,
      continuation: document.createElement('footer'),
      cards,
      feedEvents: [],
      confirmed: true,
      changes: [],
    },
    true,
  );
  expect(hider.hasRemoved(a)).toBe(false);
  expect(hider.hasRemoved(b)).toBe(true);
  hider.destroy();
});
