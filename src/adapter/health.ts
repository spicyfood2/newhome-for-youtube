import { ZERO_VALID_PARSE_TIMEOUT_MS } from '../core/settings';
import { isCode, validTag, type Trace } from '../core/diagnostics';
import { MESSAGE_VERSION, type HealthMessage } from '../platform/messages';
import { findHomeGrid, inspectGrid, isEnglish } from './page';
import { parseCard, type CardInfo } from './parse-card';
import { ancestorAttributes, observedAttributes, selectors } from './selectors';

export interface GridScan {
  started?: number;
  grid: Element;
  cards: ReadonlyMap<Element, CardInfo>;
  confirmed: boolean;
  changes: readonly MutationRecord[];
  continuation: Element | null;
  // Insertion order matters when multiple pages arrive in one observer callback.
  feedEvents: readonly (string | Element)[];
}

interface HealthOptions {
  trace?: Trace;
  document: Document;
  loadId: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
  send: (message: HealthMessage) => Promise<unknown> | void;
  timers: Pick<Window, 'setTimeout' | 'clearTimeout'>;
  provisional?: () => boolean;
  onScan?: (scan: GridScan) => void;
  onFailure?: (reason: string) => void;
}

const UI_HOST = '[data-newhome-ui]';

function bestEffort(action: () => void) {
  try {
    action();
  } catch {
    // A single broken node or extension API must not block the rest of teardown.
  }
}

export function rollback(doc: Document) {
  bestEffort(() => {
    for (const node of doc.querySelectorAll('.newhome-hidden')) {
      bestEffort(() => node.classList.remove('newhome-hidden'));
    }
  });
  bestEffort(() => {
    for (const host of doc.querySelectorAll(UI_HOST)) bestEffort(() => host.remove());
  });
}

// Attribute records have only the old value. Match our exact transition so
// YouTube's own class changes (even on the same node) still cause a scan.
const writes = new WeakMap<Element, (string | null)[]>();
export function setHidden(node: Element, hidden: boolean) {
  if (node.classList.contains('newhome-hidden') === hidden) return;
  if (node.isConnected) {
    const previous = writes.get(node) ?? [];
    previous.push(node.getAttribute('class'));
    writes.set(node, previous);
  }
  node.classList.toggle('newhome-hidden', hidden);
  // A disconnected observer will never consume its final teardown records.
  if (writes.has(node)) queueMicrotask(() => writes.delete(node));
}

function isPageChange(record: MutationRecord): boolean {
  if (record.attributeName === 'class' && record.target instanceof Element) {
    const previous = writes.get(record.target);
    if (previous && previous[0] === record.oldValue) {
      previous.shift();
      if (!previous.length) writes.delete(record.target);
      return false;
    }
  }
  if (record.target.parentElement?.closest(UI_HOST)) return false;
  if (record.target instanceof Element && record.target.matches(UI_HOST)) return false;
  if (record.type !== 'childList') return true;
  return [...record.addedNodes, ...record.removedNodes].some(
    (node) => !(node instanceof Element && node.matches(UI_HOST)),
  );
}

