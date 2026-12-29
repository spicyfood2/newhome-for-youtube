import { boundedTitle } from '../core/model';
import type { Clock } from '../core/clock';
import {
  IMPRESSION_FLUSH_MS,
  isDwellMs,
  isVisibleFloor,
  MAX_IMPRESSION_BATCH_ITEMS,
  MAX_SERVED_BATCH_IDS,
  MAX_SUPPRESSED_BATCH_IDS,
} from '../core/settings';
import {
  MESSAGE_VERSION,
  type ExemptMessage,
  type GetLoadSnapshotMessage,
  type ImpressionItem,
  type ImpressionsMessage,
  type ServedMessage,
  type SuppressedMessage,
} from '../platform/messages';
import type { WriterResponse } from '../platform/writer';

export type LoadMessage =
  GetLoadSnapshotMessage | ServedMessage | ExemptMessage | ImpressionsMessage | SuppressedMessage;
type Action = Pick<ExemptMessage, 'videoId' | 'ch' | 'chn' | 'reason'>;
interface QueueOptions {
  loadId: string;
  clock: Clock;
  send: (message: LoadMessage) => Promise<WriterResponse>;
  isCurrent: () => boolean;
  onEnabled: (snapshot: Extract<WriterResponse, { type: 'getLoadSnapshot' }>) => void;
  onStop: (reason: 'disabled' | 'failure' | 'storage_full') => void;
}

/** One queue per route entry. Only the pump can assign a sequence number. */
export function createLoadQueue({
  loadId,
  clock,
  send,
  isCurrent,
  onEnabled,
  onStop,
}: QueueOptions) {
  const base = { v: MESSAGE_VERSION, loadId } as const;
  const pending = new Map<string, ImpressionItem>();
  const actions: Action[] = [];
  const suppressed = new Map<string, string>();
  let initial: string[] | undefined;
  let epoch: number | undefined;
  let seq = 0;
  let inFlight = false;
  let closed = false;
  let draining = false;
  const live = () => !closed && (draining || isCurrent());
  let flushMode: 'periodic' | 'immediate' | undefined;
  let lastFlush = -Infinity;

  function close() {
    closed = true;
    actions.length = 0;
    suppressed.clear();
    pending.clear();
    initial = undefined;
  }

  function stop(reason: 'disabled' | 'failure' | 'storage_full' = 'failure') {
    close();
    if (!draining) onStop(reason);
  }

  function next(): LoadMessage | undefined {
    if (!initial) return;
    if (epoch === undefined) return { ...base, type: 'getLoadSnapshot' };
    if (seq === 0) return { ...base, type: 'served', epoch, seq, videoIds: initial };
    const action = actions.shift();
    if (action) return { ...base, type: 'exempt', epoch, seq: seq++, ...action };
    if (suppressed.size) {
      const videoIds: string[] = [];
      const titles: string[] = [];
      for (const [id, title] of suppressed) {
        titles.push(title);
        videoIds.push(id);
        suppressed.delete(id);
        if (videoIds.length === MAX_SUPPRESSED_BATCH_IDS) break;
      }
      return { ...base, type: 'suppressed', epoch, seq: seq++, videoIds, titles };
    }
    if (!flushMode || !pending.size) return;
    lastFlush = clock.now();
    const items: ImpressionItem[] = [];
    for (const [id, item] of pending) {
      items.push(item);
      pending.delete(id);
      if (items.length === MAX_IMPRESSION_BATCH_ITEMS) break;
    }
    if (flushMode === 'periodic' || !pending.size) flushMode = undefined;
    return { ...base, type: 'impressions', epoch, seq: seq++, items };
  }

  async function deliver(message: LoadMessage) {
    let response: WriterResponse | undefined;
    // An absent reply can mean the worker committed before the port closed.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // An ambiguous snapshot retry must never register a load again after deletion.
        response = await send(
          attempt && message.type === 'getLoadSnapshot' ? { ...message, retry: true } : message,
        );
      } catch {
        response = undefined;
      }
      if (!live()) return;
      if (response) break;
    }
    if (!response) {
      // Only data batches may be lost. Their sequence remains consumed.
      if (message.type !== 'impressions' && message.type !== 'suppressed') return stop();
    } else if (response.storageFull) {
      return stop('storage_full');
    } else if (!response.ok || response.type !== message.type) {
      return stop();
    } else if (response.type === 'getLoadSnapshot') {
      if (!response.enabled) return stop('disabled');
      if (!Number.isSafeInteger(response.epoch) || response.epoch < 1) return stop();
      epoch = response.epoch;
      if (!isDwellMs(response.dwellMs) || !isVisibleFloor(response.visibleFloor)) return stop();
      if (!draining) onEnabled(response);
    } else if (response.type === 'served') {
      seq = 1;
    }
    inFlight = false;
    pump();
  }

  function pump() {
    if (inFlight || !live()) return;
    const message = next();
    if (!message) {
      if (draining) close();
      return;
    }
    inFlight = true;
    void deliver(message).catch(() => stop());
  }

  function flush(mode: 'periodic' | 'immediate') {
    if (closed || !pending.size) return;
    if (mode === 'immediate' || !flushMode) flushMode = mode;
    pump();
  }

  return {
    start(ids: Iterable<string>) {
      if (closed || draining || initial) return;
      initial = [...new Set(ids)].slice(0, MAX_SERVED_BATCH_IDS);
      pump();
    },
    impression({ videoId, ch, chn, title }: ImpressionItem) {
      const label = boundedTitle(title);
      if (!closed && !draining)
        pending.set(videoId, { videoId, ch, chn, ...(label && { title: label }) });
    },
    suppress(cards: Iterable<Pick<ImpressionItem, 'videoId' | 'title'>>) {
      if (closed || draining) return;
      for (const { videoId, title } of cards) {
        pending.delete(videoId);
        suppressed.set(videoId, boundedTitle(title));
      }
      if (!pending.size) flushMode = undefined;
      pump();
    },
    exempt({ videoId, ch, chn }: ImpressionItem, reason: ExemptMessage['reason']) {
      if (closed || draining) return;
      pending.delete(videoId);
      if (!pending.size) flushMode = undefined;
      actions.push({ videoId, ch, chn, reason });
      pump();
    },
    periodic() {
      const remaining = IMPRESSION_FLUSH_MS - (clock.now() - lastFlush);
      if (remaining > 0) return remaining;
      flush('periodic');
      return IMPRESSION_FLUSH_MS;
    },
    flush: () => flush('immediate'),
    close,
    exit() {
      // Only the sealed queue outlives the route. Never call back into the old DOM.
      if (closed || draining) return;
      if (
        !initial ||
        (!actions.length && !suppressed.size && !pending.size && !(inFlight && seq > 0))
      )
        return close();
      draining = true;
      flushMode = 'immediate';
      pump();
    },
  };
}
