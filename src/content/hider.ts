import { setHidden, type GridScan } from '../adapter/health';
import type { CardInfo } from '../adapter/parse-card';
import { createFeedGuard, type FeedFailure } from './feed-guard';
import { createIndicator } from './indicator';

interface Options {
  document: Document;
  timers: Pick<Window, 'setTimeout' | 'clearTimeout'>;
  hiddenIds: readonly string[];
  visibleFloor: number;
  guarded: (action: () => void) => void;
  suppress: (cards: CardInfo[]) => void;
  onFailOpen: (reason: FeedFailure) => void;
  onManualRestore?: () => void;
  unhide: (card: CardInfo) => void;
}

const hiddenClass = 'newhome-hidden';

export function createHider({
  document: doc,
  timers,
  hiddenIds,
  visibleFloor,
  guarded,
  suppress,
  unhide,
  onFailOpen,
  onManualRestore,
}: Options) {
  const eligible = new Set(hiddenIds);
  const owned = new Map<Element, string>();
  // One row per video for the load, including videos virtualized out of the grid.
  const removed = new Map<string, CardInfo>();
  let ui: ReturnType<typeof createIndicator> | undefined;
  let dismissed = false;
  let stopped = false;
  const guard = createFeedGuard(timers, visibleFloor, (reason) =>
    guarded(() => {
      destroy();
      onFailOpen(reason);
    }),
  );

  function removeUI() {
    ui?.destroy();
    ui = undefined;
  }

  function destroy() {
    if (stopped) return;
    stopped = true;
    guard.destroy();
    for (const node of owned.keys()) setHidden(node, false);
    owned.clear();
    eligible.clear();
    removed.clear();
    removeUI();
  }

  function render() {
    if (dismissed || !removed.size) return removeUI();
    ui ??= createIndicator(
      doc,
      (ids) => guarded(() => restore(ids, true)),
      () =>
        guarded(() => {
          dismissed = true;
          removeUI();
        }),
    );
    ui.update(removed);
  }

  function restore(ids: string[], manual: boolean) {
    if (stopped) return;
    const restored = new Set<string>();
    for (const id of ids) {
      eligible.delete(id);
      const card = removed.get(id);
      if (!card) continue;
      removed.delete(id);
      restored.add(id);
      if (manual) unhide(card);
    }
    if (!restored.size) return;
    let link: HTMLElement | null = null;
    for (const [node, id] of owned) {
      if (!restored.has(id)) continue;
      setHidden(node, false);
      owned.delete(node);
      if (node.isConnected) link ??= node.querySelector<HTMLElement>('a[href]');
    }
    render();
    if (manual && !removed.size) link?.focus();
    if (manual) onManualRestore?.();
  }

  function reconcile(scan: GridScan, replaced = false) {
    if (stopped) return;
    for (const [node, id] of owned) {
      if (scan.cards.get(node)?.videoId === id && eligible.has(id) && !node.hasAttribute('hidden'))
        continue;
      setHidden(node, false);
      owned.delete(node);
    }

    if (replaced) {
      const survivors = new Set(owned.values());
      for (const id of removed.keys()) if (!survivors.has(id)) removed.delete(id);
      render();
    }

    const candidates = new Map<Element, string>();
    let visible = 0;
    // A clone can inherit our CSS class without inheriting its node binding.
    for (const node of scan.cards.keys()) {
      if (!owned.has(node) && node.classList.contains(hiddenClass)) setHidden(node, false);
    }
    for (const [node, card] of scan.cards) {
      if (node.hasAttribute('hidden')) continue;
      // Count rendered grid items, including those below the viewport. Read
      // visibility together before writing classes to avoid layout thrashing.
      if (!owned.has(node) && node.checkVisibility?.({ checkVisibilityCSS: true }) === false)
        continue;
      if (eligible.has(card.videoId)) candidates.set(node, card.videoId);
      else visible++;
    }
    guard.update(scan, visible, candidates.size > 0 || removed.size > 0);
    if (stopped) return;

    // Do not count tentative suppressions during an incomplete initial page.
    if (!scan.continuation && visible < visibleFloor && !removed.size) return;
    const additions: CardInfo[] = [];
    for (const [node, id] of candidates) {
      owned.set(node, id);
      if (!node.classList.contains(hiddenClass)) setHidden(node, true);
      if (!removed.has(id)) {
        const card = scan.cards.get(node)!;
        removed.set(id, card);
        additions.push(card);
      }
    }
    if (additions.length) {
      render();
      suppress(additions);
    }
  }

  return {
    reconcile,
    destroy,
    hasRemoved: (id: string) => removed.has(id),
    exempt: (id: string) => restore([id], false),
  };
}
