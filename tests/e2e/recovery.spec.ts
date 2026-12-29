import { replaceFeed } from '../fixtures/hydration';
import { execFileSync } from 'node:child_process';
import { audit, focused, themes, youtubeTheme } from './accessibility';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import type { StatsDays } from '../../src/core/model';
import type { NewHomeMessage } from '../../src/platform/messages';

const root = path.resolve(import.meta.dirname, '../..');
const output = path.join(root, '.output-e2e');
const extension = path.join(output, 'chrome-mv3');
const home = 'https://www.youtube.com/';
const source = fs.readFileSync(
  path.join(root, 'tests/fixtures/youtube/2026-12-27-home.html'),
  'utf8',
);
const entry = source.match(/<ytd-rich-item-renderer[\s\S]*?<\/ytd-rich-item-renderer>/)![0];
const marker = 'ytd-continuation-item-renderer';
const id = (n: number) => 'vid' + String(n).padStart(8, '0');
const host = '[data-newhome-ui]';
const recovery = '[data-newhome-ui=recovery]';
const hidden = '.newhome-hidden';
const uiOrHidden = host + ',' + hidden;
type Probe = typeof globalThis & { chrome: typeof browser; log: NewHomeMessage[] };
let context: BrowserContext;
let worker: Worker;
let profile: string;
let page: Page;
let fixture: string;
const unexpected: string[] = [];

// Synthetic batches keep YouTube's lockup and continuation structure. A hostile
// document rule catches controls accidentally mounted outside the shadow tree.
function grid(count: number, loader = true) {
  const cards = Array.from({ length: count }, (_, i) =>
    entry
      .replaceAll(id(1), id(i + 1))
      .replaceAll('Sample Engineering Deep Dive', 'Local video ' + (i + 1)),
  ).join('');
  return source
    .replace(
      /(<div id="contents">)[\s\S]*?(<\/div>\s*<\/ytd-rich-grid-renderer>)/,
      '$1' + cards + (loader ? '<' + marker + '></' + marker + '>' : '') + '$2',
    )
    .replace(
      '</head>',
      '<style>button,dialog{display:none!important} ytd-rich-item-renderer{display:block;height:120px}</style></head>',
    );
}

test.beforeAll(async () => {
  test.setTimeout(60000);
  execFileSync(process.execPath, [path.join(root, 'node_modules/wxt/bin/wxt.mjs'), 'build'], {
    cwd: root,
    stdio: 'pipe',
    env: { ...process.env, NEWHOME_TEST_HOOK: '1', NEWHOME_OUT_DIR: '.output-e2e' },
  });
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-recovery-'));
  context = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--no-first-run',
    ],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  await context.route('**/*', (route) => {
    const req = route.request();
    if (
      req.url() === home &&
      req.isNavigationRequest() &&
      req.resourceType() === 'document' &&
      !req.frame().parentFrame()
    )
      return route.fulfill({ body: fixture, contentType: 'text/html; charset=utf-8' });
    if (req.url().startsWith('chrome-extension:')) return route.continue();
    unexpected.push(req.url());
    return route.abort();
  });
  await worker.evaluate(() => {
    const p = globalThis as Probe;
    p.log = [];
    p.chrome.runtime.onMessage.addListener((msg, sender) => {
      if (sender.url?.startsWith('https://www.youtube.com/')) p.log.push(msg as NewHomeMessage);
    });
  });
});
test.beforeEach(async () => {
  page = await context.newPage();
  page.on('pageerror', (e) => unexpected.push(e.message));
});
test.afterEach(async () => {
  await page.close();
  expect(unexpected).toEqual([]);
});
test.afterAll(async () => {
  await context?.close();
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(output, { recursive: true, force: true });
});

