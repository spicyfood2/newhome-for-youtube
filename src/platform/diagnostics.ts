import {
  boundedLog,
  LOG_KEY,
  MAX_EVENTS,
  readLog,
  type DiagnosticCommand,
  type LogEvent,
  type LogState,
  type Details,
  type Level,
} from '../core/diagnostics';
import type { Clock } from '../core/clock';
import { estimateStorageBytes } from '../core/prune';
import { LOCAL_QUOTA_BYTES } from '../core/settings';
import type { StorageBackend } from './store';

export interface DiagnosticReply {
  ok: boolean;
  generation?: string | null;
  snapshot?: { version: 1; entries: LogEvent[] };
}

// All access runs inside the writer FIFO. One timer per worker, never one write per card.
export function createDiagnostics(
  storage: StorageBackend,
  clock: Clock,
  softCap: number,
  schedule: (work: () => Promise<void>) => void,
) {
  let state = boundedLog(null, []);
  let pending: LogEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  function reset(next?: unknown) {
    clearTimeout(timer);
    timer = undefined;
    pending = [];
    state = readLog(next);
  }

  function snapshot(generation = state.generation) {
    const entries = [...state.entries, ...pending].sort((a, b) =>
      a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0,
    );
    return boundedLog(generation, entries);
  }

  async function save(next: LogState) {
    const update = { [LOG_KEY]: next };
    const before = await storage.getBytesInUse(LOG_KEY);
    const delta = estimateStorageBytes(update) - before;
    if (
      delta > 0 &&
      (await storage.getBytesInUse(null)) + delta >=
        Math.min(softCap, storage.quotaBytes ?? LOCAL_QUOTA_BYTES)
    )
      return false;
    // Bypass feature quota recovery. A diagnostic failure must never latch storageFull.
    await storage.set(update);
    reset(next);
    return true;
  }

  function append(entries: LogEvent[]) {
    if (!state.generation) return;
    pending.push(...entries);
    if (pending.length > MAX_EVENTS) pending.splice(0, pending.length - MAX_EVENTS);
    if (timer === undefined)
      timer = setTimeout(
        () =>
          schedule(async () => {
            timer = undefined;
            if (!pending.length) return;
            await save(snapshot());
          }),
        5000,
      );
  }

  function log(
    event: 'HOME_PROBE' | 'message.error' | 'storage.error',
    details: Details,
    level: Level = 'error',
  ) {
    if (state.generation)
      append([
        { timestamp: new Date(clock.now()).toISOString(), source: 'sw', event, details, level },
      ]);
  }

  async function command(message: DiagnosticCommand, epoch: number): Promise<DiagnosticReply> {
    const generation = state.generation;
    if (message.type === 'diagnosticStart') return { ok: true, generation };
    if (message.type !== 'diagnosticControl') {
      if (!generation || message.generation !== generation) return { ok: false, generation };
      append(message.entries);
      return { ok: true, generation };
    }
    if (message.epoch !== epoch) return { ok: false };
    switch (message.action) {
      case 'export':
        return { ok: true, generation, snapshot: { version: 1, entries: snapshot().entries } };
      case 'clear': {
        if (!generation) {
          await storage.remove(LOG_KEY);
          reset();
        } else if (!(await save(boundedLog(crypto.randomUUID(), [])))) return { ok: false };
        break;
      }
      case 'enable': {
        if (!generation) {
          const next = snapshot(crypto.randomUUID());
          const enabled: LogEvent = {
            timestamp: new Date(clock.now()).toISOString(),
            source: 'options',
            event: 'logging.enabled',
            level: 'info',
            details: {},
          };
          if (!(await save(boundedLog(next.generation, [...next.entries, enabled]))))
            return { ok: false };
        }
        break;
      }
      case 'disable':
        if (!(await save(snapshot(null)))) {
          // Disabling must work even if buffered entries no longer fit.
          if (!(await save(boundedLog(null, state.entries)))) return { ok: false };
        }
        break;
    }
    return { ok: true, generation: state.generation };
  }

  async function reclaim() {
    if (!(await storage.getBytesInUse(LOG_KEY))) return false;
    await storage.remove(LOG_KEY);
    reset();
    return true;
  }
  return {
    reset,
    command,
    log,
    reclaim,
    get generation() {
      return state.generation;
    },
  };
}
