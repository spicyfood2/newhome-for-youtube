import { execFileSync } from 'node:child_process';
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
import type { HiddenIndex, LoadReceipt, StatsDays, VideoRecord } from '../../src/core/model';
import type { NewHomeMessage } from '../../src/platform/messages';

const root = path.resolve(import.meta.dirname, '../..');
const output = path.join(root, '.output-e2e');
const extension = path.join(output, 'chrome-mv3');
const origin = 'https://www.youtube.com';
const id = (n: number) => 'vid' + String(n).padStart(8, '0');
const entry = 'ytd-rich-item-renderer';
const fixture = fs
  .readFileSync(path.join(root, 'tests/fixtures/youtube/2026-12-27-home.html'), 'utf8')
  .replace(
    '</head>',
    `<style>
    body{margin:0} ytd-rich-item-renderer{display:block;height:500px;margin-bottom:160px}
    a.ytLockupViewModelContentImage,yt-thumbnail-view-model{display:block;height:90px}
  </style></head>`,
  );
type Probe = typeof globalThis & {
  chrome: typeof browser;
  log: NewHomeMessage[];
  writes: number;
};
let context: BrowserContext;
let page: Page;
let options: Page;
let worker: Worker;
let profile: string;
let initialBytes: number;
let initialCards: Awaited<ReturnType<typeof cardState>>;
const unexpected: string[] = [];

function cardState() {
  return page.locator(entry).evaluateAll((nodes) =>
    nodes.map((node) => ({
      classes: node.className,
      style: node.getAttribute('style'),
      hidden: node.hasAttribute('hidden'),
      display: getComputedStyle(node).display,
      visibility: getComputedStyle(node).visibility,
      height: node.getBoundingClientRect().height,
    })),
  );
}
function messages() {
  return worker.evaluate(() => (globalThis as Probe).log);
}
function storage() {
  return worker.evaluate(async () => {
    const p = globalThis as Probe;
    const local = p.chrome.storage.local;
    const state = await local.get(['receipts', 'exemptIndex']);
    return {
      receipts: state.receipts as Record<string, LoadReceipt>,
      exempt: state.exemptIndex,
      bytes: await local.getBytesInUse(null),
      writes: p.writes,
    };
  });
}
async function navigate(url: string) {
  await page.evaluate((url) => {
    history.pushState({}, '', url);
    window.dispatchEvent(new Event('yt-navigate-finish'));
  }, url);
}
async function waitForLoad(suppression = false) {
  const loadId = await page.evaluate(
    () => JSON.parse(document.documentElement.dataset.newhomeRouteState!).loadId as string,
  );
  await expect
    .poll(async () => (await storage()).receipts[loadId]?.lastSeq)
    .toBe(suppression ? 2 : 1);
  const traffic = (await messages()).filter(
    (m) => 'loadId' in m && m.loadId === loadId && m.type !== 'health',
  );
  expect(traffic).toMatchObject([
    { type: 'getLoadSnapshot' },
    { type: 'served', seq: 0, videoIds: [1, 2, 3, 4, 5].map(id) },
    { type: 'exempt', seq: 1, videoId: id(3), reason: 'watched' },
    ...(suppression ? [{ type: 'suppressed', seq: 2, videoIds: [id(1)] }] : []),
  ]);
  return loadId;
}
let load: string;
let expectSuppression = false;
test.beforeAll(async () => {
  test.setTimeout(60000);
  execFileSync(process.execPath, [path.join(root, 'node_modules/wxt/bin/wxt.mjs'), 'build'], {
    cwd: root,
    stdio: 'pipe',
    env: { ...process.env, NEWHOME_TEST_HOOK: '1', NEWHOME_OUT_DIR: '.output-e2e' },
  });
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-tracker-'));
  context = await chromium.launchPersistentContext(profile, {
    headless: false,
    viewport: { width: 1000, height: 600 },
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--no-first-run',
    ],
  });
  await context.route('**/*', (route) => {
    const req = route.request();
    if (req.url().startsWith('chrome-extension:')) return route.continue();
    if (
      req.url() === origin + '/' &&
      req.isNavigationRequest() &&
      req.resourceType() === 'document'
    )
      return route.fulfill({ body: fixture, contentType: 'text/html; charset=utf-8' });
    unexpected.push(req.url());
    return route.abort();
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  options = await context.newPage();
  await options.goto(new URL('/options.html', worker.url()).href);
  await worker.evaluate(() => {
    const p = globalThis as Probe;
    p.log = [];
    p.writes = 0;
    p.chrome.runtime.onMessage.addListener((msg, sender) => {
      if (sender.url?.startsWith('https://www.youtube.com/')) p.log.push(msg as NewHomeMessage);
    });
    p.chrome.storage.onChanged.addListener(() => {
      p.writes++;
    });
  });
});
test.beforeEach(async () => {
  expectSuppression = false;
  await options.evaluate(async () => {
    const { epoch } = await (globalThis as Probe).chrome.runtime.sendMessage({
      v: 1,
      type: 'getSettings',
    });
    const reply = await (globalThis as Probe).chrome.runtime.sendMessage({
      epoch,
      v: 1,
      type: 'deleteAll',
    });
    if (!reply.ok) throw new Error('reset failed');
  });
  await worker.evaluate(() => {
    const p = globalThis as Probe;
    p.log = [];
    p.writes = 0;
  });
  initialBytes = (await storage()).bytes;
  page = await context.newPage();
  page.on('pageerror', (error) => unexpected.push(error.message));
  // The fixture cancels navigation in bubble phase, after extension capture.
  await page.addInitScript(() => {
    // Catch even transient hiding or re-styling between the before/after snapshots.
    new MutationObserver((records) => {
      for (const record of records) {
        if (
          record.attributeName === 'class' &&
          record.target === document.querySelector('ytd-rich-item-renderer') &&
          document.body.hasAttribute('data-allow-hide')
        )
          continue;
        if (record.target instanceof Element && record.target.closest('ytd-rich-grid-renderer'))
          throw new Error('Unexpected grid mutation: ' + record.attributeName);
      }
    }).observe(document, {
      subtree: true,
      attributeFilter: ['style', 'hidden', 'class', 'aria-hidden'],
    });
    for (const type of ['click', 'auxclick', 'keydown'])
      document.addEventListener(type, (event) => {
        if (event.defaultPrevented) throw new Error('extension cancelled activation');
        event.preventDefault();
      });
  });
  await page.goto(origin + '/');
  await page.bringToFront();
  await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('visible');
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.newhomeRouteState))
    .toBeTruthy();
  load = await waitForLoad();
  initialCards = await cardState();
  expect(initialCards).toHaveLength(10);
  for (const card of initialCards)
    expect(card).toMatchObject({
      hidden: false,
      display: 'block',
      visibility: 'visible',
      height: 500,
    });
});
test.afterEach(async () => {
  try {
    expect(await cardState()).toEqual(initialCards);
    await expect(page.locator('.newhome-hidden,[data-newhome-ui=recovery]')).toHaveCount(0);
    expect((await messages()).filter((m) => m.type === 'suppressed')).toHaveLength(
      expectSuppression ? 1 : 0,
    );
    expect(unexpected).toEqual([]);
  } finally {
    await page.close();
  }
});
test.afterAll(async () => {
  await context?.close();
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(output, { recursive: true, force: true });
});

