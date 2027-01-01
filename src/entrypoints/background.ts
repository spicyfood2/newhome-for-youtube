import { systemClock } from '../core/clock';
import { assertNever } from '../core/model';
import { authorizeSender, type SenderLike } from '../platform/auth';
import {
  HOME_PROBE,
  isHomeHealth,
  MESSAGE_VERSION,
  validateMessage,
  type NewHomeMessage,
} from '../platform/messages';
import { openShield } from '../platform/open-shield';
import { dispatchDiagnosticUi, dispatchUi } from '../platform/popup-context';
import { diagnosticCommand } from '../core/diagnostics';
import { createBrowserStorageBackend } from '../platform/store';
import { createStorageWriter } from '../platform/writer';

type UiMessage = Extract<
  NewHomeMessage,
  {
    type:
      | 'getRemoved'
      | 'unhide'
      | 'getStats'
      | 'updateSettings'
      | 'getSettings'
      | 'resetHidden'
      | 'deleteAll';
  }
>;

function isUiMessage(message: NewHomeMessage): message is UiMessage {
  switch (message.type) {
    case 'getRemoved':
    case 'unhide':
    case 'getStats':
    case 'updateSettings':
    case 'getSettings':
    case 'resetHidden':
    case 'deleteAll':
      return true;
    case 'getLoadSnapshot':
    case 'served':
    case 'impressions':
    case 'suppressed':
    case 'exempt':
    case 'openShield':
    case 'health':
      return false;
    default:
      return assertNever(message);
  }
}

async function notifyHome(
  notice: { type: 'storageFull' } | { type: 'restore'; videoId: string; epoch: number },
) {
  const tabs = await browser.tabs.query({ url: 'https://www.youtube.com/*' });
  await Promise.allSettled(
    tabs.map(async (tab) => {
      const id = tab.id;
      if (
        id === undefined ||
        tab.incognito !== false ||
        !tab.url ||
        new URL(tab.url).pathname !== '/'
      )
        return;
      const health: unknown = await browser.tabs.sendMessage(id, HOME_PROBE, { frameId: 0 });
      if (isHomeHealth(health))
        await browser.tabs.sendMessage(
          id,
          { v: MESSAGE_VERSION, ...notice, loadId: health.loadId },
          { frameId: 0 },
        );
    }),
  );
}

export default defineBackground(() => {
  const storage = createBrowserStorageBackend();
  void storage.setTrustedContextsOnly?.();

  if (__NEWHOME_TEST_HOOK__) {
    const audit: { op: string; at: number; keys: string[]; error?: string }[] = [];
    Object.assign(globalThis, { newhomeWrites: audit });
    const { set, remove } = storage;
    storage.set = async (items) => {
      const call = { op: 'set', at: performance.now(), keys: Object.keys(items) };
      audit.push(call);
      try {
        await set(items);
      } catch (error) {
        Object.assign(call, { error: String(error) });
        throw error;
      }
    };
    storage.remove = async (keys) => {
      audit.push({
        op: 'remove',
        at: performance.now(),
        keys: typeof keys === 'string' ? [keys] : keys,
      });
      await remove(keys);
    };
  }
  const writer = createStorageWriter({
    onRestore(videoId, epoch) {
      void notifyHome({ type: 'restore', videoId, epoch }).catch(() => {});
    },
    onStorageFull: () => {
      void notifyHome({ type: 'storageFull' }).catch(() => {});
    },
    storage,
    clock: systemClock,
    openShield: (id) =>
      openShield(id, {
        create: (options) => browser.windows.create(options),
        allowed: () => browser.extension.isAllowedIncognitoAccess(),
      }),
  });

  browser.tabs?.onRemoved?.addListener((tabId) => {
    writer.clearTabHealth(tabId);
  });

  browser.runtime.onMessage.addListener((rawMessage: unknown, sender, sendResponse) => {
    const rawType =
      rawMessage && typeof rawMessage === 'object' && 'type' in rawMessage
        ? String((rawMessage as { type?: unknown }).type ?? '')
        : '';

    const auth = authorizeSender(sender as SenderLike, rawType, browser.runtime.id);
    if (!auth.ok) {
      sendResponse({ ok: false, code: auth.code, error: `Unauthorized: ${auth.code}` });
      return false;
    }

    const diagnostic = diagnosticCommand(rawMessage);
    if (diagnostic) {
      const response =
        auth.scope === 'ui'
          ? dispatchDiagnosticUi(writer, diagnostic)
          : writer.diagnostics(diagnostic);
      void response.then(sendResponse).catch(() => sendResponse({ ok: false }));
      return true;
    }
    const validated = validateMessage(rawMessage);
    if (!validated.ok) {
      sendResponse(
        rawType === 'openShield'
          ? { ok: false, reason: 'failed' }
          : { ok: false, code: 'invalid_payload', error: validated.error },
      );
      return false;
    }

    const message = validated.message;
    const response = isUiMessage(message)
      ? dispatchUi(writer, message)
      : writer.dispatch(message, auth.tabId);
    void response
      .then((res) => sendResponse(res))
      .catch((err: unknown) => {
        if (validated.message.type === 'openShield') {
          sendResponse({ ok: false, reason: 'failed' });
          return;
        }
        const msg = err instanceof Error ? err.message : 'Internal writer error';
        sendResponse({ ok: false, code: 'internal_error', error: msg });
      });

    return true;
  });
});
