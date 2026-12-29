// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { it, expect, vi } from 'vitest';
import { mountPopup } from '../../src/entrypoints/popup/main';
import { DEFAULT_SETTINGS } from '../../src/core/settings';
import type { PopupContext } from '../../src/platform/popup-context';

const result = {
  ok: true,
  type: 'getStats',
  removedCount: 1,
  epoch: 1,
  tabId: 2,
  tabHealth: { loadId: 'home', status: 'ok', updatedAt: 1 },
  settings: DEFAULT_SETTINGS,
  storageFull: false,
  stats: {
    hidden7d: 2,
    fresh7d: 1 / 3,
    freshLatest: null,
    pushy: [{ key: '@channel', name: '<img src=x onerror=bad>', impressions: 7 }],
  },
};
const home = { tabId: 2, home: true, url: 'https://www.youtube.com/' };
function setup() {
  const html = readFileSync('src/entrypoints/popup/index.html', 'utf8');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const current = vi.fn<() => Promise<PopupContext>>().mockResolvedValue(home);
  const send = vi.fn().mockResolvedValue(result);
  const refresh = mountPopup(doc, current, send);
  const el = (id: string) => doc.getElementById(id)!;
  const master = el('enabled') as HTMLInputElement;
  const shield = el('shieldEnabled') as HTMLInputElement;
  return { doc, el, master, shield, current, send, refresh };
}
it('opens Settings only in a regular context and handles a rejected tab open', async () => {
  const { el, current, refresh } = setup();
  const openOptionsPage = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('chrome', { runtime: { openOptionsPage } });
  try {
    await refresh();
    expect(el('settings').hidden).toBe(false);
    el('settings').click();
    await vi.waitFor(() => expect(openOptionsPage).toHaveBeenCalledOnce());
    openOptionsPage.mockRejectedValueOnce(new Error());
    el('settings').click();
    await vi.waitFor(() => expect(el('notice').textContent).toContain('open Settings'));
    current.mockResolvedValue('private');
    el('settings').click();
    await refresh();
    expect(el('settings').hidden).toBe(true);
    expect(openOptionsPage).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['', 'aaaaaaaaaaa'])(
  'shows a readable fallback and neutral status for a legacy title "%s"',
  async (title) => {
    const { send, doc, refresh, el } = setup();
    await refresh();
    send.mockResolvedValueOnce({
      ok: true,
      type: 'getRemoved',
      epoch: 1,
      total: 1,
      offset: 0,
      rows: [{ title, videoId: 'aaaaaaaaaaa', channel: null, hiddenAt: 456, state: null }],
    });
    el('removed').click();
    await vi.waitFor(() =>
      expect(doc.querySelector('#videos strong')?.textContent).toBe('Previously hidden video'),
    );
    expect(doc.querySelector('#videos small')?.textContent).toBe('aaaaaaaaaaa');
    expect(doc.querySelector('#videos .timing')?.textContent).toBe('Removed');
    expect(doc.querySelector('#videos button')?.getAttribute('aria-label')).toBe(
      'Unhide Previously hidden video aaaaaaaaaaa',
    );
  },
);

it('renders hostile titles literally, rejects invalid IDs and safely retries Unhide', async () => {
  const { send, doc, refresh, el } = setup();
  const title = '<img src=x onerror=bad>';
  const row = { title, videoId: 'aaaaaaaaaaa', channel: null, hiddenAt: 456 };
  const page = { ok: true, type: 'getRemoved', epoch: 1, total: 1, offset: 0, rows: [row] };
  await refresh();
  send.mockResolvedValueOnce({ ...page, rows: [{ ...row, videoId: 'https://evil.test' }] });
  el('removed').click();
  await vi.waitFor(() => expect(el('retry-list').hidden).toBe(false));
  expect(doc.querySelector('img')).toBeNull();
  send.mockResolvedValueOnce(page);
  el('retry-list').click();
  await vi.waitFor(() => expect(el('videos').textContent).toContain(title));
  const images = doc.querySelectorAll('img');
  expect(images).toHaveLength(1);
  expect(images[0]!.src).toBe('https://i.ytimg.com/vi/aaaaaaaaaaa/mqdefault.jpg');
  send.mockResolvedValueOnce({ ok: false, code: 'storage_full', storageFull: true });
  doc.querySelector<HTMLButtonElement>('li button')!.click();
  await vi.waitFor(() => expect(el('feedback').textContent).toContain('Storage full'));
  expect(send).toHaveBeenLastCalledWith({
    v: 1,
    type: 'unhide',
    videoId: row.videoId,
    epoch: 1,
    hiddenAt: 456,
  });
  el('overview').click();
  expect(doc.querySelector('img')).toBeNull();
});

it('ignores late replies after leaving Removed and returns focus to its switcher on the last Unhide', async () => {
  const { send, doc, refresh, el } = setup();
  const row = { title: 'Last', videoId: 'aaaaaaaaaaa', channel: null, hiddenAt: 456 };
  const page = { ok: true, type: 'getRemoved', epoch: 1, total: 1, offset: 0, rows: [row] };
  await refresh();
  let resolve!: (result: unknown) => void;
  send.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  el('removed').click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  el('overview').click();
  resolve(page);
  await new Promise((done) => setTimeout(done, 0));
  expect(doc.querySelector('img')).toBeNull();
  send
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ok: true, type: 'unhide', epoch: 1 })
    .mockResolvedValueOnce({ ...page, total: 0, rows: [] });
  el('removed').click();
  await vi.waitFor(() => expect(el('videos').textContent).toContain('Last'));
  const focus = vi.spyOn(el('removed'), 'focus');
  doc.querySelector<HTMLButtonElement>('li button')!.click();
  await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
  expect(el('removed').textContent).toBe('Removed (0)');
  expect(el('feedback').textContent).toContain('No hidden videos');
});

