interface RouteLocationLike {
  readonly pathname: string;
  readonly search: string;
}

interface RouteEventTarget {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

export interface RouteGuardOptions {
  readonly isIncognito: boolean;
  readonly getLocation: () => RouteLocationLike;
  readonly eventTarget: RouteEventTarget;
  readonly createLoadId?: () => string;
  readonly onEnterHome: (
    loadId: string,
    signal: AbortSignal,
    refresh: boolean,
    spa: boolean,
  ) => (() => void) | void;
  readonly onExitHome?: (loadId: string) => void;
}

export interface RouteGuardHandle {
  readonly isActive: () => boolean;
  readonly getActiveLoadId: () => string | null;
  readonly evaluate: () => void;
  readonly destroy: () => void;
}

export function isHomepagePath(pathname: string): boolean {
  return pathname === '/';
}

/**
 * Generates a unique load ID across independent documents/tabs even when
 * Date.now() returns the exact same millisecond.
 */
function createDefaultLoadId(): string {
  return `load-${crypto.randomUUID()}`;
}

/**
 * Minimal SPA route guard for https://www.youtube.com/*.
 * - Immediately no-ops when isIncognito is true (zero listeners, zero callbacks).
 * - Activates strictly when location.pathname === '/'.
 * - Deduplicates finishes unless a new navigation started on this home load.
 * - Aborts the active AbortSignal and runs cleanup on route exit or query change.
 */
export function createRouteGuard(options: RouteGuardOptions): RouteGuardHandle {
  if (options.isIncognito) {
    return {
      isActive: () => false,
      getActiveLoadId: () => null,
      evaluate: () => {},
      destroy: () => {},
    };
  }

  const createLoadId = options.createLoadId ?? createDefaultLoadId;
  let activeLoadId: string | null = null;
  let activeRouteKey: string | null = null;
  let activeAbort: AbortController | null = null;
  let activeCleanup: (() => void) | null = null;
  let destroyed = false;
  let initial = true;
  // Back/Forward can start its own YouTube navigation *after* popstate.
  // That pair completes the history entry we already created.
  let navigation: 'history' | 'refresh' | null = null;

  const teardown = (): void => {
    if (activeLoadId === null) return;
    navigation = null;
    const prevLoadId = activeLoadId;
    activeLoadId = null;
    activeRouteKey = null;

    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }

    const cleanup = activeCleanup;
    activeCleanup = null;
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // Fail-open: never throw into YouTube's page during teardown.
      }
    }

    if (options.onExitHome) {
      try {
        options.onExitHome(prevLoadId);
      } catch {
        // Fail-open on exit hook.
      }
    }
  };

  const evaluate = (refresh = false): void => {
    if (destroyed) return;
    const loc = options.getLocation();
    if (!isHomepagePath(loc.pathname)) {
      teardown();
      return;
    }

    const routeKey = `${loc.pathname}${loc.search}`;
    if (!refresh && activeLoadId !== null && activeRouteKey === routeKey) {
      // Duplicate navigation event for the exact same homepage route/query.
      return;
    }

    // Entering home, changing query or refreshing the feed at the same URL.
    teardown();

    const loadId = createLoadId();
    const abortController = new AbortController();
    activeLoadId = loadId;
    activeRouteKey = routeKey;
    activeAbort = abortController;

    try {
      const cleanup = options.onEnterHome(loadId, abortController.signal, refresh, !initial);
      if (typeof cleanup === 'function') {
        if (activeLoadId === loadId && !abortController.signal.aborted) {
          activeCleanup = cleanup;
        } else {
          cleanup();
        }
      }
    } catch {
      teardown();
    }
  };

  const onStart = () => {
    const { pathname, search } = options.getLocation();
    if (navigation !== 'history' && activeRouteKey === pathname + search) navigation = 'refresh';
  };
  const cancel = () => {
    navigation = null;
  };
  const onFinish = () => {
    const refresh = navigation === 'refresh';
    cancel();
    evaluate(refresh);
  };
  const onHistory = () => {
    const previous = activeLoadId;
    cancel();
    evaluate();
    if (activeLoadId && activeLoadId !== previous) navigation = 'history';
  };
  const events: [string, EventListener][] = [
    ['yt-navigate-start', onStart],
    ['yt-navigate-cancel', cancel],
    ['yt-navigate-finish', onFinish],
    ['popstate', onHistory],
  ];
  for (const [name, handler] of events) options.eventTarget.addEventListener(name, handler);

  evaluate();
  initial = false;

  return {
    isActive: () => activeLoadId !== null,
    getActiveLoadId: () => activeLoadId,
    evaluate: () => evaluate(),
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      for (const [name, handler] of events) options.eventTarget.removeEventListener(name, handler);
      teardown();
    },
  };
}
