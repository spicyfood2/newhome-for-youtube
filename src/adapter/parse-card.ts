import { isValidVideoId, normalizeChannelField, utf8ByteLength } from '../core/model';
import { MAX_CHANNEL_FIELD_BYTES } from '../core/settings';
import { YOUTUBE_ORIGIN } from '../platform/auth';
import { selectors as s } from './selectors';

export interface CardInfo {
  readonly videoId: string;
  readonly title: string;
  readonly ch: string | null;
  readonly chn: string | null;
  readonly watched: boolean;
}

export type CardResult =
  { kind: 'video'; card: CardInfo } | { kind: 'ignored' } | { kind: 'unknown' };

function linkUrl(anchor: Element | null): URL | null {
  return parseUrl(anchor?.getAttribute('href'));
}

function parseUrl(href: string | null | undefined): URL | null {
  if (!href) return null;
  try {
    const url = new URL(href, YOUTUBE_ORIGIN);
    return url.origin === YOUTUBE_ORIGIN &&
      url.protocol === 'https:' &&
      !url.username &&
      !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}

function channelKey(anchor: Element | null): string | null {
  const url = linkUrl(anchor);
  if (!url) return null;
  const id = /^\/channel\/(UC[A-Za-z0-9_-]{22})\/?$/.exec(url.pathname);
  if (id) return id[1] ?? null;
  const segment = /^\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  if (!segment) return null;
  try {
    const handle = decodeURIComponent(segment);
    return /^@[\p{L}\p{M}\p{N}._·-]+$/u.test(handle) &&
      utf8ByteLength(handle) <= MAX_CHANNEL_FIELD_BYTES
      ? handle
      : null;
  } catch {
    return null;
  }
}

function ignoredUrl(url: URL | null): boolean {
  return (
    !!url &&
    (url.pathname.startsWith('/shorts/') ||
      url.pathname === '/playlist' ||
      (url.pathname === '/watch' && url.searchParams.has('list')))
  );
}

function videoId(url: URL | null): string | null {
  if (url?.pathname !== '/watch') return null;
  const ids = url.searchParams.getAll('v');
  return ids.length === 1 && isValidVideoId(ids[0]) ? ids[0] : null;
}

// The final DOM alone cannot distinguish A → B → A in one mutation batch.
export function changedVideoLink(record: MutationRecord): boolean {
  if (record.attributeName !== 'href' || !(record.target instanceof Element)) return false;
  const link = record.target;
  return (
    (link.matches(s.modern.title) ||
      link.matches(s.modern.thumbnail) ||
      link.matches(s.legacy.title) ||
      link.matches(s.legacy.thumbnail)) &&
    videoId(parseUrl(record.oldValue)) !== videoId(linkUrl(link))
  );
}

/** Only the two links used by parseCard can activate a video. Nested controls win. */
export function isVideoActivation(entry: Element, target: Element, id: string): boolean {
  if (!entry.contains(target) || target.closest(s.activationControl)) return false;
  const link = target.closest('a');
  const root = entry.matches(s.videoRoot) ? entry : entry.querySelector(s.videoRoot);
  if (!root || !link) return false;
  const layout = root.matches(s.modern.root) ? s.modern : s.legacy;
  return (
    (link === root.querySelector(layout.title) ||
      link === (root.matches(s.metadataRoot) ? entry : root).querySelector(layout.thumbnail)) &&
    videoId(linkUrl(link)) === id
  );
}

// The floating player is outside the card. A present link must itself be
// a valid single-video target, even if we also know the pointer's origin.
export function previewActivation(target: Element, associated?: Element) {
  const preview = target.closest(s.preview);
  if (!preview || target.closest(s.activationControl)) return;
  const link = target.closest('a');
  if (!link) return preview === associated ? 'associated' : undefined;
  const url = linkUrl(link);
  return !ignoredUrl(url) ? videoId(url) : undefined;
}

function incomplete(entry: Element): CardResult {
  // Format links can arrive before the title or thumbnail has its final class.
  for (const link of entry.querySelectorAll(s.formatLink)) {
    if (ignoredUrl(linkUrl(link))) return { kind: 'ignored' };
  }
  return { kind: 'unknown' };
}

export function parseCard(entry: Element): CardResult {
  if (entry.matches(s.ignored) || entry.querySelector(s.ignored)) return { kind: 'ignored' };

  const roots = entry.querySelectorAll(s.videoRoot);
  const self = entry.matches(s.videoRoot);
  if (roots.length + Number(self) !== 1) return incomplete(entry);
  const root = self ? entry : roots.item(0);
  const layout = root.matches(s.modern.root) ? s.modern : s.legacy;

  const heading = root.querySelector(layout.title);
  const thumbnail = (root.matches(s.metadataRoot) ? entry : root).querySelector(layout.thumbnail);
  const titleUrl = linkUrl(heading);
  const thumbnailUrl = linkUrl(thumbnail);
  if (ignoredUrl(titleUrl) || ignoredUrl(thumbnailUrl)) return { kind: 'ignored' };
  if (!heading && !thumbnail) return incomplete(entry);
  // Some paginated cards hydrate the tooltip before the formatted text.
  const title = heading?.textContent.trim() || heading?.getAttribute('title')?.trim();
  const id = videoId(titleUrl);
  if (!title || !id || (thumbnail?.hasAttribute('href') && videoId(thumbnailUrl) !== id)) {
    return { kind: 'unknown' };
  }

  const metadata = root.querySelector(layout.channel);
  const anchor = metadata?.querySelector(s.channelLink) ?? null;
  const name = anchor ?? metadata?.querySelector(s.channelText);
  return {
    kind: 'video',
    card: {
      videoId: id,
      title,
      ch: channelKey(anchor),
      chn: normalizeChannelField(name?.textContent),
      watched: !!root.querySelector(s.watched),
    },
  };
}