test('scroll interrupts dwell, then one impression is committed on the 5 s cadence', async () => {
  const start = Date.now();
  await page.waitForTimeout(600);
  await page.evaluate(() => window.scrollTo(0, 660));
  await page.waitForTimeout(2700);
  expect((await storage()).writes).toBe(3);
  await expect.poll(async () => (await storage()).receipts[load]?.seen).toEqual([id(2)]);
  const after = await storage();
  console.log('Tracker profile', {
    initialBytes,
    bytes: after.bytes,
    writes: after.writes,
    elapsedMs: Date.now() - start,
  });
  expect(after.writes).toBe(4);
  expect(after.bytes).toBeGreaterThan(initialBytes);
  expect((await messages()).filter((m) => m.type === 'impressions')).toMatchObject([
    { loadId: load, seq: 2, items: [{ videoId: id(2), ch: 'UC1234567890abcdefghijkl' }] },
  ]);
  await page.waitForTimeout(5100);
  expect((await storage()).writes).toBe(4);
});

for (const refresh of [false, true])
  test(
    'three dwells hide only on the next entry and late watched restores the suppressed card via ' +
      (refresh ? 'Home refresh' : 'watch'),
    async () => {
      const videoId = id(1);
      const readCycle = () =>
        worker.evaluate(async (id) => {
          const key = 'v:' + id;
          const raw = await (globalThis as Probe).chrome.storage.local.get([
            key,
            'hiddenIndex',
            'stats:days',
          ]);
          return {
            video: raw[key] as VideoRecord,
            hiddenAt: (raw.hiddenIndex as HiddenIndex)[id] ?? null,
            hides: Object.values(raw['stats:days'] as StatsDays).reduce(
              (sum, day) => sum + day.hides,
              0,
            ),
          };
        }, videoId);
      const loads = new Set([load]);
      for (let count = 1; count <= 3; count++) {
        // Each real two-second dwell is flushed on route exit, with no injected messages.
        await page.waitForTimeout(2400);
        if (refresh) {
          if (count === 3)
            await page.evaluate(() => document.body.setAttribute('data-allow-hide', ''));
          await page.evaluate(() => {
            window.dispatchEvent(new Event('yt-navigate-start'));
            window.dispatchEvent(new Event('yt-navigate-finish'));
            window.dispatchEvent(new Event('yt-navigate-finish'));
          });
        } else await navigate('/watch?v=' + videoId);
        await expect.poll(async () => (await storage()).receipts[load]?.seen).toEqual([videoId]);
        const cycle = await readCycle();
        expect(cycle.video).toMatchObject({ c: count, n: count });
        if (!refresh || count < 3) expect(cycle.video.hc).toBeNull();
        expect(cycle.hiddenAt).toBe(count === 3 ? cycle.video.l : null);
        if (!refresh || count < 3) expect(cycle.hides).toBe(0);
        if (count === 3) {
          expectSuppression = true;
          await page.evaluate(() => document.body.setAttribute('data-allow-hide', ''));
        }
        if (!refresh) await navigate('/');
        load = await waitForLoad(expectSuppression);
        loads.add(load);
        expect(loads.size).toBe(count + 1);
        if (expectSuppression) {
          expect(await readCycle()).toMatchObject({
            video: { hc: cycle.hiddenAt, n: 3 },
            hides: 1,
          });
          expect((await cardState())[0]).toMatchObject({ display: 'none', height: 0 });
          await expect(page.locator('[data-newhome-ui=recovery]')).toHaveCount(1);
          break;
        }
        expect(await readCycle()).toEqual(cycle);
        expect(await cardState()).toEqual(initialCards);
      }
      const threshold = await storage();
      expect(threshold.writes).toBe(16);
      await page
        .locator('yt-thumbnail-view-model')
        .first()
        .evaluate((node) =>
          node.append(document.createElement('yt-thumbnail-overlay-progress-bar-view-model')),
        );
      await expect.poll(async () => (await storage()).exempt).toMatchObject({ [videoId]: 'w' });
      expect(await readCycle()).toMatchObject({
        video: { c: 0, n: 3, hc: null },
        hiddenAt: null,
        hides: 1,
      });
      const restored = await storage();
      expect(restored.writes).toBe(17);
      console.log('Lifecycle profile', {
        initialBytes,
        thresholdBytes: threshold.bytes,
        restoredBytes: restored.bytes,
        writes: restored.writes,
      });
    },
  );