export function startHealth({
  trace,
  document: doc,
  loadId,
  signal,
  isCurrent,
  send,
  timers,
  onScan,
  provisional,
  onFailure,
}: HealthOptions) {
  let stopped = false;
  let lastStatus: HealthMessage['status'] | undefined;
  let observer: MutationObserver | undefined;
  let deadline: number | undefined;
  let watchedGrid: Element | undefined;
  // watchedGrid can be reset while reparenting. Only the first mount gets a grace period.
  let mounted = false;
  const win = doc.defaultView!;
  let frame: number | undefined;
  const pending: MutationRecord[] = [];

  function cancelFrame() {
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    frame = undefined;
  }
  function refresh(expired = false) {
    guarded(() => {
      cancelFrame();
      pending.push(...(observer?.takeRecords() ?? []).filter(isPageChange));
      const changes = pending.splice(0);
      if (
        watchedGrid &&
        changes.some((r) => r.type === 'childList' && !watchedGrid?.contains(r.target))
      )
        watchedGrid = undefined;
      scan(expired, changes);
    });
  }
  function schedule(records: MutationRecord[]) {
    guarded(() => {
      for (const record of records) if (isPageChange(record)) pending.push(record);
      if (pending.length && frame === undefined) frame = win.requestAnimationFrame(() => refresh());
    });
  }

  function cancelDeadline() {
    if (deadline === undefined) return;
    const id = deadline;
    deadline = undefined;
    bestEffort(() => timers.clearTimeout(id));
  }

  function destroy() {
    if (stopped) return;
    stopped = true;
    cancelFrame();
    pending.length = 0;
    cancelDeadline();
    bestEffort(() => observer?.disconnect());
    signal.removeEventListener('abort', destroy);
    watchedGrid = undefined;
  }

  function current() {
    return !signal.aborted && isCurrent();
  }

  function report(status: HealthMessage['status'], reason?: string) {
    if (lastStatus === status || !current()) return;
    lastStatus = status;
    trace?.(
      'adapter.health',
      { code: isCode(reason) ? reason : status },
      status === 'ok' ? 'info' : 'warn',
    );
    // The worker may be unavailable during an extension reload. Do not recurse.
    bestEffort(() => {
      void Promise.resolve(
        send({ v: MESSAGE_VERSION, type: 'health', loadId, status, ...(reason ? { reason } : {}) }),
      ).catch(() => {});
    });
  }

  function fail(reason: string) {
    if (stopped) return;
    destroy();
    if (onFailure) bestEffort(() => onFailure(reason));
    if (!current()) return;
    rollback(doc);
    report('degraded', reason);
  }

  function watch(grid: Element) {
    if (watchedGrid === grid) return;
    observer ??= new MutationObserver(schedule);
    observer.disconnect();
    observer.observe(grid, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeOldValue: true,
      attributeFilter: observedAttributes,
    });
    // Observe the path to the root so grid/ancestor replacement is visible
    // without watching unrelated subtrees across the whole document.
    for (let parent = grid.parentElement; parent; parent = parent.parentElement) {
      observer.observe(parent, {
        childList: true,
        attributeFilter: ancestorAttributes,
      });
    }
    watchedGrid = grid;
  }

  function armDeadline() {
    if (deadline !== undefined) return;
    const id = timers.setTimeout(() => {
      if (deadline !== id) return;
      deadline = undefined;
      refresh(true);
    }, ZERO_VALID_PARSE_TIMEOUT_MS);
    deadline = id;
  }

  function scan(expired = false, changes: MutationRecord[] = []) {
    if (!isEnglish(doc)) return fail('unsupported-locale');
    const grid = findHomeGrid(doc);
    if (!grid) {
      if (mounted && provisional?.()) {
        observer?.disconnect();
        observer = undefined;
        watchedGrid = undefined;
        mounted = false;
      }
      if (mounted || expired) return fail('missing-grid');
      if (!observer) {
        // Polymer may stamp the shell or unhide a cached browse after navigation.
        observer = new MutationObserver(schedule);
        observer.observe(doc.documentElement, {
          childList: true,
          subtree: true,
          attributeFilter: ancestorAttributes,
        });
        armDeadline();
        scan();
      }
      return;
    }
    if (!mounted) {
      mounted = true;
      observer?.disconnect();
      observer = undefined;
      cancelDeadline();
      expired = false;
    }
    watch(grid);

    let unknown = 0;
    const tags = new Set<string>();
    const started =
      typeof __NEWHOME_TEST_HOOK__ !== 'undefined' && __NEWHOME_TEST_HOOK__
        ? performance.now()
        : undefined;
    if (started !== undefined) {
      const data = doc.documentElement.dataset;
      data.newhomeScans = String(Number(data.newhomeScans ?? 0) + 1);
    }
    const { entries, hasNudge, continuation } = inspectGrid(grid);
    const cards = new Map<Element, CardInfo>();
    for (const entry of entries) {
      const result = parseCard(entry);
      if (result.kind === 'video') cards.set(entry, result.card);
      if (result.kind === 'unknown') {
        unknown++;
        if (tags.size < 4) tags.add(validTag(entry.localName) ? entry.localName : 'other');
      }
    }
    trace?.('adapter.parse', {
      matched: cards.size,
      ignored: entries.length - cards.size - unknown,
      unknown,
      ...(unknown && { tags: [...tags] }),
    });
    // A bare grid may still be loading. Don't freeze an empty served batch yet.
    const understood = cards.size > 0 || !unknown;
    if (understood) {
      cancelDeadline();
      report('ok');
    } else if (expired) {
      return fail('zero-valid-parses');
    } else {
      armDeadline();
    }
    const feedEvents: (string | Element)[] = [];
    const contents = grid.querySelector(selectors.contents) ?? grid;
    for (const change of changes) {
      if (change.target !== contents) continue;
      for (const node of change.addedNodes) {
        if (!(node instanceof Element)) continue;
        const card = cards.get(node);
        if (card) feedEvents.push(card.videoId);
        else if (node.matches(selectors.continuation)) feedEvents.push(node);
      }
    }
    onScan?.({
      started,
      grid,
      cards,
      confirmed: understood && (entries.length > 0 || hasNudge),
      changes,
      continuation,
      feedEvents,
    });
  }

  function guarded(action: () => void) {
    if (stopped) return;
    if (!current()) return destroy();
    try {
      action();
    } catch {
      fail('adapter-error');
    }
  }

  guarded(() => {
    signal.addEventListener('abort', destroy, { once: true });
    scan();
  });
  return { destroy, fail, refresh: () => refresh(), pendingChanges: () => pending };
}
