import { afterEach, expect, it, vi } from 'vitest';
import {
  boundedLog,
  diagnosticCommand,
  isEvent,
  LOG_KEY,
  MAX_BATCH,
  MAX_LOG_BYTES,
  readLog,
  type LogEvent,
} from '../../src/core/diagnostics';
import { createFakeClock } from '../../src/core/clock';
import { createMemoryStorageBackend } from '../../src/platform/store';
import { createStorageWriter } from '../../src/platform/writer';
import { authorizeSender } from '../../src/platform/auth';
import {
  dispatchDiagnosticUi,
  dispatchUi,
  PROBE_TIMEOUT_MS,
} from '../../src/platform/popup-context';

const now = Date.parse('2026-12-27T00:00:00.000Z');
const generation = crypto.randomUUID();
const entry: LogEvent = {
  timestamp: new Date(now).toISOString(),
  source: 'content',
  event: 'adapter.parse',
  level: 'info',
  details: { matched: 1, ignored: 2, unknown: 3 },
};
const batch = { type: 'contentEvents', generation, entries: [entry] } as const;
const control = (action: 'enable' | 'clear' | 'export' | 'disable', epoch = 1) =>
  ({ type: 'diagnosticControl', action, epoch }) as const;
function setup() {
  vi.useFakeTimers();
  const clock = createFakeClock(now);
  const storage = createMemoryStorageBackend();
  const writer = createStorageWriter({ clock, storage });
  const entries = async () => (await writer.diagnostics(control('export'))).snapshot!.entries;
  return { clock, storage, writer, entries };
}
afterEach(() => vi.useRealTimers());

it('serializes only bounded ISO events from their authenticated source and filters persisted canaries', () => {
  const valid = { v: 1, ...batch };
  expect(diagnosticCommand(JSON.parse(JSON.stringify(valid)))).toEqual(batch);
  for (const bad of [
    { timestamp: 'yesterday' },
    { event: 'Cookie' },
    { source: 'popup' },
    { level: 'debug' },
    { title: 'sensitive' },
    ...[
      { account: 'sensitive' },
      { id: 'sensitive' },
      { code: 'sensitive' },
      { cookie: 'sensitive' },
      { title: 'sensitive' },
      { count: -1 },
      { ms: Infinity },
      { url: 'sensitive' },
      { unknown: { raw: 'sensitive' } },
    ].map((details) => ({ details })),
  ]) {
    const invalid = { ...entry, ...bad };
    expect(isEvent(invalid)).toBe(false);
    expect(diagnosticCommand({ ...valid, entries: [entry, invalid] })).toBeUndefined();
    expect(readLog({ version: 1, generation, entries: [invalid, entry] }).entries).toEqual([entry]);
  }
  expect(
    diagnosticCommand({ ...valid, entries: Array(MAX_BATCH + 1).fill(entry) }),
  ).toBeUndefined();
  expect(diagnosticCommand({ ...valid, type: 'popupEvents' })).toBeUndefined();
});
it('evicts oldest first at 500 entries and independently enforces the serialized byte limit', () => {
  const events = Array.from({ length: 800 }, (_, count) => ({ ...entry, details: { count } }));
  expect(boundedLog(generation, events).entries).toEqual(events.slice(-500));
  const large = events.map(({ details }) => ({
    ...entry,
    details: {
      ...details,
      id: generation,
      code: 'unsupported-locale' as const,
      ms: 2147483647,
      matched: 2147483647,
      ignored: 2147483647,
      unknown: 2147483647,
    },
  }));
  const log = boundedLog(generation, large);
  expect(log.entries.length).toBeLessThan(500);
  expect(log.entries).toEqual(large.slice(-log.entries.length));
  expect(Buffer.byteLength(JSON.stringify(log))).toBeLessThanOrEqual(MAX_LOG_BYTES);
  expect(
    Buffer.byteLength(JSON.stringify({ ...log, entries: [large[0], ...log.entries] })),
  ).toBeGreaterThan(MAX_LOG_BYTES);
});

it('blocks private content, private tabless UI and non-Options controls before storage access', async () => {
  const { writer, storage } = setup();
  const id = 'extension';
  for (const type of ['diagnosticStart', 'contentEvents'])
    expect(
      authorizeSender(
        { id, frameId: 0, origin: 'https://www.youtube.com', tab: { incognito: true } },
        type,
        id,
      ).ok,
    ).toBe(false);
  expect(
    authorizeSender({ id, url: 'chrome-extension://extension/popup.html' }, 'diagnosticControl', id)
      .ok,
  ).toBe(false);
  for (const action of ['enable', 'clear', 'export', 'disable'] as const)
    expect(
      await dispatchDiagnosticUi(writer, control(action), async () => 'private'),
    ).toMatchObject({ ok: false });
  expect(storage.snapshot()).toEqual({});
});