test('same-node reassignment resets dwell and tab switches with simulated visibility require a fresh dwell', async () => {
  // Playwright keeps document.visibilityState visible even on background tabs.
  // Mirror actual tab switches in the extension's isolated world only.
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  let contextId: number | undefined;
  session.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.origin === 'chrome-extension://' + new URL(worker.url()).host)
      contextId = context.id;
  });
  await session.send('Runtime.enable');
  expect(contextId).toBeDefined();
  async function switchTab(front: Page) {
    await front.bringToFront();
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(front === page);
    const result = await session.send('Runtime.evaluate', {
      contextId,
      expression: `(() => {
        const hidden = !document.hasFocus();
        Object.defineProperties(document, {
          hidden: { configurable: true, value: hidden },
          visibilityState: { configurable: true, value: hidden ? 'hidden' : 'visible' }
        });
        document.dispatchEvent(new Event('visibilitychange'));
        return document.hidden;
      })()`,
    });
    expect(result.result.value).toBe(front !== page);
  }
  await page.waitForTimeout(1100);
  await page
    .locator(entry)
    .first()
    .evaluate((card, newId) => {
      for (const link of card.querySelectorAll('a[href^="/watch"]'))
        link.setAttribute('href', '/watch?v=' + newId);
    }, id(6));
  await page.waitForTimeout(1200);
  await switchTab(options);
  await page.waitForTimeout(2400);
  expect((await storage()).receipts[load]?.seen).toEqual([]);
  await switchTab(page);
  await page.waitForTimeout(1100);
  await switchTab(options);
  expect((await messages()).filter((m) => m.type === 'impressions')).toEqual([]);
  await switchTab(page);
  await page.waitForTimeout(2350);
  await switchTab(options);
  await expect.poll(async () => (await storage()).receipts[load]?.seen).toEqual([id(6)]);
  expect((await messages()).filter((m) => m.type === 'impressions')).toMatchObject([
    { seq: 2, items: [{ videoId: id(6) }] },
  ]);
});

