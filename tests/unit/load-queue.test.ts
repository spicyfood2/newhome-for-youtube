import { describe, expect, it, vi } from 'vitest';
import { createLoadQueue, type LoadMessage } from '../../src/content/load-queue';
import { createFakeClock } from '../../src/core/clock';
import { validateMessage } from '../../src/platform/messages';
import { createMemoryStorageBackend } from '../../src/platform/store';
import { createStorageWriter, type WriterResponse } from '../../src/platform/writer';

const id = (i: number) => 'vid' + String(i).padStart(8, '0');
const card = (i: number) => ({ videoId: id(i), ch: '@name', chn: 'Name', title: 'local only' });
const snapshot = {
  ok: true,
  type: 'getLoadSnapshot',
  enabled: true,
  epoch: 3,
  shieldEnabled: true,
  hideDurationMs: 1,
  dwellMs: 2000,
  visibleFloor: 8,
  storageFull: false,
  hiddenIds: [],
} as const;
const served = { ok: true, type: 'served', deduped: true, fresh: 0, served: 0 } as const;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred() {
  let resolve!: (value: WriterResponse) => void;
  const promise = new Promise<WriterResponse>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
async function ack(msg: LoadMessage): Promise<WriterResponse> {
  switch (msg.type) {
    case 'getLoadSnapshot':
      return { ...snapshot, hiddenIds: [] };
    case 'served':
      return served;
    case 'suppressed':
    case 'exempt':
      return { ok: true, type: msg.type, deduped: false };
    case 'impressions':
      return { ok: true, type: msg.type, deduped: false, applied: msg.items.length };
  }
}
function setup(send = ack) {
  const log: LoadMessage[] = [];
  const onStop = vi.fn();
  const onEnabled = vi.fn();
  const clock = createFakeClock(0);
  const queue = createLoadQueue({
    clock,
    loadId: 'load',
    isCurrent: () => true,
    onStop,
    onEnabled,
    send: (msg) => {
      log.push(msg);
      return send(msg);
    },
  });
  return { queue, log, onStop, onEnabled, clock };
}

describe('per-load queue', () => {
  it.each([{ dwellMs: 0 }, { visibleFloor: 1 }, { dwellMs: 1050.5 }])(
    'fails open for malformed tuning %o',
    async (invalid) => {
      const { queue, onEnabled, onStop, log } = setup(async () => ({
        ...snapshot,
        ...invalid,
        hiddenIds: [],
      }));
      queue.start([id(1)]);
      await settle();
      expect(onStop).toHaveBeenCalledWith('failure');
      expect(onEnabled).not.toHaveBeenCalled();
      expect(log).toHaveLength(1);
    },
  );
  it('freezes one initial set, holds early actions and lifecycle flushes behind both acknowledgements', async () => {
    const first = deferred(),
      second = deferred(),
      third = deferred();
    const { queue, log, onEnabled } = setup((msg) => {
      if (msg.type === 'getLoadSnapshot') return first.promise;
      if (msg.type === 'served') return second.promise;
      if (msg.type === 'exempt') return third.promise;
      return ack(msg);
    });
    queue.start([id(1), id(1), id(2)]);
    queue.start([id(5)]);
    queue.exempt(card(1), 'click');
    queue.impression(card(2));
    queue.flush();
    expect(log).toHaveLength(1);
    expect(onEnabled).not.toHaveBeenCalled();
    first.resolve({ ...snapshot, hiddenIds: [] });
    await settle();
    expect(onEnabled).toHaveBeenCalledOnce();
    expect(log).toHaveLength(2);
    expect(log[1]).toMatchObject({ type: 'served', epoch: 3, seq: 0, videoIds: [id(1), id(2)] });
    queue.periodic();
    expect(log).toHaveLength(2);
    second.resolve(served);
    await settle();
    expect(log).toHaveLength(3);
    third.resolve({ ok: true, type: 'exempt', deduped: false });
    await settle();
    expect(log.slice(2)).toMatchObject([
      { type: 'exempt', seq: 1, reason: 'click' },
      { type: 'impressions', seq: 2, items: [{ videoId: id(2) }] },
    ]);
    expect(log.every((msg) => validateMessage(msg).ok)).toBe(true);
    expect(JSON.stringify(log.filter((m) => m.type !== 'impressions'))).not.toContain('local only');
    expect(log.at(-1)).toMatchObject({ items: [{ title: 'local only' }] });
  });

  it('caps served at 200 and sends at most 100 per periodic tick, with no empty writes', async () => {
    const { queue, log, clock } = setup();
    const ids = Array.from({ length: 205 }, (_, i) => id(i));
    queue.start(ids);
    await settle();
    expect(log[1]).toMatchObject({ videoIds: ids.slice(0, 200) });
    ids.forEach((_, i) => queue.impression(card(i)));
    queue.periodic();
    await settle();
    clock.advance(4999);
    expect(queue.periodic()).toBe(1);
    expect(log).toHaveLength(3);
    clock.advance(1);
    queue.periodic();
    await settle();
    queue.flush();
    await settle();
    queue.flush();
    expect(log.flatMap((m) => (m.type === 'impressions' ? [m.items.length] : []))).toEqual([
      100, 100, 5,
    ]);
    expect(log.every((msg) => validateMessage(msg).ok)).toBe(true);
  });

  it('drains multiple bounded batches on pagehide and drops pending exemptions before dispatch', async () => {
    const { queue, log } = setup();
    queue.start([]);
    await settle();
    expect(log[1]).toMatchObject({ videoIds: [] });
    for (let i = 0; i < 102; i++) queue.impression(card(i));
    queue.flush();
    queue.exempt(card(100), 'watched');
    await settle();
    expect(log.slice(2)).toMatchObject([
      { seq: 1, type: 'impressions' },
      { seq: 2, type: 'exempt', videoId: id(100) },
      { seq: 3, type: 'impressions', items: [{ videoId: id(101) }] },
    ]);
  });

  it.each([
    'disabled',
    'staleEpoch',
    'missing_receipt',
    'served_required',
    'wrong reply',
    'transport',
  ])('stops on %s without leaking queued traffic', async (failure) => {
    const { queue, log, onStop } = setup(async (msg) => {
      if (failure === 'disabled') return { ...snapshot, enabled: false, hiddenIds: [] };
      if (msg.type === 'getLoadSnapshot') return ack(msg);
      if (failure === 'transport') throw new Error('asleep');
      if (failure === 'wrong reply') return { ok: true, type: 'health' };
      if (failure === 'staleEpoch') return { ok: false, staleEpoch: true, currentEpoch: 4 };
      return { ok: false, code: failure, error: 'rejected' };
    });
    queue.start([]);
    queue.exempt(card(1), 'click');
    await settle();
    queue.flush();
    expect(onStop).toHaveBeenCalledOnce();
    expect(log.map((m) => m.type)).toEqual([
      'getLoadSnapshot',
      ...(failure === 'disabled'
        ? []
        : failure === 'transport'
          ? ['served', 'served']
          : ['served']),
    ]);
  });

  it('drops only an exhausted data batch and never reuses its sequence', async () => {
    const { queue, log } = setup(async (msg) => {
      if (msg.type === 'impressions') throw new Error('port lost');
      return ack(msg);
    });
    queue.start([]);
    await settle();
    queue.impression(card(1));
    queue.flush();
    queue.exempt(card(2), 'click');
    await settle();
    expect(log[2]).toEqual(log[3]);
    expect(log[4]).toMatchObject({ type: 'exempt', seq: 2 });
  });

  it('drains after a late served ack without bypassing it', async () => {
    const delayed = deferred();
    const { queue, log } = setup((msg) => (msg.type === 'served' ? delayed.promise : ack(msg)));
    queue.start([]);
    await settle();
    queue.impression(card(1));
    queue.exit();
    expect(log).toHaveLength(2);
    delayed.resolve(served);
    await settle();
    expect(log[2]).toMatchObject({ type: 'impressions', seq: 1, items: [card(1)] });
  });

  it('marks snapshot retries and replays identical batches after real writes and worker restarts, then honors a cross-load exemption', async () => {
    const clock = createFakeClock(100);
    const storage = createMemoryStorageBackend();
    let writer = createStorageWriter({ storage, clock });
    const { queue, log } = setup(async (msg) => {
      const result = await writer.dispatch(msg);
      if (log.length % 2 === 1) {
        writer = createStorageWriter({ storage, clock });
        throw new Error('reply lost');
      }
      return result;
    });
    queue.start([id(1)]);
    await settle();
    queue.impression(card(1));
    queue.flush();
    await settle();
    expect(storage.snapshot()['v:' + id(1)]).toMatchObject({ n: 1, c: 1 });
    queue.exempt(card(1), 'click');
    await settle();
    expect(log).toHaveLength(8);
    expect(log[1]).toEqual({ ...log[0], retry: true });
    for (let i = 2; i < 8; i += 2) expect(log[i]).toEqual(log[i + 1]);
    const other = { v: 1, loadId: 'other', epoch: 1 } as const;
    await writer.dispatch({ ...other, type: 'getLoadSnapshot' });
    await writer.dispatch({ ...other, type: 'served', seq: 0, videoIds: [] });
    expect(
      await writer.dispatch({ ...other, type: 'impressions', seq: 1, items: [card(1)] }),
    ).toMatchObject({ ok: true, applied: 0 });
    expect(storage.snapshot()['v:' + id(1)]).toMatchObject({ n: 1, c: 0 });
    expect(storage.snapshot().exemptIndex).toEqual({ [id(1)]: 'c' });
  });
});

it('orders actual suppressions behind served, bounds 101 IDs, removes pending impressions and retries identically', async () => {
  const ids = Array.from({ length: 101 }, (_, i) => id(i));
  const gate = deferred();
  let lost = true;
  const { queue, onEnabled, log } = setup(async (msg) => {
    if (msg.type === 'getLoadSnapshot') return { ...snapshot, hiddenIds: ids };
    if (msg.type === 'served') return gate.promise;
    if (msg.type === 'suppressed' && lost) {
      lost = false;
      throw new Error('lost ack');
    }
    return ack(msg);
  });
  queue.start(ids);
  await settle();
  expect(onEnabled).toHaveBeenCalledWith({ ...snapshot, hiddenIds: ids });
  queue.impression(card(2));
  queue.suppress([...ids, id(0)].map((videoId) => ({ videoId, title: 'Name ' + videoId })));
  queue.flush();
  expect(log).toHaveLength(2);
  gate.resolve(served);
  await settle();
  expect(log[2]).toEqual(log[3]);
  expect(log.slice(3)).toMatchObject([
    { type: 'suppressed', seq: 1, videoIds: ids.slice(0, 100) },
    { type: 'suppressed', seq: 2, videoIds: [id(100)], titles: ['Name ' + id(100)] },
  ]);
  expect(log.every((m) => validateMessage(m).ok)).toBe(true);
});
it('fails open on partial Unhide all rejection and sends no further actions', async () => {
  const { queue, onStop, log } = setup(async (msg) =>
    msg.type === 'exempt' && msg.seq === 2
      ? { ok: false, code: 'storage_full', storageFull: true, error: 'full' }
      : ack(msg),
  );
  queue.start([]);
  for (let i = 0; i < 3; i++) queue.exempt(card(i), 'unhide');
  await settle();
  expect(log.slice(2)).toMatchObject([
    { seq: 1, reason: 'unhide' },
    { seq: 2, reason: 'unhide' },
  ]);
  expect(onStop).toHaveBeenCalledOnce();
  expect(JSON.stringify(log)).not.toContain('local only');
});

it('propagates the Shield setting and only releases the exemption after served, dropping pending dwell', async () => {
  const gate = deferred();
  const { queue, onEnabled, log } = setup(async (msg) =>
    msg.type === 'served' ? gate.promise : ack(msg),
  );
  queue.start([id(1)]);
  await settle();
  expect(onEnabled).toHaveBeenCalledWith(snapshot);
  queue.impression(card(1));
  queue.exempt(card(1), 'shield');
  queue.flush();
  expect(log.map((m) => m.type)).toEqual(['getLoadSnapshot', 'served']);
  gate.resolve(served);
  await settle();
  expect(log.slice(2)).toMatchObject([
    { type: 'exempt', reason: 'shield', seq: 1, videoId: id(1) },
  ]);
});

it.each(['getLoadSnapshot', 'served', 'impressions'])(
  'never rebinds an ambiguous %s retry after deletion',
  async (type) => {
    const clock = createFakeClock(200);
    const storage = createMemoryStorageBackend();
    let writer = createStorageWriter({ storage, clock });
    let lost = false;
    const { queue, log, onStop } = setup(async (msg) => {
      const response = await writer.dispatch(msg);
      if (msg.type === type && !lost) {
        lost = true;
        await writer.dispatch({ v: 1, type: 'deleteAll', epoch: 1 });
        writer = createStorageWriter({ clock, storage });
        throw new Error('reply lost');
      }
      return response;
    });
    queue.start([id(1)]);
    queue.impression(card(1));
    queue.flush();
    await settle();
    expect(onStop).toHaveBeenCalledOnce();
    expect(log.at(-1)).toMatchObject(
      type === 'getLoadSnapshot' ? { type, retry: true } : { type, epoch: 1 },
    );
    expect(storage.snapshot()).toMatchObject({
      receipts: {},
      meta: { epoch: 2 },
      'stats:days': {},
    });
    expect(storage.snapshot()['v:' + id(1)]).toBeUndefined();
  },
);

it.each(['getLoadSnapshot', 'served', 'impressions'])(
  'stops on a committed full %s reply without retry',
  async (type) => {
    const { queue, log, onEnabled, onStop } = setup(async (msg) =>
      msg.type === type ? { ...(await ack(msg)), storageFull: true } : ack(msg),
    );
    queue.start([id(1)]);
    await settle();
    queue.impression(card(1));
    queue.flush();
    await settle();
    queue.exempt(card(2), 'click');
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onEnabled).toHaveBeenCalledTimes(type === 'getLoadSnapshot' ? 0 : 1);
    expect(log.at(-1)?.type).toBe(type);
  },
);

