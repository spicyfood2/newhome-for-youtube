// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { mountOptions } from '../../src/entrypoints/options/main';
import { DEFAULT_SETTINGS, HOUR_MS, DAY_MS } from '../../src/core/settings';
import type { PopupContext } from '../../src/platform/popup-context';

const read = {
  ok: true,
  storageFull: false,
  type: 'getSettings',
  epoch: 5,
  settings: DEFAULT_SETTINGS,
};
const regular = { tabId: 4, home: false };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
function setup() {
  const doc = new DOMParser().parseFromString(
    readFileSync('src/entrypoints/options/index.html', 'utf8'),
    'text/html',
  );
  const el = (id: string) => doc.getElementById(id)!;
  const input = (id: string) => el(id) as HTMLInputElement;
  const dialog = el('dialog') as HTMLDialogElement;
  dialog.showModal = vi.fn(() => {
    dialog.open = true;
  });
  dialog.close = vi.fn(() => {
    dialog.open = false;
  });
  const current = vi.fn<() => Promise<PopupContext>>().mockResolvedValue(regular);
  const send = vi.fn().mockResolvedValue(read);
  const refresh = mountOptions(doc, current, send);
  function change(id: string, value: string) {
    input(id).value = value;
    input(id).dispatchEvent(new Event('change'));
  }
  function submit(value: string, unit = 'hours') {
    input('custom').checked = true;
    input('amount').value = value;
    input('unit').value = unit;
    el('editor').dispatchEvent(new Event('submit', { cancelable: true }));
  }
  return { doc, el, input, dialog, current, send, refresh, change, submit };
}

it('hydrates presets, previews locally and sends only the edited field', async () => {
  const { doc, send, input, el, refresh, change } = setup();
  await refresh();
  expect(send).toHaveBeenCalledWith({ v: 1, type: 'getSettings' });
  expect(doc.querySelector('input:checked')?.parentElement?.textContent).toBe('2 days');
  expect(input('threshold').labels).toHaveLength(1);
  input('threshold').value = '4';
  input('threshold').dispatchEvent(new Event('input'));
  expect(el('count').textContent).toBe('4 passes');
  expect(send).toHaveBeenCalledTimes(1);
  send.mockResolvedValueOnce({
    ...read,
    type: 'updateSettings',
    settings: { ...DEFAULT_SETTINGS, enabled: false, threshold: 5 },
  });
  change('threshold', '5');
  await tick();
  expect(send).toHaveBeenLastCalledWith({
    v: 1,
    type: 'updateSettings',
    epoch: 5,
    patch: { threshold: 5 },
  });
  expect(input('threshold').value).toBe('5');
  for (const days of [7, 1, 30, 2]) {
    const hideDurationMs = days * DAY_MS;
    send.mockResolvedValueOnce({
      ...read,
      type: 'updateSettings',
      settings: { ...DEFAULT_SETTINGS, hideDurationMs },
    });
    doc.querySelector<HTMLInputElement>('input[value="' + days + '"]')!.click();
    await tick();
    expect(send).toHaveBeenLastCalledWith({
      v: 1,
      type: 'updateSettings',
      epoch: 5,
      patch: { hideDurationMs },
    });
  }
});
it.each([
  ['Gentle', 3, 2000, 8],
  ['Balanced', 2, 2000, 8],
  ['Aggressive', 1, 1000, 4],
] as const)(
  'saves %s atomically and derives Custom from subsequent manual edits',
  async (name, threshold, dwellMs, visibleFloor) => {
    const { refresh, el, send, change, input } = setup();
    await refresh();
    const patch = { threshold, dwellMs, visibleFloor };
    let settings = { ...DEFAULT_SETTINGS, ...patch };
    send.mockResolvedValueOnce({ ...read, type: 'updateSettings', settings });
    el(name).click();
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({ v: 1, type: 'updateSettings', epoch: 5, patch });
    expect(el(name).getAttribute('aria-pressed')).toBe('true');
    expect(el('mode').textContent).toBe(name);
    for (const [key, value] of Object.entries(patch)) expect(input(key).valueAsNumber).toBe(value);
    for (const [key, value] of [
      ['dwellMs', 1375],
      ['visibleFloor', 6],
    ] as const) {
      settings = { ...settings, [key]: value };
      send.mockResolvedValueOnce({ ...read, type: 'updateSettings', settings: { ...settings } });
      change(key, String(value));
      await tick();
      expect(send).toHaveBeenLastCalledWith({
        v: 1,
        type: 'updateSettings',
        epoch: 5,
        patch: { [key]: value },
      });
      expect(el('mode').textContent).toBe('Custom');
      expect(el(name).getAttribute('aria-pressed')).toBe('false');
    }
  },
);