it('renders labelled native controls, ratios, and hostile names literally', async () => {
  const { el, doc, master, shield, refresh } = setup();
  await refresh();
  expect(el('status').textContent).toBe('Active');
  expect(el('week').textContent).toBe('33%');
  expect(el('latest').textContent).toBe('—');
  expect(el('channels').textContent).toContain('<img src=x onerror=bad>');
  expect(doc.querySelector('img')).toBeNull();
  for (const input of [master, shield]) {
    expect(input.type).toBe('checkbox');
    expect(input.labels).toHaveLength(1);
    expect(input.disabled).toBe(false);
    expect(input.tabIndex).toBe(0);
  }
});
it('separates storage warnings, paused and degraded statuses, and refuses health off home', async () => {
  const { el, send, current, refresh } = setup();
  const broken = {
    ...result,
    storageFull: true,
    tabHealth: { ...result.tabHealth, status: 'degraded' },
  };
  send.mockResolvedValue(broken);
  await refresh();
  expect(el('status').textContent).toBe('Degraded');
  expect(el('notice').textContent).toContain('standing down');
  expect(el('full').hidden).toBe(false);
  current.mockResolvedValue({ ...home, home: false, url: undefined });
  await refresh();
  expect(el('status').textContent).toBe('YouTube homepage only');
  expect(el('notice').textContent).toBe('');
  current.mockResolvedValue(home);
  send.mockResolvedValueOnce({ ...result, tabHealth: null });
  await refresh();
  expect(el('status').textContent).toBe('Health unavailable');
  send.mockResolvedValueOnce({ ...broken, settings: { ...DEFAULT_SETTINGS, enabled: false } });
  await refresh();
  expect(el('status').textContent).toBe('Paused');
});
it('serializes saves and renders only acknowledged settings', async () => {
  const { master, shield, el, send, refresh } = setup();
  await refresh();
  const deferred = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(deferred.promise);
  master.click();
  shield.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenLastCalledWith({
    v: 1,
    type: 'updateSettings',
    epoch: 1,
    patch: { enabled: false },
  });
  expect(master.checked).toBe(true);
  expect(shield.checked).toBe(true);
  deferred.resolve({
    ok: true,
    type: 'updateSettings',
    epoch: 1,
    settings: { ...DEFAULT_SETTINGS, enabled: false },
  });
  await vi.waitFor(() => expect(master.checked).toBe(false));
  expect(el('status').textContent).toBe('Paused');
});
it.each([
  undefined,
  { ok: false, staleEpoch: true },
  { ok: false, code: 'internal_error' },
  { ok: true, type: 'updateSettings' },
  new Error('transport'),
])('restores confirmed controls and retries by reading after %j', async (failure) => {
  const { shield, send, el, refresh } = setup();
  await refresh();
  if (failure instanceof Error) send.mockRejectedValueOnce(failure);
  else send.mockResolvedValueOnce(failure);
  shield.click();
  await vi.waitFor(() => expect(el('retry').hidden).toBe(false));
  expect(shield.checked).toBe(true);
  expect(el('notice').textContent).toContain('confirm');
  el('retry').click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  expect(send).toHaveBeenLastCalledWith({ v: 1, type: 'getStats' });
});
it('discards a delayed reply when a later refresh has already completed', async () => {
  const { send, el, refresh } = setup();
  const deferred = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(deferred.promise);
  const slow = refresh();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  await refresh();
  deferred.resolve({ ...result, stats: { ...result.stats, hidden7d: 999 } });
  await slow;
  expect(el('hidden').textContent).toBe('2');
});
it('blocks reads in private contexts and clears stale content on tab switch mid-save', async () => {
  const { current, send, el, master, refresh } = setup();
  current.mockResolvedValueOnce('private');
  await refresh();
  expect(send).not.toHaveBeenCalled();
  expect(el('details').hidden).toBe(true);
  await refresh();
  current.mockResolvedValueOnce(home).mockResolvedValueOnce('private');
  master.click();
  await vi.waitFor(() => expect(el('details').hidden).toBe(true));
  expect(el('channels').childElementCount).toBe(0);
  expect(el('status').textContent).toContain('Incognito');
});
it('rejects a mismatched or invalid read without a false Active status', async () => {
  const { send, el, refresh } = setup();
  for (const reply of [null, { ...result, tabId: 3 }, { ...result, stats: {} }]) {
    send.mockResolvedValueOnce(reply);
    await refresh();
    expect(el('details').hidden).toBe(true);
    expect(el('status').textContent).toBe('Unavailable');
    expect(el('retry').hidden).toBe(false);
  }
});

