// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findHomeGrid, inspectGrid, isEnglish } from '../../src/adapter/page';
import { shell, signedInIds } from '../fixtures/hydration';
import { parseCard } from '../../src/adapter/parse-card';

const fixture = readFileSync(
  path.resolve(import.meta.dirname, '../fixtures/youtube/2026-12-27-home.html'),
  'utf8',
);
const doc = new DOMParser().parseFromString(fixture, 'text/html');
const grid = findHomeGrid(doc)!;
const { entries, continuation, hasNudge } = inspectGrid(grid);

function modern() {
  return entries[0]!.cloneNode(true) as Element;
}

describe('dated homepage fixture', () => {
  it('preserves top-level entries and recognizes the continuation boundary', () => {
    expect(entries).toHaveLength(11);
    expect(continuation).toBe(grid.querySelector('ytd-continuation-item-renderer'));
    expect(continuation).not.toBeNull();
    expect(hasNudge).toBe(false);
    expect(isEnglish(doc)).toBe(true);
  });

  it('extracts exact fields for four modern cards and one legacy card', () => {
    expect(entries.slice(0, 5).map(parseCard)).toEqual(
      [
        {
          videoId: 'vid00000001',
          title: 'Sample Engineering Deep Dive',
          ch: '@samplehandle',
          chn: 'Sample Handle Channel',
          watched: false,
        },
        {
          videoId: 'vid00000002',
          title: 'Understanding Browser Extensions',
          ch: 'UC1234567890abcdefghijkl',
          chn: 'UC Canonical Channel',
          watched: false,
        },
        {
          videoId: 'vid00000003',
          title: 'Already Watched Video',
          ch: '@watchedchannel',
          chn: 'Watched Channel',
          watched: true,
        },
        {
          videoId: 'vid00000004',
          title: 'Unattributed Channel Card',
          ch: null,
          chn: 'Plain Text Channel Name',
          watched: false,
        },
        {
          videoId: 'vid00000005',
          title: 'Legacy Grid Media Card',
          ch: '@legacyhandle',
          chn: 'Legacy Handle',
          watched: false,
        },
      ].map((card) => ({ kind: 'video', card })),
    );
  });

  it('ignores the ad, Mix, live card, Shorts item, Shorts shelf and post', () => {
    expect(entries.slice(5).map(parseCard)).toEqual(Array(6).fill({ kind: 'ignored' }));
  });

  it('re-reads progress and video identity on a recycled legacy card', () => {
    const card = entries[4]!.cloneNode(true) as Element;
    const root = card.querySelector('ytd-rich-grid-media')!;
    root
      .querySelector('#thumbnail')!
      .append(doc.createElement('ytd-thumbnail-overlay-resume-playback-renderer'));
    for (const link of root.querySelectorAll('[href^="/watch"]')) {
      link.setAttribute('href', 'https://www.youtube.com/watch?x=1&v=A-_00000000&t=3');
    }
    expect(parseCard(root)).toMatchObject({
      kind: 'video',
      card: { videoId: 'A-_00000000', watched: true },
    });
  });

  it.each([
    'ytd-upcoming-event-text-renderer',
    'ytd-promoted-sparkles-web-renderer',
    'ytd-backstage-post-thread-renderer',
    'ytd-reel-shelf-renderer',
  ])('prioritizes %s over an embedded video', (tag) => {
    const wrapper = doc.createElement(tag);
    wrapper.append(modern());
    expect(parseCard(wrapper)).toEqual({ kind: 'ignored' });
  });

  it('uses badge structure instead of matching title words', () => {
    const entry = modern();
    entry.querySelector('h3 a')!.textContent = '  How to mix LIVE audio for upcoming Shorts  ';
    expect(parseCard(entry)).toMatchObject({
      kind: 'video',
      card: { title: 'How to mix LIVE audio for upcoming Shorts' },
    });
    entry.querySelector('badge-shape')!.setAttribute('aria-label', 'Upcoming');
    expect(parseCard(entry)).toEqual({ kind: 'ignored' });
  });

  it.each([
    '/watch?v=vid00000001&list=PL123',
    '/watch?list=RD123&v=vid00000001',
    '/playlist?list=PL123',
    '/shorts/vid00000001',
  ])('excludes %s without other markers', (href) => {
    const entry = modern();
    entry.querySelector('h3 a')!.setAttribute('href', href);
    expect(parseCard(entry)).toEqual({ kind: 'ignored' });
  });
});

