import {
  DAY_MS,
  HOUR_MS,
  MIN_DWELL_MS,
  MAX_DWELL_MS,
  MIN_VISIBLE_FLOOR,
  MAX_VISIBLE_FLOOR,
  MIN_THRESHOLD,
  MAX_THRESHOLD,
  DURATION_PRESETS_DAYS,
  MAX_HIDE_DURATION_MS,
  MIN_HIDE_DURATION_MS,
  isSettingsPatch,
  type Settings,
  type SettingsPatch,
} from '../../core/settings';
import {
  isActionReply,
  isSettingsRead,
  isStorageFullFailure,
  isSettingsReply,
  MESSAGE_VERSION,
  type GetSettingsMessage,
  type UpdateSettingsMessage,
  type DeleteAllMessage,
  type ResetHiddenMessage,
} from '../../platform/messages';
import { readContext, sameTab, type PopupContext } from '../../platform/popup-context';
import { isEvent, MAX_EVENTS } from '../../core/diagnostics';
import type { DiagnosticReply } from '../../platform/diagnostics';

type Action = 'deleteAll' | 'resetHidden';
type Request = GetSettingsMessage | UpdateSettingsMessage | DeleteAllMessage | ResetHiddenMessage;
type Snapshot = { settings: Settings; epoch: number };

const profiles = {
  Gentle: { threshold: 3, dwellMs: 2000, visibleFloor: 8 },
  Balanced: { threshold: 2, dwellMs: 2000, visibleFloor: 8 },
  Aggressive: { threshold: 1, dwellMs: 1000, visibleFloor: 4 },
} as const;

function matches(settings: Settings, patch: SettingsPatch) {
  return (Object.keys(patch) as (keyof Settings)[]).every((key) => settings[key] === patch[key]);
}

const passes = (count: number) => (count === 1 ? '1 pass' : count + ' passes');

// Compare decimal input exactly. Floating-point conversion can turn a value
// just beyond the limit into an apparently valid endpoint.
function duration(text: string, unit: string) {
  const factor = unit === 'hours' ? HOUR_MS : unit === 'days' ? DAY_MS : 0;
  if (text.length > 64 || !/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(text)) return;
  const digits = text.split('.')[1]?.length ?? 0;
  const scale = 10n ** BigInt(digits);
  const product = BigInt(text.replace('.', '')) * BigInt(factor);
  if (
    product < BigInt(MIN_HIDE_DURATION_MS) * scale ||
    product > BigInt(MAX_HIDE_DURATION_MS) * scale ||
    product % scale !== 0n
  )
    return;
  return Number(product / scale);
}

