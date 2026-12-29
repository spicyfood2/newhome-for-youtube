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
import { shell, mountHome } from '../fixtures/hydration';
import type { HealthMessage } from '../../src/platform/messages';

const root = path.resolve(import.meta.dirname, '../..');
const fixture = fs.readFileSync(
  path.join(root, 'tests/fixtures/youtube/2026-12-27-home.html'),
  'utf8',
);
const origin = 'https://www.youtube.com';
const nudge =
  '<html lang="en"><body><ytd-rich-grid-renderer><div id="contents"><ytd-rich-section-renderer><ytd-feed-nudge-renderer></ytd-feed-nudge-renderer></ytd-rich-section-renderer></div></ytd-rich-grid-renderer></body></html>';
const pages = new Map([
  ['/', fixture],
  ['/?hydrate', shell],
  ['/?signed-out', nudge],
  ['/?locale', fixture.replace('lang="en"', 'lang="fr"')],
  ['/?missing', '<html lang="en"><body></body></html>'],
  ['/watch?v=vid00000001', fixture],
]);
const output = path.join(root, '.output-e2e');
const extension = path.join(output, 'chrome-mv3');
const unexpected: string[] = [];
let profile: string;
let context: BrowserContext;
let worker: Worker;
let popup: Page;
let page: Page;
let initialBytes: number;

type Extension = typeof globalThis & { chrome: typeof browser };
type Probe = Extension & { healthLog: HealthMessage[]; storageChanges: number };

async function messages() {
  return worker.evaluate(() => (globalThis as Probe).healthLog);
}

async function stats() {
  return popup.evaluate(async () => {
    const api = (globalThis as Extension).chrome;
    const response = await api.runtime.sendMessage({ v: 1, type: 'getStats' });
    if (!response.ok) throw new Error('getStats failed');
    return response.tabHealth;
  });
}

async function routeId() {
  return page.evaluate(() => {
    const raw = document.documentElement.dataset.newhomeRouteState;
    return raw ? (JSON.parse(raw) as { loadId: string | null }).loadId : null;
  });
}

async function navigate(url: string) {
  await page.evaluate((target) => {
    history.pushState({}, '', target);
    window.dispatchEvent(new Event('yt-navigate-finish'));
  }, url);
}

async function breakFeed() {
  await page.evaluate(() => {
    const unknown = document.createElement('future-card');
    unknown.className = 'native newhome-hidden';
    const host = document.createElement('aside');
    host.dataset.newhomeUi = 'panel';
    document.body.append(host);
    document.querySelector('#contents')!.replaceChildren(unknown);
  });
}

// Chromium's virtual time also drives the isolated content-script world.
// Each test gets a new page, so the clock cannot affect subsequent tests.
async function pausePageClock() {
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
  return async (budget: number) => {
    const elapsed = new Promise<void>((resolve) => {
      session.once('Emulation.virtualTimeBudgetExpired', () => resolve());
    });
    await session.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget });
    await elapsed;
  };
}

test.beforeAll(async () => {
  test.setTimeout(60000);
  execFileSync(process.execPath, [path.join(root, 'node_modules/wxt/bin/wxt.mjs'), 'build'], {
    cwd: root,
    stdio: 'pipe',
    env: { ...process.env, NEWHOME_TEST_HOOK: '1', NEWHOME_OUT_DIR: '.output-e2e' },
  });
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-adapter-'));
  context = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--no-first-run',
    ],
  });
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.protocol === 'chrome-extension:') return route.continue();
    const body = pages.get(url.pathname + url.search);
    if (
      url.origin === origin &&
      request.isNavigationRequest() &&
      request.resourceType() === 'document' &&
      !request.frame().parentFrame() &&
      body
    ) {
      return route.fulfill({ body, contentType: 'text/html; charset=utf-8' });
    }
    unexpected.push(request.url());
    return route.abort();
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  popup = await context.newPage();
  await popup.goto(new URL('/popup.html', worker.url()).href);
  // Initialize the existing writer once before measuring health-only activity.
  expect(await stats()).toBeNull();
  await popup.evaluate(async () => {
    const api = (globalThis as Extension).chrome;
    const { epoch } = await api.runtime.sendMessage({ v: 1, type: 'getStats' });
    const result = await api.runtime.sendMessage({
      epoch,
      v: 1,
      type: 'updateSettings',
      patch: { enabled: false },
    });
    if (!result.ok || result.settings.enabled) throw new Error('Could not disable tracking');
  });
  initialBytes = await worker.evaluate(async () => {
    const probe = globalThis as Probe;
    probe.healthLog = [];
    probe.storageChanges = 0;
    probe.chrome.runtime.onMessage.addListener((msg, sender) => {
      if (sender.url?.startsWith('https://www.youtube.com/') && msg.type === 'health')
        probe.healthLog.push(msg as HealthMessage);
    });
    probe.chrome.storage.onChanged.addListener(() => {
      probe.storageChanges++;
    });
    return probe.chrome.storage.local.getBytesInUse(null);
  });
});

test.beforeEach(async () => {
  await worker.evaluate(() => {
    (globalThis as Probe).healthLog = [];
  });
  page = await context.newPage();
});

test.afterEach(async () => {
  await page?.close();
  expect(unexpected).toEqual([]);
  expect(
    await worker.evaluate(async () => {
      const probe = globalThis as Probe;
      return {
        changes: probe.storageChanges,
        bytes: await probe.chrome.storage.local.getBytesInUse(null),
      };
    }),
  ).toEqual({ changes: 0, bytes: initialBytes });
});

test.afterAll(async () => {
  await context?.close();
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(output, { recursive: true, force: true });
});