describe('untrusted or incomplete markup', () => {
  it.each(['/shorts/vid00000001', 'https://www.youtube.com/playlist?list=PL123'])(
    'recognizes an incomplete lockup by its format link %s',
    (href) => {
      const entry = modern();
      const link = doc.createElement('a');
      link.setAttribute('href', href);
      entry.querySelector('yt-lockup-view-model')!.replaceChildren(link);
      expect(parseCard(entry).kind).toBe('ignored');
    },
  );

  it('does not combine a nested second card with the outer title', () => {
    const entry = modern();
    const root = entry.querySelector('yt-lockup-view-model')!;
    root.querySelector('yt-content-metadata-view-model')!.replaceWith(entries[1]!.cloneNode(true));
    expect(parseCard(entry).kind).toBe('unknown');
  });

  it.each([
    '/watch?v=1234567890',
    '/watch?v=123456789012',
    '/watch?v=1234567890!',
    '/watch?v=vid00000001&v=vid00000001',
    '/watch',
    '/other?v=vid00000001',
    '//example.invalid/watch?v=vid00000001',
    'https://[',
    'http://www.youtube.com/watch?v=vid00000001',
  ])('rejects %s even without a competing thumbnail', (href) => {
    const entry = modern();
    entry.querySelector('a.ytLockupViewModelContentImage')!.remove();
    entry.querySelector('h3 a')!.setAttribute('href', href);
    expect(parseCard(entry)).toEqual({ kind: 'unknown' });
  });

  it.each(['legacy', 'modern', 'metadata'])(
    'reads late %s titles without borrowing text from recycled links',
    (layout) => {
      const legacy = layout === 'legacy';
      const root = document.createElement(
        legacy
          ? 'ytd-rich-grid-media'
          : layout === 'metadata'
            ? 'yt-lockup-metadata-view-model'
            : 'yt-lockup-view-model',
      );
      const metadata = document.createElement(legacy ? 'div' : 'yt-lockup-metadata-view-model');
      const heading = document.createElement('h3');
      const title = document.createElement('a');
      const thumb = document.createElement('a');
      if (legacy) {
        title.id = 'video-title-link';
        thumb.id = 'thumbnail';
      } else thumb.className = 'ytLockupViewModelContentImage';
      title.setAttribute('href', '/watch?v=vid00000001');
      thumb.setAttribute('href', '/watch?v=vid00000001');
      root.append(thumb);
      if (layout === 'metadata') root.append(heading);
      else {
        root.append(metadata);
        metadata.append(heading);
      }
      heading.append(title);
      expect(parseCard(root).kind).toBe('unknown');
      title.title = '  A late title ';
      expect(parseCard(root)).toMatchObject({ card: { title: 'A late title' } });
      title.textContent = 'Visible title';
      expect(parseCard(root)).toMatchObject({ card: { title: 'Visible title' } });
      thumb.setAttribute('href', '/watch?v=vid00000002');
      expect(parseCard(root).kind).toBe('unknown');
    },
  );

  it('leaves conflicting IDs, empty titles and unfamiliar elements unknown', () => {
    const entry = modern();
    const heading = entry.querySelector('h3 a')!;
    heading.setAttribute('href', '/watch?v=vid00000002');
    expect(parseCard(entry).kind).toBe('unknown');
    heading.setAttribute('href', '/watch?v=vid00000001');
    heading.textContent = '  ';
    expect(parseCard(entry).kind).toBe('unknown');
    expect(parseCard(doc.createElement('future-video'))).toEqual({ kind: 'unknown' });
  });

  it.each([
    ['/@Example.1/?feature=featured#about', '@Example.1'],
    ['/channel/UC1234567890abcdefghijkl?x=1', 'UC1234567890abcdefghijkl'],
    ['/%40%C3%A9cho', '@écho'],
    ['/@bad%2Fpath', null],
    ['/@%ZZ', null],
    ['/@', null],
    ['/c/Display', null],
    ['/@' + '界'.repeat(22), null],
    ['/channel/UCshort', null],
    ['https://elsewhere.invalid/@other', null],
  ])('canonicalizes channel %s independently of display name', (href, ch) => {
    const entry = modern();
    entry.querySelector('yt-content-metadata-view-model a')!.setAttribute('href', href!);
    expect(parseCard(entry)).toMatchObject({
      kind: 'video',
      card: { ch, chn: 'Sample Handle Channel' },
    });
  });

  it('truncates text at code point boundaries and never merges by name', () => {
    const entry = entries[3]!.cloneNode(true) as Element;
    const span = entry.querySelector('span')!;
    for (const name of ['🙂'.repeat(16), '界'.repeat(21)]) {
      span.textContent = '  ' + name + '🙂  ';
      expect(parseCard(entry)).toMatchObject({ kind: 'video', card: { ch: null, chn: name } });
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(64);
    }
    span.textContent = ' ';
    expect(parseCard(entry)).toMatchObject({ kind: 'video', card: { ch: null, chn: null } });
  });
});