it('batches concurrent writes, persists across worker restarts and fences Clear logs and Delete all', async () => {
  const { writer, storage, clock, entries } = setup();
  expect((await writer.diagnostics({ type: 'diagnosticStart' })).generation).toBeNull();
  const token = (await writer.diagnostics(control('enable'))).generation!;
  const send = { type: 'contentEvents' as const, generation: token, entries: [entry] };
  const spy = vi.spyOn(storage, 'set');
  await Promise.all(Array.from({ length: 20 }, () => writer.diagnostics(send)));
  expect(await entries()).toHaveLength(21);
  expect(spy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(spy).toHaveBeenCalledTimes(1);
  const next = createStorageWriter({ storage, clock });
  expect((await next.diagnostics(control('export'))).snapshot!.entries).toHaveLength(21);
  await next.diagnostics(send);
  const renewed = await next.diagnostics(control('clear'));
  expect(renewed.generation).not.toEqual(token);
  expect((await next.diagnostics(send)).ok).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(readLog(storage.snapshot()[LOG_KEY]).entries).toEqual([]);
  const fresh = { ...send, generation: renewed.generation! };
  expect((await next.diagnostics(fresh)).ok).toBe(true);
  await next.dispatch({ v: 1, type: 'deleteAll', epoch: 1 });
  await vi.advanceTimersByTimeAsync(6000);
  const restarted = createStorageWriter({ storage, clock });
  expect((await restarted.diagnostics(control('enable'))).ok).toBe(false);
  expect((await restarted.diagnostics(fresh)).ok).toBe(false);
  expect(await restarted.diagnostics(control('export', 2))).toEqual({
    ok: true,
    generation: null,
    snapshot: { version: 1, entries: [] },
  });
  expect(storage.snapshot()[LOG_KEY]).toBeUndefined();
});

it('skips logging without headroom and reclaims diagnostic bytes before feature pruning', async () => {
  const { writer, storage, clock } = setup();
  await writer.dispatch({ type: 'getSettings', v: 1 });
  const cap = (await storage.getBytesInUse(null)) + 50;
  const tight = () => createStorageWriter({ storage, clock, softCapBytes: cap });
  expect((await tight().diagnostics(control('enable'))).ok).toBe(false);
  await writer.diagnostics(control('enable'));
  expect(storage.snapshot()[LOG_KEY]).toBeDefined();
  expect(await tight().dispatch({ type: 'getSettings', v: 1 })).toMatchObject({
    storageFull: false,
  });
  expect(storage.snapshot()[LOG_KEY]).toBeUndefined();
});
it('isolates failed diagnostic writes and records feature storage failures without raw error text', async () => {
  const { writer, storage, entries } = setup();
  const token = (await writer.diagnostics(control('enable'))).generation!;
  const set = vi.spyOn(storage, 'set');
  set.mockRejectedValueOnce(new Error('QUOTA_BYTES'));
  await writer.diagnostics({ ...batch, generation: token, entries: [entry] });
  await vi.advanceTimersByTimeAsync(5000);
  expect(set).toHaveBeenCalledTimes(1);
  expect(storage.snapshot().meta).toMatchObject({ storageFull: false });
  set.mockRejectedValueOnce(new Error('secret-cookie'));
  await expect(
    writer.dispatch({ type: 'getLoadSnapshot', v: 1, loadId: 'home' }),
  ).rejects.toThrow();
  expect(await entries()).toContainEqual(
    expect.objectContaining({ event: 'storage.error', details: { code: 'failed' } }),
  );
  expect(JSON.stringify(await entries())).not.toContain('secret-cookie');
});

it('correlates probe outcomes, ignores a late answer and preserves per-load health', async () => {
  const { writer, entries } = setup();
  await writer.diagnostics(control('enable'));
  const run = (probe: () => Promise<unknown>) =>
    dispatchUi(writer, { type: 'getStats', v: 1 }, async () => ({ tabId: 4, home: true }), probe);
  await run(async () => ({ loadId: 'live', status: 'ok' }));
  await writer.dispatch({ v: 1, type: 'health', loadId: 'live', status: 'ok' }, 4);
  await run(async () => ({ loadId: 'other', status: 'pending' }));
  await run(async () => null);
  await run(async () => {
    throw new Error('secret');
  });
  let finish!: (id: string) => void;
  const result = run(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
  expect(await result).toMatchObject({ tabHealth: null });
  finish('live');
  expect(await run(async () => ({ loadId: 'live', status: 'ok' }))).toMatchObject({
    tabHealth: { status: 'ok' },
  });
  expect(
    (await entries()).filter((e) => e.event === 'HOME_PROBE').map((e) => e.details.code),
  ).toEqual(['ok', 'ok', 'invalid-reply', 'rejected', 'timeout', 'ok']);
});

it('limits sanitized tags to positive unknown parse counts on ingress and export', () => {
  const tagged = { ...entry, details: { ...entry.details, tags: ['ytd-future-card'] } };
  expect(isEvent(tagged)).toBe(true);
  for (const tags of [
    ['<img>'],
    ['a'.repeat(49)],
    ['https://example.org'],
    Array(5).fill('x'),
    ['a b'],
    [],
  ]) {
    const bad = { ...tagged, details: { ...tagged.details, tags } };
    expect(isEvent(bad)).toBe(false);
    expect(readLog({ version: 1, generation, entries: [bad] }).entries).toEqual([]);
  }
  expect(isEvent({ ...tagged, event: 'hide' })).toBe(false);
  expect(isEvent({ ...tagged, details: { ...tagged.details, unknown: 0 } })).toBe(false);
});