it('restores all three fields if the worker only acknowledges part of a preset', async () => {
  const { refresh, el, send } = setup();
  await refresh();
  send.mockResolvedValueOnce({
    ...read,
    type: 'updateSettings',
    settings: { ...DEFAULT_SETTINGS, threshold: 1, dwellMs: 1000 },
  });
  el('Aggressive').click();
  await tick();
  expect(el('mode').textContent).toBe('Gentle');
  expect(el('retry').hidden).toBe(false);
});

it('rejects malformed durations, overflows and out-of-bounds edits locally', async () => {
  const { send, refresh, input, submit, el, change } = setup();
  await refresh();
  for (const value of [
    '',
    ' ',
    '.',
    '1x',
    '1e999',
    '-5',
    'NaN',
    'Infinity',
    '0.9999999999999999999',
    '2160.00000000000001',
    '2161',
    '0',
    '1.0000001',
  ]) {
    submit(value);
    expect(input('amount').getAttribute('aria-invalid')).toBe('true');
    expect(el('error').textContent).toContain('90 days');
  }
  submit('91', 'days');
  // Exercise the handler even if native range constraints are tampered with.
  input('threshold').min = '0';
  input('threshold').max = '10';
  input('threshold').step = 'any';
  for (const value of ['0', '6', '2.5']) change('threshold', value);
  for (const [key, low, high] of [
    ['visibleFloor', 4, 8],
    ['dwellMs', 1000, 2000],
  ] as const) {
    input(key).min = '0';
    input(key).max = '3000';
    input(key).step = 'any';
    for (const n of [low - 1, high + 1, low + 0.5]) change(key, String(n));
  }
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
});
it.each([
  ['1', 'hours', HOUR_MS],
  ['1.5', 'hours', 1.5 * HOUR_MS],
  ['90', 'days', 90 * DAY_MS],
] as const)('saves %s %s exactly once', async (value, unit, hideDurationMs) => {
  const { send, refresh, submit, input } = setup();
  await refresh();
  send.mockResolvedValueOnce({
    ...read,
    type: 'updateSettings',
    settings: { ...DEFAULT_SETTINGS, hideDurationMs },
  });
  submit(value, unit);
  submit(value, unit);
  await tick();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith({
    v: 1,
    type: 'updateSettings',
    epoch: 5,
    patch: { hideDurationMs },
  });
  expect(input('amount').value).toBe(value);
});
it.each(['resetHidden', 'deleteAll'])(
  'requires separate confirmation and binds %s to the read epoch',
  async (type) => {
    const { el, dialog, send, refresh, change } = setup();
    await refresh();
    el(type).click();
    expect(dialog.open).toBe(true);
    el('cancel').click();
    expect(dialog.open).toBe(false);
    el(type).click();
    dialog.dispatchEvent(new Event('cancel'));
    el('confirm').click();
    expect(send).toHaveBeenCalledTimes(1);
    const epoch = type === 'deleteAll' ? 6 : 5;
    send.mockResolvedValueOnce({ ok: true, type, epoch });
    el(type).click();
    el('confirm').click();
    el('confirm').click();
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({ v: 1, type, epoch: 5 });
    change('threshold', '4');
    await tick();
    expect(send).toHaveBeenLastCalledWith({
      v: 1,
      type: 'updateSettings',
      epoch,
      patch: { threshold: 4 },
    });
  },
);
it.each([
  undefined,
  { ok: false, staleEpoch: true, currentEpoch: 6 },
  { ...read, type: 'updateSettings', epoch: 6 },
  new Error('transport'),
])('restores state after %j and only retries reads', async (failure) => {
  const { send, refresh, change, input, el } = setup();
  await refresh();
  if (failure instanceof Error) send.mockRejectedValueOnce(failure);
  else send.mockResolvedValueOnce(failure);
  change('threshold', '5');
  await tick();
  expect(input('threshold').value).toBe('3');
  expect(el('retry').hidden).toBe(false);
  el('retry').click();
  await tick();
  expect(send).toHaveBeenLastCalledWith({ v: 1, type: 'getSettings' });
});
it('ignores an old save after a later read and rejects malformed data', async () => {
  const { send, refresh, change, input, el } = setup();
  await refresh();
  const delayed = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(delayed.promise);
  change('threshold', '4');
  await tick();
  send.mockResolvedValueOnce({
    ...read,
    epoch: 6,
    settings: { ...DEFAULT_SETTINGS, threshold: 5 },
  });
  await refresh();
  delayed.resolve({
    ...read,
    type: 'updateSettings',
    settings: { ...DEFAULT_SETTINGS, threshold: 4 },
  });
  await tick();
  expect(input('threshold').value).toBe('5');
  send.mockResolvedValueOnce({ ...read, settings: { ...DEFAULT_SETTINGS, threshold: 7 } });
  await refresh();
  expect((el('controls') as HTMLFieldSetElement).disabled).toBe(true);
});
it('blocks private or indeterminate reads and hides controls on a context switch', async () => {
  const { current, el, refresh, send, change } = setup();
  for (const tab of ['private', 'unavailable'] as const) {
    current.mockResolvedValueOnce(tab);
    await refresh();
    expect(el('controls').hidden).toBe(true);
    expect(send).not.toHaveBeenCalled();
  }
  await refresh();
  current.mockResolvedValueOnce(regular).mockResolvedValueOnce('private');
  change('threshold', '4');
  await tick();
  expect(el('controls').hidden).toBe(true);
  expect(el('status').textContent).toContain('Incognito');
});

