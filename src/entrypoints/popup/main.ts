import { mountRemoved } from './removed';
import {
  type RemovedMessage,
  isRemovedReply,
  isSettingsReply,
  isStorageFullFailure,
  isStatsReply,
  MESSAGE_VERSION,
  type GetStatsMessage,
  type UpdateSettingsMessage,
} from '../../platform/messages';
import { readContext, sameTab, type PopupContext } from '../../platform/popup-context';
import type { WriterResponse } from '../../platform/writer';

declare const chrome: typeof browser;

type StatsReply = Extract<WriterResponse, { type: 'getStats' }>;
type Toggle = 'enabled' | 'shieldEnabled';
const percent = (value: number | null) => (value === null ? '—' : Math.round(value * 100) + '%');

export function mountPopup(
  doc: Document,
  current: () => Promise<PopupContext>,
  send: (message: GetStatsMessage | UpdateSettingsMessage | RemovedMessage) => Promise<unknown>,
) {
  const element = (id: string) => doc.getElementById(id)!;
  const settings = element('settings');
  async function openSettings() {
    try {
      if (typeof (await current()) !== 'object') return;
      await chrome.runtime.openOptionsPage();
    } catch {
      notice.textContent = 'Couldn’t open Settings. Try again.';
    }
  }
  settings.addEventListener('click', openSettings);
  element('recover').addEventListener('click', openSettings);
  const status = element('status');
  const notice = element('notice');
  const retry = element('retry') as HTMLButtonElement;
  const controls = {
    enabled: element('enabled') as HTMLInputElement,
    shieldEnabled: element('shieldEnabled') as HTMLInputElement,
  };
  let confirmed: StatsReply | undefined;
  let context: PopupContext = 'unavailable';
  let generation = 0;
  let pending = false;

  const removed = mountRemoved(doc, async (message) => {
    if (!sameTab(context, await current())) throw new Error();
    const result = await send(message);
    if (!sameTab(context, await current())) throw new Error();
    if (confirmed && isRemovedReply(result)) {
      if (!confirmed.settings.enabled || confirmed.storageFull || result.epoch !== confirmed.epoch)
        for (const row of result.rows) delete row.state;
      confirmed = { ...confirmed, removedCount: result.total };
    }
    return result;
  });

  function setStatus(text: string, state = 'neutral') {
    status.textContent = text;
    status.dataset.state = state;
  }

  function render(result: StatsReply) {
    confirmed = result;
    removed.show(result.removedCount);
    for (const key of ['enabled', 'shieldEnabled'] as const) {
      controls[key].checked = result.settings[key];
      controls[key].disabled = false;
    }
    element('full').hidden = !result.storageFull;
    const { stats, tabHealth } = result;
    element('hidden').textContent = String(stats.hidden7d);
    element('latest').textContent = percent(stats.freshLatest);
    element('week').textContent = percent(stats.fresh7d);
    element('empty').hidden = stats.pushy.length > 0;
    element('channels').replaceChildren(
      ...stats.pushy.map((channel) => {
        const row = doc.createElement('li');
        const label = doc.createElement('span');
        label.textContent = channel.name;
        label.title = channel.key;
        const count = doc.createElement('strong');
        count.textContent = String(channel.impressions);
        row.append(label, count);
        return row;
      }),
    );
    if (!result.settings.enabled) setStatus('Paused');
    else if (typeof context !== 'object' || !context.home) setStatus('YouTube homepage only');
    else if (tabHealth?.status === 'ok') {
      if (result.storageFull) setStatus('Storage Full', 'warning');
      else setStatus('Active', 'healthy');
    } else if (tabHealth?.status === 'pending') {
      setStatus('Loading…');
      retry.hidden = false;
    } else if (tabHealth?.status === 'paused') {
      if (result.storageFull) setStatus('Storage Full', 'warning');
      else if (tabHealth.reason === 'disabled') setStatus('Refresh to resume');
      else setStatus('Hiding paused for this load', 'warning');
    } else if (tabHealth?.status === 'degraded') {
      setStatus('Degraded', 'warning');
      notice.textContent = 'YouTube layout changed — NewHome is standing down';
    } else {
      setStatus('Health unavailable');
      retry.hidden = false;
    }
  }

  function busy(value: boolean) {
    pending = value;
    removed.busy(value);
    retry.disabled = value;
    if (value) element('app').setAttribute('aria-busy', 'true');
    else element('app').removeAttribute('aria-busy');
    for (const input of Object.values(controls))
      input.setAttribute('aria-disabled', String(value || input.disabled));
  }

  function clearDetails() {
    confirmed = undefined;
    removed.clear();
    settings.hidden = true;
    for (const input of Object.values(controls)) {
      input.checked = false;
      input.disabled = true;
    }
    for (const id of ['hidden', 'latest', 'week', 'channels']) element(id).replaceChildren();
    element('full').hidden = true;
  }

  async function request(change?: { key: Toggle; value: boolean }, retries = 2) {
    const token = ++generation;
    const previous = confirmed;
    const retrying = doc.activeElement === retry;
    busy(true);
    retry.hidden = true;
    notice.textContent = '';
    if (!change) {
      clearDetails();
      setStatus('Loading…');
    }
    try {
      const tab = await current();
      if (token !== generation) return;
      if (tab === 'private') {
        clearDetails();
        setStatus('Unavailable in Incognito');
        return;
      }
      if (tab === 'unavailable' || (change && !sameTab(context, tab))) {
        clearDetails();
        throw new Error();
      }
      settings.hidden = false;
      if (change && !previous) throw new Error();
      const message: GetStatsMessage | UpdateSettingsMessage =
        change && previous
          ? {
              v: MESSAGE_VERSION,
              type: 'updateSettings',
              epoch: previous.epoch,
              patch: { [change.key]: change.value },
            }
          : { v: MESSAGE_VERSION, type: 'getStats' };
      const reply = await send(message);
      const after = await current();
      if (token !== generation) return;
      if (!sameTab(tab, after)) {
        clearDetails();
        if (after === 'private') {
          setStatus('Unavailable in Incognito');
          return;
        }
        throw new Error();
      }
      context = tab;
      if (isStorageFullFailure(reply) && previous) {
        render({ ...previous, storageFull: true });
        notice.textContent = 'Change not saved. Free space in Options.';
        return;
      }
      if (change && previous) {
        if (
          !isSettingsReply(reply) ||
          reply.epoch !== previous.epoch ||
          reply.settings[change.key] !== change.value
        )
          throw new Error();
        render({ ...previous, settings: reply.settings, storageFull: reply.storageFull ?? false });
      } else {
        if (!isStatsReply(reply) || reply.tabId !== tab.tabId) throw new Error();
        render(reply);
        if (reply.tabHealth?.status === 'pending' && reply.settings.enabled && retries) {
          setTimeout(() => {
            if (token === generation && element('recovery').hidden)
              void request(undefined, retries - 1);
          }, 500);
        }
        if (reply.diagnostic) {
          const { generation, id } = reply.diagnostic;
          const code = !reply.settings.enabled
            ? 'paused'
            : (reply.tabHealth?.status ?? 'unavailable');
          void browser.runtime
            .sendMessage({
              v: MESSAGE_VERSION,
              type: 'popupEvents',
              generation,
              entries: [
                {
                  timestamp: new Date().toISOString(),
                  source: 'popup',
                  level: code === 'unavailable' ? 'warn' : 'info',
                  event: 'popup.health',
                  details: { code, id },
                },
              ],
            })
            .catch(() => {});
        }
      }
    } catch {
      if (token !== generation) return;
      if (change && previous && confirmed) {
        render(previous);
        // Require a fresh read before another intent can use this epoch.
        confirmed = undefined;
        for (const input of Object.values(controls)) input.disabled = true;
        notice.textContent = 'Couldn’t confirm the change. Try again to refresh settings.';
      } else {
        setStatus('Unavailable', 'warning');
        notice.textContent = 'Couldn’t load NewHome. Try again.';
      }
      retry.hidden = false;
    } finally {
      if (token === generation) {
        busy(false);
        if (!retry.hidden && !confirmed && (change || retrying)) retry.focus();
        else if (retrying && confirmed) controls.enabled.focus();
      }
    }
  }

  for (const key of ['enabled', 'shieldEnabled'] as const) {
    const input = controls[key];
    input.addEventListener('click', (event) => {
      if (pending || !confirmed) event.preventDefault();
    });
    input.addEventListener('change', () => {
      if (pending || !confirmed) return;
      const value = input.checked;
      input.checked = confirmed.settings[key];
      void request({ key, value });
    });
  }
  const refresh = () => request();
  retry.addEventListener('click', () => void refresh());
  return refresh;
}

const root = typeof document !== 'undefined' && document.getElementById('app');
if (root) {
  const refresh = mountPopup(
    document,
    () => readContext(),
    (message) => browser.runtime.sendMessage(message),
  );
  void refresh();
}