it('bounds backend writes across a 100-card load, suppressions, dwell, actions, idle and replay', async () => {
  const hiddenIds = Array.from({ length: 20 }, (_, i) => id(5 * (i + 1)));
  const storage = createMemoryStorageBackend({
    initial: {
      hiddenIndex: Object.fromEntries(hiddenIds.map((key) => [key, 0])),
      ...Object.fromEntries(
        hiddenIds.map((key) => [
          'v:' + key,
          { c: 3, n: 3, hc: null, l: 0, f: 0, ch: null, chn: null },
        ]),
      ),
    },
  });
  const { queue, log, clock } = setup((msg) => writer.dispatch(msg));
  const writer = createStorageWriter({ storage, clock });
  await writer.dispatch({ v: 1, type: 'getSettings' });
  const set = vi.spyOn(storage, 'set');
  const remove = vi.spyOn(storage, 'remove');
  queue.start(Array.from({ length: 50 }, (_, i) => id(i + 1)));
  queue.suppress(hiddenIds.slice(0, 10).map((videoId) => ({ videoId, title: 'Name ' + videoId })));
  await settle();
  expect(set).toHaveBeenCalledTimes(3);
  queue.exempt(card(1), 'click');
  queue.exempt(card(2), 'watched');
  await settle();
  expect(set).toHaveBeenCalledTimes(5);
  for (let i = 3; i <= 50; i++) if (i % 5) queue.impression(card(i));
  clock.advance(5000);
  queue.periodic();
  await settle();
  expect(set).toHaveBeenCalledTimes(6);
  for (const first of [10, 15]) {
    queue.suppress(
      hiddenIds.slice(first, first + 5).map((videoId) => ({ videoId, title: 'Name ' + videoId })),
    );
    await settle();
  }
  for (let i = 51; i <= 100; i++) if (i % 5) queue.impression(card(i));
  clock.advance(4999);
  expect(queue.periodic()).toBe(1);
  await settle();
  expect(set).toHaveBeenCalledTimes(8);
  clock.advance(1);
  queue.periodic();
  await settle();
  expect(set).toHaveBeenCalledTimes(9);
  clock.advance(5000);
  queue.periodic();
  await settle();
  expect(await writer.dispatch(log.at(-1)!)).toMatchObject({ deduped: true });
  expect(set).toHaveBeenCalledTimes(9);
  expect(remove).not.toHaveBeenCalled();
});

it('seals producers on exit and drains 101 impressions after queued exemptions and suppression', async () => {
  const gate = deferred();
  const { queue, log, onStop } = setup((msg) =>
    msg.type === 'exempt' && msg.seq === 1 ? gate.promise : ack(msg),
  );
  queue.start([id(1)]);
  await settle();
  for (let i = 1; i <= 104; i++) queue.impression(card(i));
  queue.exempt(card(102), 'click');
  queue.exempt(card(103), 'watched');
  queue.suppress([id(104)].map((videoId) => ({ videoId, title: 'Name ' + videoId })));
  queue.exit();
  queue.exit();
  queue.impression(card(105));
  expect(log).toHaveLength(3);
  gate.resolve({ ok: true, type: 'exempt', deduped: false });
  await settle();
  expect(log.slice(2)).toMatchObject([
    { type: 'exempt', seq: 1 },
    { type: 'exempt', seq: 2 },
    { type: 'suppressed', seq: 3 },
    { type: 'impressions', seq: 4, items: Array.from({ length: 100 }, (_, i) => card(i + 1)) },
    { type: 'impressions', seq: 5, items: [card(101)] },
  ]);
  expect(onStop).not.toHaveBeenCalled();
});
