// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createIndicator } from '../../src/content/indicator';

function mount() {
  const restore = vi.fn(),
    dismiss = vi.fn();
  const indicator = createIndicator(document, restore, dismiss);
  const cards = new Map(
    ['one', 'two', 'three'].map((videoId) => [
      videoId,
      {
        videoId,
        title: videoId === 'one' ? '<img src=x onerror=bad>' : videoId,
        chn: videoId === 'one' ? null : 'Channel',
        ch: null,
        watched: false,
      },
    ]),
  );
  indicator.update(cards);
  const root = document.querySelector('[data-newhome-ui]')!.shadowRoot!;
  const dialog = root.querySelector('dialog')!;
  // Exercise focus policy in jsdom. Chromium verifies the real modal and default keys.
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  const show = root.querySelector('button')!;
  show.click();
  const close = root.querySelector('header button') as HTMLButtonElement;
  const all = root.querySelector('footer button') as HTMLButtonElement;
  const rows = () => Array.from(root.querySelectorAll<HTMLButtonElement>('li button'));
  return { root, indicator, cards, dialog, show, close, all, rows, restore, dismiss };
}
afterEach(() => {
  document.body.replaceChildren();
});
it('renders labelled controls and inert local text and sends only selected IDs', () => {
  const { root, dialog, rows, all, restore } = mount();
  expect(dialog.getAttribute('aria-labelledby')).toBe(root.querySelector('h2')!.id);
  expect(root.querySelector('h2')?.textContent).toBe('This is what we removed');
  expect(dialog.textContent).toContain('<img src=x onerror=bad>');
  expect(dialog.textContent).toContain('Unknown channel');
  expect(dialog.textContent).toContain('Channel');
  expect(root.querySelector('[src],[href],img,script')).toBeNull();
  expect(root.querySelector('style')!.textContent).not.toMatch(/url\s*\(/i);
  expect(rows()[1]?.getAttribute('aria-label')).toBe('Unhide two');
  rows()[1]!.click();
  all.click();
  expect(restore.mock.calls).toEqual([[['two']], [['one', 'two', 'three']]]);
});
it('cycles Tab, returns focus on Escape or Close, and disposes an open dialog', () => {
  const { indicator, root, dialog, close, all, show } = mount();
  function key(key: string, shiftKey = false) {
    root.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }),
    );
  }
  expect(root.activeElement).toBe(close);
  key('Tab', true);
  expect(root.activeElement).toBe(all);
  key('Tab');
  expect(root.activeElement).toBe(close);
  key('Escape');
  expect(dialog.open).toBe(false);
  expect(root.activeElement).toBe(show);
  show.click();
  close.click();
  expect(root.activeElement).toBe(show);
  show.click();
  indicator.destroy();
  expect(dialog.open).toBe(false);
  expect(root.host.isConnected).toBe(false);
});
it('retains focus on adjacent rows as the list changes', () => {
  const { cards, indicator, root, rows } = mount();
  rows()[1]!.focus();
  cards.delete('two');
  indicator.update(cards);
  expect(root.activeElement?.getAttribute('aria-label')).toBe('Unhide three');
  cards.delete('three');
  indicator.update(cards);
  expect(root.activeElement).toBe(rows()[0]);
  expect(root.querySelector('[role=status]')?.textContent).toBe('1 hidden');
});