it('keeps YouTube renderer and view-model selectors in selectors.ts across src', () => {
  const src = path.resolve(import.meta.dirname, '../../src');
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (file === path.join('adapter', 'selectors.ts') || !/\.(ts|css|html)$/.test(file)) continue;
    expect(readFileSync(path.join(src, file), 'utf8'), file).not.toMatch(
      /\b(?:ytd-|ytm-|yt-[\w-]+-view-model|ytLockup|ytBadgeShape|badge-shape)/,
    );
  }
});

it('matches signed-in UK dark Home counts and canonical links after stamping', () => {
  const page = new DOMParser().parseFromString(shell, 'text/html');
  expect(isEnglish(page)).toBe(true);
  expect(page.documentElement.hasAttribute('dark')).toBe(true);
  expect(findHomeGrid(page)).toBeNull();
  page.body.append(page.querySelector<HTMLTemplateElement>('#home')!.content.cloneNode(true));
  const home = findHomeGrid(page)!;
  const { entries, continuation } = inspectGrid(home);
  expect(continuation?.parentNode).toBe(home.querySelector('#contents'));
  const results = entries.map(parseCard);
  expect(results.filter((r) => r.kind === 'ignored')).toHaveLength(3);
  expect(results.filter((r) => r.kind === 'unknown')).toHaveLength(0);
  expect(results.filter((r) => r.kind === 'video').map((r) => r.card)).toMatchObject(
    signedInIds.map((videoId, i) => ({ videoId, ch: '@demo' + (i + 1), watched: false })),
  );
});

it.each([
  'yt-thumbnail-overlay-progress-bar-view-model',
  'ytd-thumbnail-overlay-resume-playback-renderer',
])('distinguishes %s from decorative playback progress', (marker) => {
  const card = modern();
  const thumb = card.querySelector('yt-thumbnail-view-model')!;
  thumb.append(document.createElement('progress'), document.createElement('ytd-video-preview'));
  expect(parseCard(card)).toMatchObject({ card: { watched: false } });
  thumb.append(document.createElement(marker));
  expect(parseCard(card)).toMatchObject({ card: { watched: true } });
});

it('splits a rich shelf without hiding its siblings or counting nested continuations', () => {
  const root = document.createElement('div');
  const section = document.createElement('ytd-rich-section-renderer');
  const shelf = document.createElement('ytd-rich-shelf-renderer');
  root.append(section, document.createElement('tp-yt-paper-spinner'));
  section.append(shelf);
  shelf.append(
    modern(),
    entries[1]!.cloneNode(true),
    document.createElement('ytd-continuation-item-renderer'),
  );
  const scan = inspectGrid(root);
  expect(scan.continuation).toBeNull();
  expect(scan.entries.map((node) => parseCard(node).kind)).toEqual(['video', 'video']);
  shelf.setAttribute('is-shorts', '');
  expect(inspectGrid(root).entries.map((node) => parseCard(node).kind)).toEqual(['ignored']);
});