export function mountOptions(
  doc: Document,
  current: () => Promise<PopupContext>,
  send: (message: Request) => Promise<unknown>,
) {
  const el = (id: string) => doc.getElementById(id)!;
  const input = (id: string) => el(id) as HTMLInputElement;
  const status = el('status');
  const controls = el('controls') as HTMLFieldSetElement;
  const slider = input('threshold');
  const custom = input('custom');
  const amount = input('amount');
  const unit = el('unit') as HTMLSelectElement;
  const editor = el('editor');
  const error = el('error');
  const dialog = el('dialog') as HTMLDialogElement;
  const cancel = el('cancel');
  const confirm = el('confirm');
  const retry = el('retry');
  const logging = input('logging');
  const logStatus = el('log-status');
  const v = MESSAGE_VERSION;
  let generation = 0;
  let confirmed: Snapshot | undefined;
  let action: Action | undefined;
  let pending = false;

  const tuning = [
    ['threshold', MIN_THRESHOLD, MAX_THRESHOLD, 'count', passes],
    ['dwellMs', MIN_DWELL_MS, MAX_DWELL_MS, 'time', (n: number) => n + ' ms'],
    ['visibleFloor', MIN_VISIBLE_FLOOR, MAX_VISIBLE_FLOOR, 'floor', (n: number) => n + ' cards'],
  ] as const;
  for (const [key, min, max] of tuning) {
    const control = input(key);
    control.min = String(min);
    control.max = String(max);
    control.addEventListener('input', preview);
    control.addEventListener('change', () => save({ [key]: control.valueAsNumber }));
  }
  for (const [name, patch] of Object.entries(profiles)) {
    const button = doc.createElement('button');
    button.id = name;
    button.type = 'button';
    const summary = doc.createElement('span');
    summary.textContent =
      passes(patch.threshold) +
      ' · ' +
      patch.dwellMs / 1000 +
      ' s · ' +
      patch.visibleFloor +
      ' cards';
    button.append(name, summary);
    button.addEventListener('click', () => save(patch));
    el('profiles').append(button);
  }

  const presets = new Map<number, HTMLInputElement>();
  for (const days of DURATION_PRESETS_DAYS) {
    const label = doc.createElement('label');
    const radio = doc.createElement('input');
    radio.type = 'radio';
    radio.name = 'duration';
    radio.value = String(days);
    label.append(radio, days === 1 ? '1 day' : days + ' days');
    el('presets').insertBefore(label, custom.parentElement);
    presets.set(days * DAY_MS, radio);
    radio.addEventListener('change', () => {
      if (radio.checked) save({ hideDurationMs: days * DAY_MS });
    });
  }

  function preview() {
    for (const [key, , , output, format] of tuning) {
      const control = input(key);
      const text = format(control.valueAsNumber);
      el(output).textContent = text;
      control.setAttribute('aria-valuetext', text);
    }
    let mode = 'Custom';
    for (const [name, patch] of Object.entries(profiles)) {
      const active = tuning.every(([key]) => input(key).valueAsNumber === patch[key]);
      el(name).setAttribute('aria-pressed', String(active));
      if (active) mode = name;
    }
    el('mode').textContent = mode;
  }
  function clearError() {
    error.textContent = '';
    amount.removeAttribute('aria-invalid');
  }
  function render({ settings }: Snapshot, keepDraft = false) {
    for (const [key] of tuning) input(key).value = String(settings[key]);
    preview();
    if (keepDraft && custom.checked) return;
    const ms = settings.hideDurationMs;
    const choice = presets.get(ms) ?? custom;
    choice.checked = true;
    editor.hidden = choice !== custom;
    unit.value = ms % DAY_MS === 0 ? 'days' : 'hours';
    amount.value = String(ms / (unit.value === 'days' ? DAY_MS : HOUR_MS));
    clearError();
  }
  function closeConfirmation() {
    if (!action) return;
    const trigger = el(action);
    action = undefined;
    dialog.close();
    trigger.focus();
  }

  async function request(message: Request) {
    const read = message.type === 'getSettings';
    if (!read && (pending || !confirmed || message.epoch !== confirmed.epoch)) return;
    const token = ++generation;
    closeConfirmation();
    const focus = doc.activeElement as HTMLElement | null;
    pending = controls.disabled = true;
    retry.hidden = true;
    status.removeAttribute('data-error');
    status.textContent = read ? 'Loading settings…' : 'Saving…';
    try {
      const tab = await current();
      if (token !== generation) return;
      if (typeof tab !== 'object') {
        controls.hidden = true;
        if (tab === 'private') {
          status.textContent = 'Unavailable in Incognito';
          confirmed = undefined;
          return;
        }
        throw new Error();
      }
      const reply = await send(message);
      if (token !== generation) return;
      const after = await current();
      if (token !== generation) return;
      if (!sameTab(tab, after)) {
        controls.hidden = true;
        if (after === 'private') {
          status.textContent = 'Unavailable in Incognito';
          confirmed = undefined;
          return;
        }
        throw new Error();
      }

      if (isStorageFullFailure(reply) && confirmed && !read) {
        render(confirmed);
        el('full').hidden = false;
        status.textContent = 'Change not saved. Free space using the controls below.';
        return;
      }
      if (message.type === 'getSettings') {
        if (!isSettingsRead(reply)) throw new Error();
        logging.checked = reply.logging === true;
        el('full').hidden = !reply.storageFull;
        confirmed = reply;
        status.textContent = 'Saved on this device';
      } else if (message.type === 'updateSettings') {
        if (
          !isSettingsReply(reply) ||
          reply.epoch !== message.epoch ||
          !matches(reply.settings, message.patch)
        )
          throw new Error();
        el('full').hidden = !reply.storageFull;
        confirmed = reply;
        status.textContent = 'Settings saved';
      } else {
        if (!confirmed || !isActionReply(reply, message.type, message.epoch)) throw new Error();
        el('full').hidden = !reply.storageFull;
        const deleted = message.type === 'deleteAll';
        if (deleted) {
          logging.checked = false;
          logStatus.textContent = '';
        }
        confirmed = { settings: confirmed.settings, epoch: message.epoch + (deleted ? 1 : 0) };
        status.textContent = deleted
          ? 'All history deleted. Settings kept.'
          : 'Hidden videos reset. Refresh your homepage to see them.';
      }
      render(
        confirmed,
        message.type === 'updateSettings' && message.patch.hideDurationMs === undefined,
      );
      controls.hidden = false;
    } catch {
      if (token !== generation) return;
      if (confirmed) render(confirmed);
      confirmed = undefined;
      status.setAttribute('data-error', '');
      status.textContent = read
        ? 'Couldn’t load settings.'
        : 'Couldn’t confirm this change. Refresh settings before trying again.';
      retry.hidden = false;
      retry.focus();
    } finally {
      if (token === generation) {
        pending = false;
        controls.disabled = !confirmed;
        if (confirmed && focus === retry) slider.focus();
        if (confirmed && focus && controls.contains(focus) && doc.activeElement === doc.body) {
          if (editor.hidden && editor.contains(focus))
            doc.querySelector<HTMLInputElement>('input[name=duration]:checked')?.focus();
          else focus.focus();
        }
      }
    }
  }
  function save(patch: SettingsPatch) {
    if (!confirmed || pending) return;
    if (!isSettingsPatch(patch)) {
      render(confirmed);
      status.textContent = 'Choose a valid setting.';
      return;
    }
    void request({ v, type: 'updateSettings', epoch: confirmed.epoch, patch });
  }
  custom.addEventListener('change', () => {
    editor.hidden = false;
    clearError();
  });
  amount.addEventListener('input', clearError);
  unit.addEventListener('change', clearError);
  editor.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!custom.checked || pending || !confirmed) return;
    const ms = duration(amount.value, unit.value);
    if (ms === undefined) {
      error.textContent =
        'Enter a number between 1 hour and 90 days, precise to a whole millisecond.';
      amount.setAttribute('aria-invalid', 'true');
      amount.focus();
      return;
    }
    save({ hideDurationMs: ms });
  });
  for (const type of ['resetHidden', 'deleteAll'] as const) {
    el(type).addEventListener('click', () => {
      if (action || pending || !confirmed) return;
      action = type;
      el('title').textContent = el(type).textContent + '?';
      el('consequence').textContent =
        type === 'deleteAll'
          ? 'Permanently delete NewHome’s pass counts, hidden videos, exemptions, statistics and diagnostic logs from this device. Logging turns off. Other settings stay the same. This cannot be undone.'
          : 'Show hidden videos on your next homepage load and restart all pass counts. Exemptions and statistics stay the same.';
      confirm.textContent = el(type).textContent;
      dialog.showModal();
      cancel.focus();
    });
  }
  cancel.addEventListener('click', closeConfirmation);
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    if (doc.activeElement === (event.shiftKey ? cancel : confirm)) {
      event.preventDefault();
      (event.shiftKey ? confirm : cancel).focus();
    }
  });
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    closeConfirmation();
  });
  confirm.addEventListener('click', () => {
    if (!action || !confirmed || pending) return;
    void request({ v, type: action, epoch: confirmed.epoch });
  });
  async function diagnostics(
    trigger: HTMLElement,
    action: 'enable' | 'disable' | 'copy' | 'download' | 'clear',
  ) {
    if (pending || !confirmed) return;
    const epoch = confirmed.epoch;
    pending = controls.disabled = true;
    logStatus.textContent = '';
    try {
      const before = await current();
      if (typeof before !== 'object') throw new Error();
      const reply: DiagnosticReply = await browser.runtime.sendMessage({
        v,
        type: 'diagnosticControl',
        epoch,
        action: action === 'copy' || action === 'download' ? 'export' : action,
      });
      if (!reply.ok || !sameTab(before, await current())) throw new Error();
      logging.checked = !!reply.generation;
      if (action === 'copy' || action === 'download') {
        const snapshot = reply.snapshot;
        if (
          snapshot?.version !== 1 ||
          !Array.isArray(snapshot.entries) ||
          snapshot.entries.length > MAX_EVENTS ||
          !snapshot.entries.every((entry) => isEvent(entry))
        )
          throw new Error();
        const json = JSON.stringify({ version: 1, entries: snapshot.entries });
        if (action === 'copy') await navigator.clipboard.writeText(json);
        else {
          const link = doc.createElement('a');
          link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
          link.download = 'newhome-diagnostics.json';
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        }
        logStatus.textContent =
          (action === 'copy' ? 'Copied' : 'Downloaded') +
          ' ' +
          snapshot.entries.length +
          ' events.';
      } else
        logStatus.textContent =
          action === 'clear'
            ? 'Logs cleared.'
            : logging.checked
              ? 'Logging on. Refresh the YouTube homepage to start recording.'
              : 'Logging off. Saved events remain until cleared.';
    } catch {
      logStatus.textContent =
        action === 'copy'
          ? 'Couldn’t copy the log. Try Download .json.'
          : 'Couldn’t confirm this action. Refresh Options and try again.';
    } finally {
      pending = controls.disabled = false;
      trigger.focus();
    }
  }
  logging.addEventListener('change', () => {
    const enable = logging.checked;
    logging.checked = !enable;
    void diagnostics(logging, enable ? 'enable' : 'disable');
  });
  for (const name of ['copy', 'download', 'clear'] as const) {
    const button = el(name);
    button.addEventListener('click', () => void diagnostics(button, name));
  }
  const refresh = () => request({ v, type: 'getSettings' });
  retry.addEventListener('click', () => void refresh());
  return refresh;
}

if (typeof document !== 'undefined' && document.getElementById('app')) {
  const refresh = mountOptions(
    document,
    () => readContext(),
    (message) => browser.runtime.sendMessage(message),
  );
  void refresh();
}
