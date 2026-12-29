import type { GridScan } from '../adapter/health';
import { FEED_BOUNDARY_SETTLE_MS, FEED_MAX_BATCHES, FEED_STALL_MS } from '../core/settings';

type Feed = Pick<GridScan, 'continuation' | 'feedEvents' | 'cards' | 'grid'>;
export type FeedFailure = 'stall' | 'batch-cap' | 'missing-boundary';

// YouTube's continuation renderer provides a boundary element, not a stable pagination token.
// Require both a new boundary and new top-level video IDs. Neither alone buys more time.
export function createFeedGuard(
  timers: Pick<Window, 'setTimeout' | 'clearTimeout'>,
  visibleFloor: number,
  failOpen: (reason: FeedFailure) => void,
) {
  const markers = new WeakSet<Element>();
  const seen = new Set<string>();
  let grid: Element | undefined;
  let batches = 0;
  let fresh = false;
  let waiting = false;
  let stopped = false;
  let stall: number | undefined;
  let missing: number | undefined;

  function cancel() {
    timers.clearTimeout(stall);
    timers.clearTimeout(missing);
    stall = missing = undefined;
    fresh = waiting = false;
  }

  function destroy() {
    stopped = true;
    cancel();
    seen.clear();
    grid = undefined;
  }

  function trip(reason: FeedFailure) {
    if (stopped) return;
    destroy();
    failOpen(reason);
  }

  function update(scan: Feed, visible: number, hiding: boolean) {
    if (stopped) return;
    const { continuation, feedEvents, cards } = scan;
    const low = hiding && visible < visibleFloor;
    const previous = batches;
    if (grid !== scan.grid) {
      grid = scan.grid;
      fresh = false;
    } else if (waiting) {
      for (const event of feedEvents) {
        if (typeof event === 'string') {
          if (!seen.has(event)) fresh = true;
          seen.add(event);
        } else if (!markers.has(event)) {
          markers.add(event);
          if (fresh) batches++;
          fresh = false;
        }
      }
    }
    if (continuation) markers.add(continuation);
    for (const card of cards.values()) seen.add(card.videoId);
    if (!low) return cancel();
    if (batches >= FEED_MAX_BATCHES) return trip('batch-cap');
    waiting = true;
    // A replacement can span separate observer deliveries. Give removal a
    // short settling window without extending the absolute starvation timer.
    if (continuation) {
      timers.clearTimeout(missing);
      missing = undefined;
    } else if (missing === undefined) {
      missing = timers.setTimeout(() => trip('missing-boundary'), FEED_BOUNDARY_SETTLE_MS);
    }
    if (stall === undefined || batches !== previous) {
      timers.clearTimeout(stall);
      stall = timers.setTimeout(() => trip('stall'), FEED_STALL_MS);
    }
  }
  return { update, destroy };
}
