import { cardPreview } from '../adapter/page';
import { rollback, startHealth, type GridScan } from '../adapter/health';
import {
  changedVideoLink,
  isVideoActivation,
  parseCard,
  previewActivation,
  type CardInfo,
} from '../adapter/parse-card';
import type { Clock } from '../core/clock';
import type { Trace } from '../core/diagnostics';
import {
  GRID_SETTLE_MS,
  SPA_REPLACEMENT_MS,
  IMPRESSION_FLUSH_MS,
  IMPRESSION_INTERSECTION,
} from '../core/settings';
import {
  MESSAGE_VERSION,
  readShieldResult,
  type HealthMessage,
  type HomeHealth,
  type RowState,
  type OpenShieldMessage,
} from '../platform/messages';
import type { WriterResponse } from '../platform/writer';
import { createLoadQueue, type LoadMessage } from './load-queue';
import { createHider } from './hider';
import { createShieldButton } from './shield-button';

interface TrackerOptions {
  spa?: boolean;
  onHealth?: (health: HomeHealth) => void;
  registerRows?: (read: (epoch: number, ids: string[]) => RowState[] | undefined) => void;
  trace?: Trace;
  registerRestore?: (action: (id: string, epoch: number) => void) => void;
  registerFullStop?: (stop: () => void) => void;
  document: Document;
  window: Window;
  clock: Clock;
  loadId: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
  send: (message: LoadMessage | HealthMessage | OpenShieldMessage) => Promise<WriterResponse>;
}

interface Binding {
  node: Element;
  id: string;
  observer?: IntersectionObserver;
  timer?: number;
  shield?: ReturnType<typeof createShieldButton>;
}

function qualifies(event: Event) {
  if (event instanceof KeyboardEvent)
    return !event.repeat && (event.key === 'Enter' || event.key === ' ');
  return (
    event instanceof MouseEvent &&
    (event.type === 'click' ? event.button === 0 : event.button === 1)
  );
}