test('video link matrix excludes right, channel, menu and whitespace, including nested targets', async () => {
  const card = page.locator(entry).first();
  await card.getByRole('button', { name: 'More actions' }).click();
  await card.locator('a[href^="/@"]').click();
  await card.click({ position: { x: 400, y: 400 } });
  await card.locator('h3 a').click({ button: 'right' });
  await page.keyboard.press('Escape');
  let n = 10;
  const expected: string[] = [];
  for (const selector of ['h3 a', 'yt-thumbnail-view-model']) {
    for (const action of ['left', 'middle', 'Control', 'Meta', 'Enter', 'Space'] as const) {
      const videoId = id(n++);
      await card.evaluate((node, videoId) => {
        for (const link of node.querySelectorAll('a[href^="/watch"]'))
          link.setAttribute('href', '/watch?v=' + videoId);
      }, videoId);
      const link = card.locator(selector);
      if (action === 'Enter' || action === 'Space') {
        await card
          .locator(selector === 'h3 a' ? selector : 'a.ytLockupViewModelContentImage')
          .press(action);
      } else if (action === 'Control' || action === 'Meta')
        await link.click({ modifiers: [action] });
      else await link.click({ button: action });
      expected.push(videoId);
      await expect.poll(async () => (await storage()).receipts[load]?.clicked).toEqual(expected);
    }
  }
  expect(
    (await messages()).filter((m) => m.type === 'exempt' && m.reason === 'click'),
  ).toMatchObject(
    expected.map((videoId, index) => ({
      loadId: load,
      videoId,
      seq: index + 2,
      ch: '@samplehandle',
    })),
  );
});

test('a late overlay removes a buffered impression and is exempted only once', async () => {
  await page.waitForTimeout(2400);
  const thumbnail = page.locator('yt-thumbnail-view-model').first();
  for (let i = 0; i < 2; i++)
    await thumbnail.evaluate((node) =>
      node.append(document.createElement('yt-thumbnail-overlay-progress-bar-view-model')),
    );
  await expect.poll(async () => (await storage()).exempt).toEqual({ [id(1)]: 'w', [id(3)]: 'w' });
  await page.waitForTimeout(3000);
  expect((await messages()).slice(-1)).toMatchObject([
    { type: 'exempt', seq: 2, videoId: id(1), reason: 'watched' },
  ]);
  expect((await storage()).receipts[load]?.seen).toEqual([]);
});

test('route exit flushes ready work, re-entry isolates the next load, degradation cancels callbacks', async () => {
  await page.waitForTimeout(2400);
  await navigate('/watch?v=' + id(1));
  await expect.poll(async () => (await storage()).receipts[load]?.seen).toEqual([id(1)]);
  const before = await messages();
  await page.locator('h3 a').first().click();
  expect(await messages()).toEqual(before);
  await navigate('/');
  const next = await waitForLoad();
  expect(next).not.toBe(load);
  await page.evaluate(() => {
    document.documentElement.lang = 'de';
  });
  await expect
    .poll(async () => (await messages()).at(-1))
    .toMatchObject({ type: 'health', status: 'degraded', loadId: next });
  const stopped = await messages();
  await page.locator('h3 a').first().click();
  await page
    .locator('yt-thumbnail-view-model')
    .first()
    .evaluate((node) =>
      node.append(document.createElement('yt-thumbnail-overlay-progress-bar-view-model')),
    );
  await page.waitForTimeout(5200);
  expect(await messages()).toEqual(stopped);
  expect((await storage()).receipts[next]?.seen).toEqual([]);
});

test('a floating preview click exempts its channel and drains another dwell on immediate SPA exit', async () => {
  await page.waitForTimeout(2250);
  // Click and leave in the same task so the exemption cannot have been acknowledged.
  await page.evaluate(() => {
    const preview = document.createElement('ytd-video-preview');
    const link = document.createElement('a');
    link.href = '/watch?v=vid00000002';
    preview.append(link);
    document.body.append(preview);
    link.click();
    history.pushState({}, '', link.href);
    window.dispatchEvent(new Event('yt-navigate-finish'));
  });
  await expect
    .poll(async () => (await storage()).receipts[load])
    .toMatchObject({ clicked: [id(2)], seen: [id(1)], lastSeq: 3 });
  expect((await messages()).slice(-2)).toMatchObject([
    { type: 'exempt', reason: 'click', videoId: id(2), ch: 'UC1234567890abcdefghijkl', seq: 2 },
    { type: 'impressions', seq: 3, items: [{ videoId: id(1) }] },
  ]);
  const popup = await context.newPage();
  await popup.goto(new URL('/popup.html', worker.url()).href);
  await expect(popup.locator('#channels li')).toHaveCount(1);
  await expect(popup.locator('#channels')).toContainText('Sample Handle Channel');
  await popup.close();
});