async function seed(numbers: number[], count: number, loader = true, progressive = false) {
  fixture = grid(count, loader);
  await worker.evaluate(async (ids) => {
    const p = globalThis as Probe;
    p.log = [];
    const now = Date.now();
    await p.chrome.storage.local.set({
      hiddenIndex: Object.fromEntries(ids.map((key) => [key, now])),
      exemptIndex: {},
      receipts: {},
      'stats:days': {},
      ...Object.fromEntries(
        ids.map((key) => [
          'v:' + key,
          { n: 3, c: 3, l: now, f: now, hc: null, ch: null, chn: null },
        ]),
      ),
    });
  }, numbers.map(id));
  await page.goto(home);
  if (progressive) {
    await page.waitForFunction(() => !!document.documentElement.dataset.newhomeRouteState);
    await page.waitForTimeout(190);
    await page.evaluate(replaceFeed, { first: 1, count: 20 });
  }
  await expect.poll(async () => (await traffic()).some((m) => m.type === 'served')).toBe(true);
}
const traffic = () => worker.evaluate(() => (globalThis as Probe).log);
function state() {
  return worker.evaluate(async () => {
    const local = (globalThis as Probe).chrome.storage.local;
    const data = await local.get(null);
    const hides = Object.values(data['stats:days'] as StatsDays).reduce(
      (n, day) => n + day.hides,
      0,
    );
    return {
      hides,
      exempt: data.exemptIndex,
      hidden: data.hiddenIndex,
      localText: JSON.stringify(data).includes('Local video'),
    };
  });
}
async function navigate(url: string) {
  await page.evaluate((url) => {
    history.pushState({}, '', url);
    window.dispatchEvent(new Event('yt-navigate-finish'));
  }, url);
}
async function append(numbers: number[], split = false) {
  await page.evaluate(
    async ({ ids, marker, split }) => {
      for (const key of ids) {
        const boundary = document.querySelector(marker)!;
        const card = document.querySelector('ytd-rich-item-renderer')!.cloneNode(true) as Element;
        for (const link of card.querySelectorAll('a[href^="/watch"]'))
          link.setAttribute('href', '/watch?v=' + key);
        boundary.before(card);
        if (split) await new Promise((resolve) => setTimeout(resolve, 20));
        boundary.replaceWith(document.createElement(marker));
      }
    },
    { ids: numbers.map(id), marker, split },
  );
}

test('keyboard dialog restores one then all, keeps focus and persists only local exemptions', async () => {
  await seed([1, 2, 3], 11);
  await expect(page.locator(hidden)).toHaveCount(3);
  await expect.poll(async () => (await state()).hides).toBe(3);
  const show = page.getByRole('button', { name: '3 hidden · Show' });
  const dialog = page.getByRole('dialog', { name: 'This is what we removed' });
  const close = page.getByRole('button', { name: 'Close' });
  const all = page.getByRole('button', { name: 'Unhide all' });
  await show.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(close).toBeFocused();
  await expect(dialog.getByText('Sample Handle Channel')).toHaveCount(3);
  await expect(dialog.locator('[src],[href]')).toHaveCount(0);
  await page.keyboard.press('Shift+Tab');
  await expect(all).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(show).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Unhide Local video 1' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator(hidden)).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Unhide Local video 2' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(all).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator(recovery + ',' + hidden)).toHaveCount(0);
  await expect(page.locator('a[href="/watch?v=' + id(2) + '"]').first()).toBeFocused();
  await expect.poll(state).toEqual({
    hides: 3,
    exempt: { [id(1)]: 'u', [id(2)]: 'u', [id(3)]: 'u' },
    hidden: {},
    localText: false,
  });
  // Legacy labels may travel only in this local repair batch. After
  // Unhide, neither the store (above) nor other messages retain them.
  const log = await traffic();
  expect(log.filter((m) => m.type === 'suppressed')).toMatchObject([
    {
      videoIds: [id(1), id(2), id(3)],
      titles: ['Local video 1', 'Local video 2', 'Local video 3'],
    },
  ]);
  expect(JSON.stringify(log.filter((m) => m.type !== 'suppressed'))).not.toContain('Local video');
  await page.reload();
  await expect
    .poll(async () => (await traffic()).filter((m) => m.type === 'served').length)
    .toBe(2);
  await expect(page.locator(recovery + ',' + hidden)).toHaveCount(0);
});

