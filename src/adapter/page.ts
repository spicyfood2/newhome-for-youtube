import { selectors as s } from './selectors';

export function isEnglish(doc: Document): boolean {
  return /^en(?:-[a-z0-9]{1,8})*$/i.test(doc.documentElement.lang.trim());
}

export function findHomeGrid(doc: Document): Element | null {
  const home = doc.querySelector(s.home);
  // A cached channel grid must not stand in for a missing homepage.
  if (!home && doc.querySelector(s.browse)) return null;
  return (home ?? doc).querySelector(s.grid);
}

export function inspectGrid(grid: Element) {
  const contents = grid.querySelector(s.contents) ?? grid;
  const entries: Element[] = [];
  let hasNudge = false;
  let continuation: Element | null = null;
  for (const entry of contents.children) {
    if (entry.matches(s.infrastructure)) continue;
    if (entry.matches(s.continuation)) {
      continuation = entry;
    } else if (entry.matches(s.nudge) || entry.querySelector(s.nudge)) {
      hasNudge = true;
    } else if (
      entry.matches(s.section) &&
      entry.querySelector(s.shelf) &&
      !entry.querySelector(s.shortsShelf)
    ) {
      const items = [...entry.querySelectorAll(s.shelfItem + ',' + s.videoRoot)].filter(
        (item) =>
          item.closest(s.shelf) && !item.parentElement?.closest(s.shelfItem + ',' + s.videoRoot),
      );
      if (items.length) entries.push(...items);
      else entries.push(entry);
    } else {
      // Include unknown top-level elements. Only querying familiar renderers
      // would silently misclassify a redesigned feed as an empty one.
      entries.push(entry);
    }
  }
  return { entries, hasNudge, continuation };
}

/** Only bridge to a floating preview that took the pointer over this card. */
export function cardPreview(card: Element, event: PointerEvent) {
  const target = event.relatedTarget;
  if (!(target instanceof Element)) return null;
  const preview = target.closest(s.preview);
  if (!preview || card.contains(preview)) return null;
  const { left, right, top, bottom } = card.getBoundingClientRect();
  return event.clientX >= left &&
    event.clientX < right &&
    event.clientY >= top &&
    event.clientY < bottom
    ? preview
    : null;
}
