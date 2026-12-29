import { MAX_BATCH, type LogEvent, type Trace } from '../core/diagnostics';
import type { DiagnosticReply } from '../platform/diagnostics';

export function startDiagnostics(
  refresh: boolean,
  signal: AbortSignal,
  send: (message: unknown) => Promise<DiagnosticReply>,
) {
  let generation: string | null | undefined;
  const pending: LogEvent[] = [];
  let timer: number | undefined;
  const id = crypto.randomUUID();

  async function flush() {
    window.clearTimeout(timer);
    timer = undefined;
    if (!generation || !pending.length) return;
    try {
      const result = await send({
        v: 1,
        type: 'contentEvents',
        generation,
        entries: pending.splice(0),
      });
      if (!result.ok) {
        pending.length = 0;
        generation = result.generation ?? null;
      }
    } catch {
      // An extension reload must not interfere with route teardown or tracking.
    }
  }

  let lastParse: string | undefined;
  const trace: Trace = (event, details = {}, level = 'info') => {
    if (generation === null) return;
    if (event === 'adapter.parse') {
      const key = [details.matched, details.ignored, details.unknown].join('/');
      if (lastParse === key) return;
      lastParse = key;
    }
    const previous = pending.at(-1);
    if (previous?.event === event) {
      if (
        event.startsWith('dwell.') ||
        (event === 'exempt' && previous.details.code === details.code)
      ) {
        previous.details.count = (previous.details.count ?? 1) + 1;
        return;
      }
    }
    if (pending.length >= MAX_BATCH) pending.shift();
    pending.push({
      timestamp: new Date().toISOString(),
      source: 'content',
      event,
      level,
      details: { ...details, id },
    });
    if (generation && timer === undefined) timer = window.setTimeout(() => void flush(), 250);
  };

  trace(refresh ? 'home.refresh' : 'home.enter');
  async function init() {
    try {
      const reply = await send({ v: 1, type: 'diagnosticStart' });
      generation = reply.generation ?? null;
    } catch {
      generation = null;
    }
    if (!generation) pending.length = 0;
    else void flush();
  }
  void init();
  window.addEventListener('pagehide', () => void flush(), { signal });
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.hidden) void flush();
    },
    { signal },
  );
  return {
    trace,
    close() {
      trace('home.exit');
      void flush();
      if (generation) generation = null;
    },
  };
}