test('axe and keyboard navigation from the feed through the indicator and removed panel', async () => {
  await seed([1, 2], 10);
  const show = page.getByRole('button', { name: '2 hidden · Show' });
  const dismiss = page.getByRole('button', { name: 'Dismiss hidden video indicator' });
  const dialog = page.getByRole('dialog', { name: 'This is what we removed' });
  const close = page.getByRole('button', { name: 'Close' });
  const bar = page.locator(recovery + ' aside');
  const lastLink = page.locator('ytd-rich-item-renderer a').last();
  await lastLink.focus();
  await page.keyboard.press('Tab');
  for (const theme of themes) {
    await youtubeTheme(page, theme, bar);
    await focused(show);
    await audit(page, 'Indicator ' + theme, recovery);
    await page.keyboard.press('Enter');
    await youtubeTheme(page, theme, dialog);
    await focused(close);
    await audit(page, 'Removed panel ' + theme, recovery);
    await page.keyboard.press('Tab');
    await focused(dialog.getByRole('button', { name: 'Unhide Local video 1' }));
    await page.keyboard.press('Shift+Tab');
    await focused(close);
    await page.keyboard.press('Space');
    await focused(show);
  }
  await page.keyboard.press('Tab');
  await focused(dismiss);
  await page.keyboard.press('Space');
  await expect(bar).toHaveCount(0);
  await expect(lastLink).toBeFocused();
});

test('dismissal is load-local, /watch and degradation restore the grid even with a modal open', async () => {
  await seed([1, 10], 9);
  await page.getByRole('button', { name: 'Dismiss hidden video indicator' }).press('Enter');
  await append([10]);
  await expect(page.locator(hidden)).toHaveCount(2);
  await expect(page.locator(recovery)).toHaveCount(0);
  await expect.poll(async () => (await state()).hides).toBe(2);
  for (const action of ['route', 'degrade']) {
    await navigate('/watch?v=' + id(1));
    await expect(page.locator(uiOrHidden)).toHaveCount(0);
    await navigate('/');
    await page.getByRole('button', { name: '2 hidden · Show' }).press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    if (action === 'degrade')
      await page.evaluate(() => {
        document.documentElement.lang = 'de';
      });
  }
  await expect(page.locator(uiOrHidden)).toHaveCount(0);
  await expect(page.locator('ytd-rich-item-renderer').first()).toBeVisible();
  expect((await state()).hides).toBe(2);
});

test('seven visible items recover to eight on the third batch, leaving the guard disarmed', async () => {
  await seed([1, 9, 10], 8);
  await expect(page.locator(hidden)).toHaveCount(1);
  await append([9], true);
  await append([10, 11]);
  await expect(page.locator(hidden)).toHaveCount(3);
  await page.waitForTimeout(5200);
  await expect(page.locator(hidden)).toHaveCount(3);
  const impressions = (await traffic()).flatMap((m) =>
    m.type === 'impressions' ? m.items.map((item) => item.videoId) : [],
  );
  expect(impressions).toContain(id(2));
  for (const n of [1, 9, 10]) expect(impressions).not.toContain(id(n));
});

test('split and merged continuation batches reach cap, restore immediately and leave batch four alone', async () => {
  await seed([1, 9, 10, 11, 12], 8);
  await expect(page.locator(hidden)).toHaveCount(1);
  await append([9], true);
  await expect(page.locator(hidden)).toHaveCount(2);
  await append([10, 11]);
  await expect(page.locator(recovery + ',' + hidden)).toHaveCount(0, { timeout: 1500 });
  await append([12]);
  await expect(page.locator('ytd-rich-item-renderer')).toHaveCount(12);
  await expect(page.locator(recovery + ',' + hidden)).toHaveCount(0);
  await expect(page.locator('[data-newhome-ui=shield]').first()).toBeAttached();
  expect((await state()).exempt).toEqual({});
  expect((await traffic()).flatMap((m) => (m.type === 'suppressed' ? m.videoIds : []))).toEqual([
    id(1),
    id(9),
  ]);
});

test('no arrivals and repeated movement of the same boundary still time out', async () => {
  await seed([1, 9], 8);
  await expect(page.locator(hidden)).toHaveCount(1);
  await page.getByRole('button', { name: '1 hidden · Show' }).press('Space');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.locator(marker).evaluate((node) => node.parentNode!.appendChild(node));
  await expect(page.locator(recovery + ',' + hidden)).toHaveCount(0, { timeout: 6500 });
  await append([9]);
  await expect(page.locator(recovery + ',' + hidden)).toHaveCount(0);
  await expect(page.locator('[data-newhome-ui=shield]').first()).toBeAttached();
  expect((await state()).exempt).toEqual({});
});