it('requires a fresh read after a mismatched epoch and ignores a superseded save', async () => {
  const { send, master, shield, refresh, el } = setup();
  await refresh();
  const stale = {
    ...result,
    epoch: 2,
    type: 'updateSettings',
    settings: { ...DEFAULT_SETTINGS, enabled: false },
  };
  send.mockResolvedValueOnce(stale);
  master.click();
  await vi.waitFor(() => expect(el('retry').hidden).toBe(false));
  expect(master.checked).toBe(true);
  shield.click();
  expect(send).toHaveBeenCalledTimes(2);
  send.mockResolvedValueOnce({ ...result, epoch: 2 });
  await refresh();
  const slow = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(slow.promise);
  master.click();
  await vi.waitFor(() =>
    expect(send).toHaveBeenLastCalledWith({
      v: 1,
      type: 'updateSettings',
      epoch: 2,
      patch: { enabled: false },
    }),
  );
  send.mockResolvedValueOnce({ ...result, epoch: 3 });
  await refresh();
  slow.resolve(stale);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(master.checked).toBe(true);
});

it('offers Options instead of reporting active hiding on full storage', async () => {
  const { el, send, refresh } = setup();
  send.mockResolvedValueOnce({ ...result, storageFull: true });
  await refresh();
  expect(el('full').hidden).toBe(false);
  expect(el('status').textContent).toBe('Storage Full');
  expect(el('recover').textContent).toContain('Options');
});

it('retries pending and shows a load-specific pause with Shield still enabled', async () => {
  vi.useFakeTimers();
  try {
    const { send, refresh, el, shield } = setup();
    send
      .mockResolvedValueOnce({ ...result, tabHealth: { ...result.tabHealth, status: 'pending' } })
      .mockResolvedValueOnce({
        ...result,
        tabHealth: { ...result.tabHealth, status: 'paused', reason: 'stall' },
      });
    await refresh();
    expect(el('status').textContent).toBe('Loading…');
    await vi.advanceTimersByTimeAsync(500);
    expect(el('status').textContent).toBe('Hiding paused for this load');
    expect(shield.checked).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