export function startTracker({
  spa = false,
  onHealth,
  registerRows,
  trace,
  registerFullStop,
  registerRestore,
  document: doc,
  window: win,
  clock,
  loadId,
  signal,
  isCurrent,
  send,
}: TrackerOptions) {
  const entered = clock.now();
  let initialGrid: Element | undefined;
  let initialNodes: Map<Element, string> | undefined;
  let settled = false;
  let ready = false;
  let settleTimer: number | undefined;
  let preview: { element: Element; binding: Binding } | undefined;
  const bindings = new WeakMap<Element, Binding>();
  const active = new Set<Binding>();
  const countedIds = new Set<string>();
  const clicked = new Set<string>();
  const watched = new Set<string>();
  const shielded = new Set<string>();
  const opening = new Set<string>();
  const snapshot = new Set<string>();
  let hider: ReturnType<typeof createHider> | undefined;
  const listeners = new AbortController();
  let grid: Element | undefined;
  let dwellMs: number | undefined;
  let shieldEnabled = false;
  let stopped = false;
  let pageHidden = false;
  let flushTimer: number | undefined;

  const current = () => !stopped && !signal.aborted && isCurrent();
  const visible = () => !pageHidden && !doc.hidden && doc.visibilityState === 'visible';
  const excluded = (id: string) =>
    snapshot.has(id) ||
    countedIds.has(id) ||
    clicked.has(id) ||
    watched.has(id) ||
    shielded.has(id);

  let epoch: number | undefined;
  registerRows?.((version, ids) =>
    current() && version === epoch
      ? ids.map((id) => (hider?.hasRemoved(id) ? 'hidden' : snapshot.has(id) ? null : 'next'))
      : undefined,
  );
  const restored = new Map<string, number>();
  registerRestore?.((id, version) =>
    guarded(() => {
      if (epoch === undefined) restored.set(id, version);
      else if (epoch === version && hider) {
        hider.exempt(id);
        health.refresh();
      }
    }),
  );
  const queue = createLoadQueue({
    loadId,
    clock,
    send,
    isCurrent: current,
    onStop(reason) {
      // Health is independent of the tracking toggle, even on a disabled load.
      if (reason === 'storage_full') return stopAndRestore(reason);
      if (reason === 'failure') return stopAndRestore();
      onHealth?.({ loadId, status: 'paused', reason: 'disabled' });
      stop();
    },
    onEnabled({
      epoch: version,
      hiddenIds,
      shieldEnabled: allowShield,
      dwellMs: dwell,
      visibleFloor,
    }) {
      guarded(() => {
        epoch = version;
        onHealth?.({ loadId, status: 'ok' });
        dwellMs = dwell;
        shieldEnabled = allowShield;
        for (const id of hiddenIds) {
          if (!excluded(id) && restored.get(id) !== epoch) snapshot.add(id);
        }
        if (snapshot.size) {
          hider = createHider({
            document: doc,
            timers: win,
            visibleFloor,
            hiddenIds: [...snapshot],
            guarded,
            suppress: (cards) => {
              trace?.('hide', { count: cards.length });
              queue.suppress(cards);
            },
            unhide: (card) => {
              trace?.('exempt', { code: 'unhide' });
              queue.exempt(card, 'unhide');
            },
            onManualRestore: () => health.refresh(),
            onFailOpen(code) {
              trace?.('feed.failOpen', { code }, 'warn');
              onHealth?.({ loadId, status: 'paused', reason: code });
              for (const binding of active) syncShield(binding);
            },
          });
        }
        // The grid may have changed while waiting for the worker.
        if (hider || shieldEnabled) health.refresh();
        else for (const binding of active) observe(binding);
        if (!current()) return;
        scheduleFlush(IMPRESSION_FLUSH_MS);
      });
    },
  });

  function scheduleFlush(delay: number) {
    flushTimer = win.setTimeout(
      () =>
        guarded(() => {
          scheduleFlush(queue.periodic());
        }),
      delay,
    );
  }

  function guarded(action: () => void) {
    if (!current()) return;
    try {
      action();
    } catch {
      health.fail('tracker-error');
    }
  }

  function cancel(binding: Binding) {
    if (binding.timer !== undefined) {
      win.clearTimeout(binding.timer);
      trace?.('dwell.cancel');
    }
    binding.timer = undefined;
  }

  function disconnect(binding: Binding) {
    cancel(binding);
    binding.observer?.disconnect();
    binding.observer = undefined;
  }

  function removeShield(binding: Binding) {
    binding.shield?.destroy();
    binding.shield = undefined;
  }

  function syncShield(binding: Binding) {
    const { node } = binding;
    // Clones can inherit an empty light-DOM host without its shadow or listeners.
    for (const host of node.querySelectorAll(':scope > [data-newhome-ui="shield"]')) {
      if (host !== binding.shield?.host) host.remove();
    }
    if (!shieldEnabled || node.hasAttribute('hidden') || node.classList.contains('newhome-hidden'))
      return removeShield(binding);
    if (binding.shield?.host.parentNode === node) return;
    removeShield(binding);
    binding.shield = createShieldButton(node, () =>
      guarded(() => {
        const card = readCurrent(binding);
        if (card && binding.shield?.host.parentNode === node && !opening.has(card.videoId))
          void launch(binding, card);
      }),
    );
  }

  async function launch(binding: Binding, card: CardInfo) {
    const { videoId } = card;
    opening.add(videoId);
    let reply: unknown;
    try {
      // Window creation cannot be replayed safely, even on a lost reply.
      reply = await send({ v: MESSAGE_VERSION, type: 'openShield', videoId });
    } catch {
      reply = undefined;
    } finally {
      opening.delete(videoId);
    }
    guarded(() => {
      const result = readShieldResult(reply);
      trace?.(
        'shield.open',
        { code: result.ok ? 'ok' : result.reason },
        result.ok ? 'info' : 'warn',
      );
      if (result.ok) {
        if (shielded.has(videoId)) return;
        shielded.add(videoId);
        finishId(videoId);
        trace?.('exempt', { code: 'shield' });
        queue.exempt(card, 'shield');
      } else if (readCurrent(binding)) {
        binding.shield?.fail(result.reason);
      }
    });
  }

  function stop(exiting = false) {
    if (stopped) return;
    stopped = true;
    if (!exiting) queue.close();
    win.clearTimeout(settleTimer);
    initialNodes = undefined;
    initialGrid = undefined;
    preview = undefined;
    hider?.destroy();
    snapshot.clear();
    listeners.abort();
    win.clearTimeout(flushTimer);
    for (const binding of active) {
      disconnect(binding);
      removeShield(binding);
    }
    active.clear();
    countedIds.clear();
    clicked.clear();
    watched.clear();
    shielded.clear();
    opening.clear();
    grid = undefined;
  }

  function finishId(id: string) {
    for (const binding of active) {
      if (binding.id === id) disconnect(binding);
    }
  }

  function exempt(card: CardInfo, reason: 'click' | 'watched') {
    const seen = reason === 'click' ? clicked : watched;
    if (seen.has(card.videoId)) return;
    seen.add(card.videoId);
    finishId(card.videoId);
    hider?.exempt(card.videoId);
    trace?.('exempt', { code: reason });
    queue.exempt(card, reason);
  }

  function readCurrent(binding: Binding) {
    const { node, id } = binding;
    if (bindings.get(node) !== binding || !node.isConnected || !grid?.contains(node)) return;
    const parsed = parseCard(node);
    return parsed.kind === 'video' && parsed.card.videoId === id ? parsed.card : undefined;
  }

  function observe(binding: Binding) {
    if (dwellMs === undefined || !visible() || binding.observer || excluded(binding.id)) return;
    // Per-binding observers give queued notifications an unambiguous generation,
    // even when the same element returns to the same ID before delivery.
    const observer = new IntersectionObserver((entries) => guarded(() => update(entries)), {
      threshold: IMPRESSION_INTERSECTION,
    });
    binding.observer = observer;
    observer.observe(binding.node);

    function update(entries: IntersectionObserverEntry[]) {
      if (binding.observer !== observer) return;
      for (const entry of entries) {
        if (
          !visible() ||
          !entry.isIntersecting ||
          entry.intersectionRatio < IMPRESSION_INTERSECTION ||
          entry.boundingClientRect.width <= 0 ||
          entry.boundingClientRect.height <= 0
        ) {
          cancel(binding);
        } else if (binding.timer === undefined) {
          const timer = win.setTimeout(
            () =>
              guarded(() => {
                if (binding.timer !== timer || binding.observer !== observer) return;
                // A below-threshold record may be waiting in the browser's delivery queue.
                update(observer.takeRecords());
                if (binding.timer !== timer) return;
                if (!visible() || excluded(binding.id)) return cancel(binding);
                // A frame can be pending at the exact dwell boundary.
                if (
                  health
                    .pendingChanges()
                    .some(
                      (r) =>
                        (changedVideoLink(r) && binding.node.contains(r.target)) ||
                        [...r.removedNodes].some((n) => n.contains(binding.node)),
                    )
                )
                  return cancel(binding);
                const card = readCurrent(binding);
                if (!card) return cancel(binding);
                if (card.watched) return exempt(card, 'watched');
                binding.timer = undefined;
                trace?.('dwell.count');
                countedIds.add(binding.id);
                finishId(binding.id);
                queue.impression(card);
              }),
            dwellMs,
          );
          binding.timer = timer;
          trace?.('dwell.start');
        }
      }
    }
  }

  function stabilize() {
    if (ready || !current()) return;
    settled = true;
    health.refresh();
  }

  function reconcile(scan: GridScan) {
    if (!current()) return;
    const removed = scan.changes.flatMap((record) => [...record.removedNodes]);
    const recycled = scan.changes.filter(changedVideoLink);
    for (const binding of active) {
      const { node, id } = binding;
      if (
        grid !== scan.grid ||
        scan.cards.get(node)?.videoId !== id ||
        removed.some((parent) => parent.contains(node)) ||
        recycled.some((record) => node.contains(record.target))
      ) {
        disconnect(binding);
        removeShield(binding);
        bindings.delete(node);
        active.delete(binding);
      }
    }
    grid = scan.grid;
    if (!ready) {
      if (!scan.confirmed) return;
      // A cached SPA grid may already have its old continuation.
      if (!settled && (spa || !scan.continuation)) {
        if (settleTimer === undefined) settleTimer = win.setTimeout(stabilize, GRID_SETTLE_MS);
        // Keep click targets live during hydration, without starting dwell or hiding.
        for (const [node, card] of scan.cards)
          if (!bindings.has(node)) {
            const binding = { node, id: card.videoId };
            bindings.set(node, binding);
            active.add(binding);
          }
        return;
      }
      win.clearTimeout(settleTimer);
      ready = true;
      if (spa) {
        initialGrid = grid;
        initialNodes = new Map([...scan.cards].map(([node, card]) => [node, card.videoId]));
      }
    }
    let replaced = false;
    if (initialNodes) {
      if (clock.now() - entered > SPA_REPLACEMENT_MS) initialNodes = undefined;
      else if (
        initialGrid !== grid ||
        [...initialNodes].filter(([node, id]) => scan.cards.get(node)?.videoId !== id).length >
          initialNodes.size / 2
      ) {
        replaced = true;
        initialNodes = undefined;
      }
      if (!initialNodes) initialGrid = undefined;
    }
    for (const card of scan.cards.values()) {
      if (card.watched) exempt(card, 'watched');
    }
    hider?.reconcile(scan, replaced);
    if (!scan.confirmed) return;
    queue.start(Array.from(scan.cards.values(), (card) => card.videoId));
    for (const [node, card] of scan.cards) {
      let binding = bindings.get(node);
      if (!binding) {
        binding = { node, id: card.videoId };
        bindings.set(node, binding);
        active.add(binding);
      }
      syncShield(binding);
      observe(binding);
    }
    if (
      typeof __NEWHOME_TEST_HOOK__ !== 'undefined' &&
      __NEWHOME_TEST_HOOK__ &&
      dwellMs !== undefined &&
      scan.started !== undefined &&
      !doc.documentElement.dataset.newhomePass
    ) {
      const elapsed = performance.now() - scan.started;
      doc.documentElement.dataset.newhomePass = JSON.stringify({
        elapsed,
        parsed: new Set([...scan.cards.values()].map((card) => card.videoId)).size,
        observed: [...active].filter((binding) => binding.observer).length,
        shields: [...active].filter((binding) => binding.shield).length,
      });
    }
  }

  function pointerOut(event: PointerEvent) {
    guarded(() => {
      if (!(event.target instanceof Element)) return;
      if (
        preview?.element.contains(event.target) &&
        !(event.relatedTarget instanceof Node && preview.element.contains(event.relatedTarget))
      )
        preview = undefined;
      for (const target of event.composedPath()) {
        if (!(target instanceof Element)) continue;
        const binding = bindings.get(target);
        if (!binding) continue;
        const element = cardPreview(target, event);
        preview = element ? { element, binding } : undefined;
        return;
      }
    });
  }

  function activate(event: Event) {
    guarded(() => {
      if (!qualifies(event) || !(event.target instanceof Element)) return;
      const path = event.composedPath();
      if (
        path.some((target) => target instanceof Element && target.hasAttribute('data-newhome-ui'))
      )
        return;
      for (const target of path) {
        if (!(target instanceof Element)) continue;
        const binding = bindings.get(target);
        if (!binding) continue;
        // A keyboard activation can beat the next frame after YouTube reuses a card.
        if (!target.isConnected || !grid?.contains(target)) return;
        const parsed = parseCard(target);
        if (parsed.kind === 'video' && isVideoActivation(target, event.target, parsed.card.videoId))
          exempt(parsed.card, 'click');
        return;
      }
      const associated = preview?.element.contains(event.target) ? preview : undefined;
      const id = previewActivation(event.target, associated?.element);
      if (!id) return;
      const binding = associated?.binding ?? [...active].find((b) => b.id === id);
      if (!binding || !active.has(binding) || (id !== 'associated' && binding.id !== id)) return;
      const card = readCurrent(binding);
      if (card) exempt(card, 'click');
    });
  }

  function visibility() {
    guarded(() => {
      if (!visible()) {
        for (const binding of active) disconnect(binding);
        queue.flush();
      } else {
        for (const binding of active) observe(binding);
      }
    });
  }

  function exit() {
    // A click can navigate away before hydration. Preserve that intent without
    // turning the cached grid into a freshness sample.
    if (!stopped && !ready && clicked.size) queue.start([]);
    queue.exit();
    stop(true);
    health.destroy();
    signal.removeEventListener('abort', exit);
  }

  const opts = { signal: listeners.signal, capture: true };
  for (const type of ['click', 'auxclick', 'keydown']) doc.addEventListener(type, activate, opts);
  doc.addEventListener('pointerout', pointerOut, opts);
  if (spa)
    win.addEventListener(
      'yt-page-data-updated',
      () => {
        if (!ready && settleTimer !== undefined) {
          win.clearTimeout(settleTimer);
          settleTimer = win.setTimeout(stabilize, 0);
        }
      },
      opts,
    );
  doc.addEventListener('visibilitychange', visibility, opts);
  win.addEventListener(
    'pagehide',
    () => {
      pageHidden = true;
      visibility();
    },
    opts,
  );
  win.addEventListener(
    'pageshow',
    () => {
      pageHidden = false;
      visibility();
    },
    opts,
  );

  const health = startHealth({
    trace,
    document: doc,
    loadId,
    signal,
    isCurrent,
    send,
    timers: win,
    onScan: reconcile,
    provisional: () => spa && !ready,
    onFailure(reason) {
      onHealth?.({ loadId, status: 'degraded', reason });
      stop();
    },
  });
  function stopAndRestore(reason = 'tracker-error') {
    if (!current()) return;
    onHealth?.(
      reason === 'storage_full'
        ? { loadId, status: 'paused', reason }
        : { loadId, status: 'degraded', reason },
    );
    health.destroy();
    try {
      stop();
    } finally {
      rollback(doc);
    }
  }
  registerFullStop?.(() => stopAndRestore('storage_full'));
  if (signal.aborted) exit();
  else signal.addEventListener('abort', exit, { once: true });
  return exit;
}
