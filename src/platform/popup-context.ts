import { YOUTUBE_ORIGIN } from './auth';
import {
  HOME_PROBE,
  isHomeHealth,
  isRowState,
  type RowProbe,
  type GetStatsMessage,
  type RemovedMessage,
  type GetSettingsMessage,
  type DeleteAllMessage,
  type ResetHiddenMessage,
  type UpdateSettingsMessage,
} from './messages';
import type { ProbeTrace, StorageWriter } from './writer';
import type { DiagnosticCommand } from '../core/diagnostics';

interface ActiveTab {
  id?: number;
  incognito: boolean;
  url?: string;
}

export type PopupContext =
  { tabId: number; home: boolean; url?: string } | 'private' | 'unavailable';

export function classifyTab(tab: ActiveTab | undefined): PopupContext {
  if (tab?.incognito) return 'private';
  if (tab?.incognito !== false || tab.id === undefined || tab.id < 0) return 'unavailable';
  let home = false;
  if (tab.url) {
    try {
      const url = new URL(tab.url);
      home = url.origin === YOUTUBE_ORIGIN && url.pathname === '/';
    } catch {
      // Without a matching host permission, a URL may be absent or unreadable.
    }
  }
  return { tabId: tab.id, home, url: tab.url };
}

export async function readContext(inWorker = false): Promise<PopupContext> {
  if (browser.extension.inIncognitoContext) return 'private';
  const [tab] = await browser.tabs.query(
    inWorker ? { active: true, lastFocusedWindow: true } : { active: true, currentWindow: true },
  );
  return classifyTab(tab);
}

export function sameTab(before: PopupContext, after: PopupContext) {
  return (
    typeof before === 'object' &&
    typeof after === 'object' &&
    before.tabId === after.tabId &&
    (before.url === after.url || (before.home && after.home))
  );
}

export async function dispatchDiagnosticUi(
  writer: StorageWriter,
  command: DiagnosticCommand,
  current = () => readContext(true),
) {
  const before = await current();
  const unavailable = { ok: false, code: 'context_changed' } as const;
  if (typeof before !== 'object') return unavailable;
  const reply = await writer.diagnostics(command);
  return sameTab(before, await current()) ? reply : unavailable;
}

export const PROBE_TIMEOUT_MS = 1500;

async function probeHome(
  probe: (id: number) => Promise<unknown>,
  tabId: number,
  generation?: string | null,
) {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = Symbol();
  let load: unknown;
  let code: ProbeTrace['details']['code'];
  try {
    load = await Promise.race([
      probe(tabId),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timeout), PROBE_TIMEOUT_MS);
      }),
    ]);
    code = load === timeout ? 'timeout' : isHomeHealth(load) ? 'ok' : 'invalid-reply';
  } catch {
    code = 'rejected';
  } finally {
    clearTimeout(timer);
  }
  const trace: ProbeTrace | undefined = generation
    ? {
        generation,
        details: { code, ms: Math.round(performance.now() - start), id: crypto.randomUUID() },
      }
    : undefined;
  return { load: isHomeHealth(load) ? load : undefined, trace };
}

async function probeRows(tabId: number, query: RowProbe): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      browser.tabs.sendMessage(tabId, query, { frameId: 0 }),
      new Promise((resolve) => {
        timer = setTimeout(resolve, PROBE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}

export async function dispatchUi(
  writer: StorageWriter,
  message:
    | RemovedMessage
    | GetStatsMessage
    | UpdateSettingsMessage
    | GetSettingsMessage
    | DeleteAllMessage
    | ResetHiddenMessage,
  current = () => readContext(true),
  probe: (id: number) => Promise<unknown> = (id) =>
    browser.tabs.sendMessage(id, HOME_PROBE, { frameId: 0 }),
  rows = probeRows,
) {
  const unavailable = {
    ok: false,
    code: 'context_changed',
    error: 'Active tab unavailable',
  } as const;
  const tab = await current();
  if (typeof tab !== 'object') return unavailable;
  if (message.type === 'getRemoved' || message.type === 'unhide') {
    const result = await writer.dispatch(message);
    if (tab.home && result.ok && result.type === 'getRemoved' && result.rows.length) {
      const { load } = await probeHome(probe, tab.tabId);
      if (load?.status === 'ok') {
        const states = await rows(tab.tabId, {
          v: 1,
          type: 'getHomeRows',
          loadId: load.loadId,
          epoch: result.epoch,
          ids: result.rows.map((row) => row.videoId),
        });
        if (
          Array.isArray(states) &&
          states.length === result.rows.length &&
          states.every(isRowState)
        )
          result.rows.forEach((row, index) => {
            row.state = states[index];
          });
      }
    }
    return sameTab(tab, await current()) ? result : unavailable;
  }
  if (message.type !== 'getStats') return writer.dispatch(message);
  // Never use an ID supplied in a UI payload. A tab may have changed routes
  // since the last health report, even when its visible URL is identical.
  const attempt = tab.home
    ? await probeHome(
        probe,
        tab.tabId,
        (await writer.diagnostics({ type: 'diagnosticStart' })).generation,
      )
    : undefined;
  const result = await writer.dispatch(message, tab.tabId, attempt?.load, attempt?.trace);
  const after = await current();
  if (!sameTab(tab, after)) return unavailable;
  if (
    typeof after === 'object' &&
    tab.url !== after.url &&
    attempt?.load &&
    (await probeHome(probe, tab.tabId)).load?.loadId !== attempt.load.loadId
  )
    return unavailable;
  return result;
}