for (const [url, status, reason] of [
  ['/', 'ok', undefined],
  ['/?signed-out', 'ok', undefined],
  ['/?locale', 'degraded', 'unsupported-locale'],
  ['/?missing', 'degraded', 'missing-grid'],
] as const) {
  test('worker receives ' + status + ' on ' + url, async () => {
    await page.goto(origin + url);
    await expect.poll(routeId).toBeTruthy();
    if (url === '/?missing') {
      const advance = await pausePageClock();
      expect(await messages()).toEqual([]);
      await advance(10001);
    }
    const expected = { loadId: await routeId(), status, ...(reason ? { reason } : {}) };
    await expect.poll(messages).toEqual([{ v: 1, type: 'health', ...expected }]);
    await expect
      .poll(stats)
      .toMatchObject(
        status === 'ok'
          ? { loadId: expected.loadId, status: 'paused', reason: 'disabled' }
          : expected,
      );
    await expect(page.locator('.newhome-hidden,[data-newhome-ui]')).toHaveCount(0);
    if (url === '/') await expect(page.locator('ytd-rich-item-renderer')).toHaveCount(10);
  });
}

test('late unknown layout degrades the same load after ten seconds and rolls back', async () => {
  await page.goto(origin + '/');
  await expect.poll(messages).toHaveLength(1);
  const loadId = await routeId();
  const advance = await pausePageClock();
  await breakFeed();
  await advance(9999);
  await expect(page.locator('future-card')).toHaveClass('native newhome-hidden');
  expect(await messages()).toHaveLength(1);
  await advance(100);
  const failure = { loadId, status: 'degraded', reason: 'zero-valid-parses' };
  await expect.poll(messages).toEqual([
    { v: 1, type: 'health', loadId, status: 'ok' },
    { v: 1, type: 'health', ...failure },
  ]);
  await expect.poll(stats).toMatchObject(failure);
  await expect(page.locator('future-card')).toHaveClass('native');
  await expect(page.locator('[data-newhome-ui]')).toHaveCount(0);
});

test('SPA duplicate, query, exit before timeout, back and fresh load', async () => {
  const watch = '/watch?v=vid00000001';
  await page.goto(origin + watch);
  expect(await routeId()).toBeNull();
  expect(await messages()).toEqual([]);
  await navigate('/');
  await expect.poll(messages).toHaveLength(1);
  const first = await routeId();
  await navigate('/');
  expect(await routeId()).toBe(first);
  await navigate('/?bp=1');
  await expect.poll(messages).toHaveLength(2);
  const next = await routeId();
  expect(next).not.toBe(first);
  const advance = await pausePageClock();
  await breakFeed();
  await advance(9999);
  await navigate(watch);
  expect(await routeId()).toBeNull();
  expect(await stats()).toBeNull();
  await page.evaluate(() => {
    document.documentElement.lang = 'fr';
  });
  await advance(11000);
  await expect(page.locator('.newhome-hidden,[data-newhome-ui]')).toHaveCount(2);
  expect(await messages()).toHaveLength(2);
  await page.goBack();
  await expect.poll(messages).toHaveLength(3);
  const back = await routeId();
  expect(new Set([first, next, back]).size).toBe(3);
  await expect.poll(stats).toMatchObject({ loadId: back, status: 'degraded' });
  expect(back).toBeTruthy();
  expect(await messages()).toEqual([
    { v: 1, type: 'health', loadId: first, status: 'ok' },
    { v: 1, type: 'health', loadId: next, status: 'ok' },
    { v: 1, type: 'health', loadId: back, status: 'degraded', reason: 'unsupported-locale' },
  ]);
  await expect(page.locator('.newhome-hidden,[data-newhome-ui]')).toHaveCount(0);
});

test('delayed shell after idle and finish, hidden history Back and Forward, exit during hydration', async () => {
  const watch = '/watch?v=vid00000001';
  const finish = () => page.evaluate(() => window.dispatchEvent(new Event('yt-navigate-finish')));
  const hide = (value: boolean) =>
    page.evaluate(
      (hidden) =>
        document.querySelector('ytd-browse[page-subtype=home]')!.toggleAttribute('hidden', hidden),
      value,
    );
  await page.goto(origin + '/?hydrate');
  await expect.poll(routeId).toBeTruthy();
  const cold = await routeId();
  await finish();
  expect(await messages()).toEqual([]);
  await page.evaluate(mountHome);
  const ok = (loadId: string | null) => ({ v: 1, type: 'health', status: 'ok', loadId });
  await expect.poll(messages).toEqual([ok(cold)]);
  await navigate(watch);
  await hide(true);
  await navigate('/');
  await expect.poll(routeId).toBeTruthy();
  const pending = await routeId();
  await page.goBack();
  await expect.poll(routeId).toBeNull();
  await page.goBack();
  await expect.poll(routeId).toBeTruthy();
  const back = await routeId();
  await page.evaluate(() => window.dispatchEvent(new Event('yt-navigate-start')));
  await finish();
  expect(await routeId()).toBe(back);
  expect(await messages()).toEqual([ok(cold)]);
  await hide(false);
  await expect.poll(messages).toEqual([ok(cold), ok(back)]);
  await page.goForward();
  await expect.poll(routeId).toBeNull();
  await hide(true);
  await page.goForward();
  await expect.poll(routeId).toBeTruthy();
  const forward = await routeId();
  await hide(false);
  await finish();
  expect(new Set([cold, pending, back, forward]).size).toBe(4);
  await expect.poll(messages).toEqual([ok(cold), ok(back), ok(forward)]);
  await expect.poll(stats).toMatchObject({ loadId: forward, status: 'paused', reason: 'disabled' });
});
