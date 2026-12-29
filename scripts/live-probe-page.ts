import { findHomeGrid, inspectGrid, isEnglish } from '../src/adapter/page';
import { parseCard } from '../src/adapter/parse-card';
import { selectors } from '../src/adapter/selectors';

// Bundled in memory only. The probe runs in its own isolated world and returns
// fixed labels, aggregate counts and relative timings, never page text or URLs.
if (window === top && location.origin === 'https://www.youtube.com') {
  const timings: { name: string; ms: number; home: boolean }[] = [];
  const home = () => location.pathname === '/';
  function mark(name: string) {
    if (timings.length < 60)
      timings.push({ name, ms: Math.round(performance.now()), home: home() });
  }
  const events = [
    'yt-navigate-start',
    'yt-navigate-finish',
    'popstate',
    'DOMContentLoaded',
    'load',
  ];
  for (const event of events)
    window.addEventListener(event, () => {
      mark(event);
      if (event === 'popstate' || event === 'yt-navigate-start') startSampling();
    });
  document.addEventListener('readystatechange', () => mark(document.readyState));

  let gridSeen = false;
  let until = 0;
  let frame = 0;
  function startSampling() {
    cancelAnimationFrame(frame);
    gridSeen = false;
    until = performance.now() + 22000;
    frame = requestAnimationFrame(sample);
  }
  function sample() {
    if (!home() || performance.now() > until) return;
    const grid = findHomeGrid(document);
    if (grid && !gridSeen) {
      gridSeen = true;
      mark('grid');
    }
    if (grid?.querySelector(selectors.videoRoot)) {
      mark('first-card');
      return;
    }
    if (grid && inspectGrid(grid).hasNudge) return;
    frame = requestAnimationFrame(sample);
  }
  startSampling();

  function inspect() {
    const grid = home() ? findHomeGrid(document) : null;
    const info = grid ? inspectGrid(grid) : null;
    const summary = {
      timings,
      home: home(),
      english: isEnglish(document),
      dark: document.documentElement.hasAttribute('dark'),
      grid: !!grid,
      nudge: !!info?.hasNudge,
      directContinuation: !!info?.continuation?.parentElement?.matches('#contents'),
      cards: 0,
      channels: 0,
      ignored: 0,
      unknown: 0,
      watched: 0,
      watchedCandidates: 0,
      shields: 0,
      hidden: 0,
      preview: false,
      shieldHit: false,
    };
    const previews = [...document.querySelectorAll(selectors.preview)].filter(
      (el) => el.getClientRects().length,
    );
    for (const entry of info?.entries ?? []) {
      const parsed = parseCard(entry);
      if (parsed.kind !== 'video') {
        summary[parsed.kind]++;
        continue;
      }
      summary.cards++;
      if (parsed.card.ch) summary.channels++;
      if (parsed.card.watched) summary.watched++;
      // Broader, independent diagnostic candidates. A human checks whether the
      // indicator really is playback history before proposing a new selector.
      if (entry.querySelector('[class*="progress" i],[role=progressbar],' + selectors.watched))
        summary.watchedCandidates++;
      if (entry.classList.contains('newhome-hidden')) summary.hidden++;
      const host = entry.querySelector('[data-newhome-ui=shield]');
      if (host) summary.shields++;
      const button = host?.shadowRoot?.querySelector('button');
      if (!button) continue;
      const card = entry.getBoundingClientRect();
      if (
        !previews.some((preview) => {
          const r = preview.getBoundingClientRect();
          return (
            r.left < card.right && r.right > card.left && r.top < card.bottom && r.bottom > card.top
          );
        })
      )
        continue;
      summary.preview = true;
      const r = button.getBoundingClientRect();
      const x = r.x + r.width / 2,
        y = r.y + r.height / 2;
      if (
        getComputedStyle(button).opacity === '1' &&
        document.elementFromPoint(x, y) === host &&
        host?.shadowRoot?.elementFromPoint(x, y) === button
      )
        summary.shieldHit = true;
    }
    return summary;
  }
  Object.assign(globalThis, { NEWHOME_LIVE_PROBE: inspect });
}