test('a missing boundary fails open below eight without phantom suppression', async () => {
  await seed([1], 8, false);
  await page.waitForTimeout(1600);
  await expect(page.locator(recovery + ',' + hidden)).toHaveCount(0);
  await expect(page.locator('[data-newhome-ui=shield]')).toHaveCount(8);
  expect((await traffic()).some((m) => m.type === 'suppressed')).toBe(false);
  expect((await state()).hides).toBe(0);
});

for (const marker of [
  'yt-thumbnail-overlay-progress-bar-view-model',
  'ytd-thumbnail-overlay-resume-playback-renderer',
])
  test('late ' + marker + ' restores a hidden card once', async () => {
    await seed([1], 12);
    const card = page.locator('ytd-rich-item-renderer').first();
    await expect(card).toHaveClass(/newhome-hidden/);
    await card.evaluate((node, tag) => {
      const thumb = node.querySelector('yt-thumbnail-view-model')!;
      thumb.append(document.createElement(tag));
    }, marker);
    await expect(card).toBeVisible();
    await expect.poll(async () => (await state()).exempt).toMatchObject({ [id(1)]: 'w' });
    await card.evaluate((node) => node.append(document.createElement('span')));
    await navigate('/watch?v=' + id(2));
    const log = await traffic();
    expect(log.filter((m) => m.type === 'exempt')).toMatchObject([
      { videoId: id(1), reason: 'watched' },
    ]);
    expect(log.filter((m) => m.type === 'impressions')).toEqual([]);
  });

test('progressive three-card hydration serves twenty once and retains hiding', async () => {
  await seed([1], 3, false, true);
  await expect(page.locator(hidden)).toHaveCount(1);
  await expect(page.locator('[data-newhome-ui=shield]')).toHaveCount(19);
  expect((await traffic()).filter((m) => m.type === 'served')).toMatchObject([
    { seq: 0, videoIds: Array.from({ length: 20 }, (_, i) => id(i + 1)) },
  ]);
});

test('SPA return ignores cached continuation and drops early replaced indicator rows', async () => {
  await seed([1, 21, 41], 12);
  await expect(page.locator(hidden)).toHaveCount(1);
  await navigate('/watch?v=' + id(2));
  await navigate('/');
  await page.waitForTimeout(100);
  await page.evaluate(replaceFeed, { first: 21, count: 12 });
  await page.evaluate(() => window.dispatchEvent(new Event('yt-page-data-updated')));
  await expect(page.locator(hidden)).toHaveCount(1);
  const batches = (await traffic()).filter((m) => m.type === 'served');
  expect(batches).toHaveLength(2);
  expect(batches[1]).toMatchObject({
    seq: 0,
    videoIds: Array.from({ length: 12 }, (_, i) => id(21 + i)),
  });
  await page.evaluate(replaceFeed, { first: 41, count: 12 });
  await expect(page.locator('.newhome-hidden h3 a')).toHaveAttribute('href', '/watch?v=' + id(41));
  await expect(page.getByRole('button', { name: '1 hidden · Show' })).toBeVisible();
  expect((await traffic()).filter((m) => m.type === 'served')).toHaveLength(2);
});

test('a non-Shorts shelf hides individual items and keeps its other videos visible', async () => {
  await seed([1], 12);
  await page.evaluate(() => {
    const contents = document.querySelector('#contents')!;
    const section = document.createElement('ytd-rich-section-renderer');
    const shelf = document.createElement('ytd-rich-shelf-renderer');
    section.append(shelf);
    shelf.append(...[...contents.children].slice(0, 3));
    contents.prepend(section);
  });
  await expect(page.locator('ytd-rich-shelf-renderer [data-newhome-ui=shield]')).toHaveCount(2);
  await expect(page.locator('ytd-rich-shelf-renderer .newhome-hidden')).toHaveCount(1);
  await expect(page.locator('ytd-rich-shelf-renderer ytd-rich-item-renderer').nth(1)).toBeVisible();
});
