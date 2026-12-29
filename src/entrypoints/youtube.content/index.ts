import { startTracker } from '../../content/tracker';
import { startDiagnostics } from '../../content/diagnostics';
import { createRouteGuard } from '../../content/route-guard';
import {
  isHomeProbe,
  isRowProbe,
  type HomeHealth,
  type RowState,
  isRestoreNotice,
  isStorageFullNotice,
} from '../../platform/messages';
import './style.css';

interface TestRouteState {
  active: boolean;
  loadId: string | null;
  enterCount: number;
  exitCount: number;
  firedCallbacks: number;
  cancelledCallbacks: number;
}

function isInIncognitoContext(): boolean {
  try {
    return Boolean(
      typeof browser !== 'undefined' &&
      browser.extension &&
      browser.extension.inIncognitoContext === true,
    );
  } catch {
    return false;
  }
}

export default defineContentScript({
  matches: ['https://www.youtube.com/*'],
  runAt: 'document_idle',
  main() {
    // Immediate no-op inside Incognito tabs (no listeners, no DOM access).
    if (isInIncognitoContext()) {
      return;
    }

    const testState: TestRouteState | null = __NEWHOME_TEST_HOOK__
      ? {
          active: false,
          loadId: null,
          enterCount: 0,
          exitCount: 0,
          firedCallbacks: 0,
          cancelledCallbacks: 0,
        }
      : null;

    const publishTestState = (): void => {
      if (!testState) return;
      document.documentElement.dataset.newhomeRouteState = JSON.stringify(testState);
    };

    let activeLoadId: string | null = null;
    createRouteGuard({
      isIncognito: false,
      getLocation: () => ({
        pathname: window.location.pathname,
        search: window.location.search,
      }),
      eventTarget: window,
      onEnterHome: (loadId, signal, refresh, spa) => {
        activeLoadId = loadId;
        const { trace, close } = startDiagnostics(refresh, signal, (message) =>
          browser.runtime.sendMessage(message),
        );
        let live: HomeHealth = { loadId, status: 'pending' };
        let rowStates: ((epoch: number, ids: string[]) => RowState[] | undefined) | undefined;
        const isCurrent = () =>
          activeLoadId === loadId && !signal.aborted && window.location.pathname === '/';
        let restore: ((id: string, epoch: number) => void) | undefined;
        let stopForFull: (() => void) | undefined;
        const probe = (
          message: unknown,
          sender: { id?: string; tab?: unknown },
          reply: (result: unknown) => void,
        ) => {
          if (sender.id !== browser.runtime.id || sender.tab || !isCurrent()) return false;
          if (isRestoreNotice(message, loadId)) restore?.(message.videoId, message.epoch);
          if (isStorageFullNotice(message, loadId)) stopForFull?.();
          if (isHomeProbe(message)) reply(live);
          if (isRowProbe(message) && message.loadId === loadId)
            reply(live.status === 'ok' ? rowStates?.(message.epoch, message.ids) : undefined);
          return false;
        };
        browser.runtime.onMessage.addListener(probe);
        signal.addEventListener('abort', () => browser.runtime.onMessage.removeListener(probe), {
          once: true,
        });
        const cleanup = startTracker({
          spa,
          onHealth: (value) => {
            live = value;
          },
          registerRows: (read) => {
            rowStates = read;
          },
          trace,
          registerRestore: (action) => {
            restore = action;
          },
          registerFullStop: (stop) => {
            stopForFull = stop;
          },
          document,
          window,
          clock: { now: () => performance.now() },
          loadId,
          signal,
          isCurrent,
          send: async (message) => {
            try {
              return await browser.runtime.sendMessage(message);
            } catch (error) {
              trace('message.error', { code: 'transport' }, 'error');
              throw error;
            }
          },
        });
        signal.addEventListener('abort', close, { once: true });
        if (!testState) return cleanup;

        testState.active = true;
        testState.loadId = loadId;
        testState.enterCount += 1;
        publishTestState();

        // Test-mode delayed callback to verify teardown cancels pending work on exit.
        const timerId = window.setTimeout(() => {
          if (signal.aborted) {
            return;
          }
          testState.firedCallbacks += 1;
          publishTestState();
        }, 120);

        return () => {
          cleanup();
          window.clearTimeout(timerId);
          testState.cancelledCallbacks += 1;
        };
      },
      onExitHome: (loadId) => {
        if (activeLoadId === loadId) activeLoadId = null;
        if (!testState) return;
        testState.active = false;
        testState.loadId = null;
        testState.exitCount += 1;
        publishTestState();
      },
    });
  },
});