it('keeps a pending custom duration while saving only a threshold change', async () => {
  const { send, input, el, refresh, change } = setup();
  await refresh();
  input('custom').click();
  input('amount').value = '12.5';
  send.mockResolvedValueOnce({
    ...read,
    type: 'updateSettings',
    settings: { ...DEFAULT_SETTINGS, threshold: 4 },
  });
  change('threshold', '4');
  await tick();
  expect(el('editor').hidden).toBe(false);
  expect(input('amount').value).toBe('12.5');
  expect(send).toHaveBeenLastCalledWith({
    v: 1,
    type: 'updateSettings',
    epoch: 5,
    patch: { threshold: 4 },
  });
});

it('keeps local recovery available after a quota failure and reports reset pressure', async () => {
  const { refresh, send, el, change } = setup();
  await refresh();
  send.mockResolvedValueOnce({ ok: false, code: 'storage_full', storageFull: true });
  change('threshold', '5');
  await tick();
  expect(el('full').hidden).toBe(false);
  expect(el('full').textContent).toContain('Delete all');
  expect((el('controls') as HTMLFieldSetElement).disabled).toBe(false);
  for (const storageFull of [true, false]) {
    send.mockResolvedValueOnce({ ok: true, type: 'resetHidden', epoch: 5, storageFull });
    el('resetHidden').click();
    el('confirm').click();
    await tick();
    expect(el('full').hidden).toBe(!storageFull);
  }
});
