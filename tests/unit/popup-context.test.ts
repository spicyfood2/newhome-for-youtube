import { it, expect, vi } from 'vitest';
import { classifyTab, dispatchUi, type PopupContext } from '../../src/platform/popup-context';
import { createStorageWriter } from '../../src/platform/writer';
import { createMemoryStorageBackend } from '../../src/platform/store';
import { createFakeClock } from '../../src/core/clock';

const read = { v: 1, type: 'getStats' } as const;
const home = classifyTab({ id: 3, incognito: false, url: 'https://www.youtube.com/?bp=1' });
function setup() {
  const storage = createMemoryStorageBackend();
  const writer = createStorageWriter({ clock: createFakeClock(123), storage });
  const dispatch = vi.spyOn(writer, 'dispatch');
  const current = vi.fn<() => Promise<PopupContext>>().mockResolvedValue(home);
  const probe = vi.fn().mockResolvedValue({ loadId: 'live', status: 'ok' });
  return { writer, dispatch, current, probe };
}

it('uses the verified top-frame load, with no fallback on navigation or probe failure', async () => {
  const { writer, current, probe } = setup();
  await writer.dispatch({ v: 1, type: 'health', loadId: 'live', status: 'ok' }, 3);
  await writer.dispatch({ v: 1, type: 'health', loadId: 'other', status: 'degraded' }, 4);
  const run = () => dispatchUi(writer, read, current, probe);
  expect(await run()).toMatchObject({ tabId: 3, tabHealth: { status: 'ok' } });
  expect(probe).toHaveBeenCalledWith(3);
  for (const load of ['other', 'bad id', null, {}]) {
    probe.mockResolvedValueOnce(load);
    expect(await run()).toMatchObject({ tabHealth: null });
  }
  probe.mockRejectedValueOnce(new Error('no receiver'));
  expect(await run()).toMatchObject({ tabHealth: null });
  current.mockResolvedValueOnce(home).mockResolvedValueOnce({ tabId: 4, home: true });
  expect(await run()).toMatchObject({ ok: false, code: 'context_changed' });
});

it.each([
  'https://www.youtube.com/watch?v=123',
  'https://www.youtube.com.evil.test/',
  'http://www.youtube.com/',
  'https://example.com/',
  'bad url',
  undefined,
])('does not probe %s', async (url) => {
  const { writer, probe } = setup();
  const tab = classifyTab({ id: 3, incognito: false, url });
  expect(await dispatchUi(writer, read, async () => tab, probe)).toMatchObject({
    tabHealth: null,
  });
  expect(probe).not.toHaveBeenCalled();
});
it('blocks private and indeterminate contexts before reads, probes or patches', async () => {
  const { writer, dispatch, probe } = setup();
  for (const tab of [classifyTab({ id: 3, incognito: true }), classifyTab(undefined)]) {
    const current = async () => tab;
    expect(await dispatchUi(writer, read, current, probe)).toMatchObject({ ok: false });
    expect(
      await dispatchUi(writer, { v: 1, type: 'getRemoved', offset: 0 }, current),
    ).toMatchObject({ ok: false });
    expect(
      await dispatchUi(
        writer,
        { v: 1, type: 'unhide', epoch: 1, videoId: 'aaaaaaaaaaa', hiddenAt: 123 },
        current,
      ),
    ).toMatchObject({ ok: false });
    expect(
      await dispatchUi(
        writer,
        { v: 1, type: 'updateSettings', epoch: 1, patch: { enabled: false } },
        current,
        probe,
      ),
    ).toMatchObject({ ok: false });
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
});

it('checks tabless Options requests without probing the homepage', async () => {
  const { writer, dispatch, probe, current } = setup();
  for (const request of [
    { v: 1, type: 'getSettings' },
    { v: 1, type: 'resetHidden', epoch: 1 },
    { v: 1, type: 'deleteAll', epoch: 1 },
  ] as const) {
    for (const denied of ['private', 'unavailable'] as const) {
      dispatch.mockClear();
      expect(await dispatchUi(writer, request, async () => denied, probe)).toMatchObject({
        ok: false,
      });
      expect(dispatch).not.toHaveBeenCalled();
    }
    expect(await dispatchUi(writer, request, current, probe)).toMatchObject({
      ok: true,
      type: request.type,
    });
  }
  expect(probe).not.toHaveBeenCalled();
});

it('accepts query rewrites only with a matching second live load and never trusts a stale result', async () => {
  const { writer, current, probe } = setup();
  const changed = classifyTab({ id: 3, incognito: false, url: 'https://www.youtube.com/?new' });
  current.mockResolvedValueOnce(home).mockResolvedValueOnce(changed);
  expect(await dispatchUi(writer, read, current, probe)).toMatchObject({
    tabHealth: { status: 'ok' },
  });
  current.mockResolvedValueOnce(home).mockResolvedValueOnce(changed);
  probe.mockResolvedValueOnce({ loadId: 'stale', status: 'ok' });
  expect(await dispatchUi(writer, read, current, probe)).toMatchObject({ code: 'context_changed' });
});
