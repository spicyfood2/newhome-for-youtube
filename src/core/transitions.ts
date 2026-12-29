import { type ExemptIndex, type HiddenIndex, type VideoRecord, videoStorageKey } from './model';
import { estimateStorageBytes, evaluateHideAdmission, pruneExpiredHides } from './prune';

type Videos = Record<string, VideoRecord>;
type Impression = Pick<VideoRecord, 'ch' | 'chn'> & { readonly videoId: string };

/** Changing duration can shorten a cycle, but cannot revive an already expired one. */
export function expireHides(
  index: HiddenIndex,
  duration: number,
  now: number,
  nextDuration = duration,
) {
  return pruneExpiredHides(index, Math.min(duration, nextDuration), now);
}

/** Also used for partial counts on reset and for immediate exemption. */
export function clearCycles(videos: Videos, ids: Iterable<string>): Videos {
  const changed: Videos = {};
  for (const id of ids) {
    const video = videos[id];
    if (video && (video.c !== 0 || video.hc !== null || video.title !== undefined)) {
      const reset = { ...video, c: 0, hc: null };
      delete reset.title;
      changed[id] = reset;
    }
  }
  return changed;
}

/** A snapshot may lose cycles, never acquire one created after entry. */
export function snapshotCycles(
  active: HiddenIndex,
  exempt: ExemptIndex,
  frozen = active,
): HiddenIndex {
  const cycles: HiddenIndex = {};
  for (const [id, at] of Object.entries(frozen)) {
    if (active[id] === at && exempt[id] === undefined) cycles[id] = at;
  }
  return cycles;
}

export function applyImpressions(
  videos: Videos,
  active: HiddenIndex,
  exempt: ExemptIndex,
  seenIds: readonly string[],
  items: readonly Impression[],
  threshold: number,
  now: number,
) {
  const seen = new Set(seenIds);
  const changed: Videos = {};
  const candidates: string[] = [];
  let inserted = false;
  for (const { videoId: id, ch, chn } of items) {
    if (seen.has(id) || exempt[id] !== undefined || active[id] !== undefined) continue;
    seen.add(id);
    const previous = videos[id];
    if (!previous) inserted = true;
    const c = (previous?.c ?? 0) + 1;
    changed[id] = {
      c,
      n: (previous?.n ?? 0) + 1,
      f: previous?.f ?? now,
      l: now,
      ch: ch ?? previous?.ch ?? null,
      chn: chn ?? previous?.chn ?? null,
      hc: previous?.hc ?? null,
    };
    if (c >= threshold) candidates.push(id);
  }
  return { changed, candidates, inserted, seen: [...seen] };
}

/** Account for each additional protected record and index entry in batch order.
 * Under pressure, the caller supplies the size after discarding disposable videos. */
export function admitHides(
  active: HiddenIndex,
  candidates: readonly string[],
  now: number,
  budget: { storageFull: boolean; bytesInUse: number; softCapBytes: number; disposable?: Videos },
) {
  const hiddenIndex = { ...active };
  let hiddenCount = Object.keys(active).length;
  let { bytesInUse } = budget;
  for (const id of candidates) {
    const video = budget.disposable?.[id];
    if (video) bytesInUse += estimateStorageBytes({ [videoStorageKey(id)]: video });
    // JSON property without enclosing braces, plus a comma after the first entry.
    bytesInUse += estimateStorageBytes({ [id]: now }) + 3 + (hiddenCount ? 1 : 0);
    const result = evaluateHideAdmission({
      bytesInUse,
      storageFull: budget.storageFull,
      hiddenCount,
      softCapBytes: budget.softCapBytes,
    });
    if (!result.allowNewHide) {
      return {
        hiddenIndex,
        storageFull: result.nextStorageFull,
        needsPruning: result.reason === 'soft_cap_reached' && !budget.disposable,
      };
    }
    hiddenIndex[id] = now;
    hiddenCount++;
  }
  return { hiddenIndex, storageFull: budget.storageFull, needsPruning: false };
}

/** hc and the local-day delta must be committed in the same write. */
export function recordSuppressions(videos: Videos, eligible: HiddenIndex, ids: readonly string[]) {
  const changed: Videos = {};
  for (const id of new Set(ids)) {
    const at = eligible[id];
    const video = videos[id];
    if (at !== undefined && video && video.hc !== at) changed[id] = { ...video, hc: at };
  }
  return { changed, hides: Object.keys(changed).length };
}
