import { execFileSync } from 'node:child_process';
import { audit, focused, themes } from './accessibility';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  test,
  expect,
  chromium,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import { createEmptyDayStats } from '../../src/core/model';
import { toLocalDateKey } from '../../src/core/clock';

const root = path.resolve(import.meta.dirname, '../..');
const output = path.join(root, '.output-e2e');
const extension = path.join(output, 'chrome-mv3');
const fixture = fs
  .readFileSync(path.join(root, 'tests/fixtures/youtube/2026-12-27-home.html'), 'utf8')
  .replace(
    '</head>',
    '<link rel="icon" href="data:,"><style>ytd-rich-item-renderer{display:block;height:500px}</style></head>',
  );
const home = 'https://www.youtube.com/';
const watch = home + 'watch?v=vid00000001';
const broken = home + '?broken';
const other = 'https://example.com/';
type Probe = typeof globalThis & { chrome: typeof browser; log: unknown[]; writes: number };
let context: BrowserContext;
let worker: Worker;
let popup: Page;
let profile: string;
let url: string;
let unexpected: string[];

test.beforeAll(() => {
  execFileSync(process.execPath, [path.join(root, 'node_modules/wxt/bin/wxt.mjs'), 'build'], {
    cwd: root,
    stdio: 'pipe',
    env: { ...process.env, NEWHOME_TEST_HOOK: '1', NEWHOME_OUT_DIR: '.output-e2e' },
  });
});
test.afterAll(() => fs.rmSync(output, { recursive: true, force: true }));
async function launch() {
  context = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND',
    ],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  url = new URL('/popup.html', worker.url()).href;
}
test.beforeEach(async () => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-popup-'));
  unexpected = [];
  await launch();
});
test.afterEach(async () => {
  await context?.close();
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
  expect(unexpected).toEqual([]);
});
async function setup() {
  // Routing disables HTTP cache. Only top-level fixture navigations are allowed.
  await context.route('**/*', (route) => {
    const req = route.request();
    if (req.url().startsWith('chrome-extension:')) return route.continue();
    if (
      [home, broken, watch, other].includes(req.url()) &&
      req.isNavigationRequest() &&
      req.resourceType() === 'document' &&
      !req.frame().parentFrame()
    ) {
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: req.url() === broken ? fixture.replace('lang="en"', 'lang="fr"') : fixture,
      });
    }
    unexpected.push(req.url());
    return route.abort();
  });
  context.on('weberror', (error) => unexpected.push(String(error.error())));
  const cdp = await context.browser()!.newBrowserCDPSession();
  const target = (await cdp.send('Target.getTargets')).targetInfos.find(
    (t) => t.url === worker.url(),
  )!;
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: false,
  });
  cdp.on('Target.receivedMessageFromTarget', (event) => {
    if (event.sessionId !== sessionId) return;
    const msg = JSON.parse(event.message);
    if (
      msg.method === 'Network.requestWillBeSent' &&
      !msg.params.request.url.startsWith('chrome-extension:')
    )
      unexpected.push(msg.params.request.url);
  });
  await cdp.send('Target.sendMessageToTarget', {
    sessionId,
    message: JSON.stringify({ id: 1, method: 'Network.enable' }),
  });
  await worker.evaluate(() => {
    const p = globalThis as Probe;
    p.log = [];
    p.writes = 0;
    p.chrome.runtime.onMessage.addListener((msg, sender) => {
      if (sender.url?.endsWith('/popup.html')) p.log.push(msg);
    });
    p.chrome.storage.onChanged.addListener(() => p.writes++);
  });
  popup = await context.newPage();
  await popup.goto(url);
  await expect(popup.locator('#status')).toHaveText('YouTube homepage only');
}
async function load(target: string) {
  const page = await context.newPage();
  await page.goto(target);
  await page.bringToFront();
  if (target === home)
    await expect(page.locator('[data-newhome-ui=shield]').first()).toBeAttached();
  return page;
}
async function reopen(target: Page, text: string) {
  await target.bringToFront();
  // Reload the built page in the background so querying currentWindow sees the fixture.
  await popup.reload();
  await expect(popup.locator('#status')).toHaveText(text);
  expect(await target.evaluate(() => document.visibilityState)).toBe('visible');
}

test('empty defaults, weighted stats, literal channel labels and storage warning', async () => {
  await setup();
  await expect(popup.locator('#hidden')).toHaveText('0');
  await expect(popup.locator('#empty')).toBeVisible();
  await expect(popup.locator('dd')).toHaveText(['0', '—', '—']);
  const day = {
    ...createEmptyDayStats(),
    hides: 12,
    fresh: 3,
    served: 4,
    ch: {
      '@test': { n: '<img src=bad>', imp: 9, clk: 0, lastImp: 1 },
      '@seen': { n: 'Clicked', imp: 10, clk: 1, lastImp: 2 },
    },
  };
  await worker.evaluate(
    async ({ day, key }) => {
      const local = (globalThis as Probe).chrome.storage.local;
      const { meta } = await local.get('meta');
      if (!meta || typeof meta !== 'object') throw new Error('Expected initialized store');
      await local.set({
        meta: { ...meta, storageFull: true },
        'stats:days': { [key]: day },
        'stats:lastLoad': { at: Date.now(), fresh: 1, served: 2 },
      });
    },
    { day, key: toLocalDateKey(Date.now()) },
  );
  await popup.reload();
  await expect(popup.locator('dd')).toHaveText(['12', '50%', '75%']);
  await expect(popup.locator('#channels li')).toHaveText(['<img src=bad>9']);
  await expect(popup.locator('img')).toHaveCount(0);
  await expect(popup.locator('#full')).toContainText('Storage Full');
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#settings'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#overview'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#removed'));
  await popup.keyboard.press('Tab');
  const recover = popup.getByRole('button', { name: 'Open Options' });
  for (const colorScheme of themes) {
    await popup.emulateMedia({ colorScheme });
    await focused(recover);
    await audit(popup, 'Popup storageFull ' + colorScheme);
  }
  const opened = context.waitForEvent('page');
  await popup.keyboard.press('Enter');
  await expect(await opened).toHaveURL(new URL('/options.html', url).href);
});

test('Tab and Space persist exactly two one-field SW patches and respect focus', async () => {
  await setup();
  const epoch = await worker.evaluate(
    async () =>
      ((await (globalThis as Probe).chrome.storage.local.get('meta')).meta as { epoch: number })
        .epoch,
  );
  const master = popup.getByRole('checkbox', { name: 'Enable NewHome' });
  const shield = popup.getByRole('checkbox', { name: 'Algorithm Shield' });
  await popup.keyboard.press('Tab');
  await focused(popup.getByRole('button', { name: 'Settings' }));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#overview'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#removed'));
  await popup.keyboard.press('Tab');
  for (const colorScheme of themes) {
    await popup.emulateMedia({ colorScheme });
    await focused(master);
    await audit(popup, 'Popup ' + colorScheme);
  }
  await popup.keyboard.press('Space');
  await expect(popup.locator('#status')).toHaveText('Paused');
  await popup.keyboard.press('Tab');
  await expect(shield).toBeFocused();
  await popup.keyboard.press('Space');
  await expect(shield).not.toBeChecked();
  await focused(shield);
  await popup.keyboard.press('Shift+Tab');
  await focused(master);
  await popup.reload();
  await expect(popup.locator('#status')).toHaveText('Paused');
  await expect(master).not.toBeChecked();
  await expect(shield).not.toBeChecked();
  const log = await worker.evaluate(() => (globalThis as Probe).log);
  expect(log).toEqual([
    { v: 1, type: 'getStats' },
    { v: 1, type: 'updateSettings', epoch, patch: { enabled: false } },
    { v: 1, type: 'updateSettings', epoch, patch: { shieldEnabled: false } },
    { v: 1, type: 'getStats' },
  ]);
  await popup.emulateMedia({ colorScheme: 'dark' });
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#settings'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#overview'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#removed'));
  await popup.keyboard.press('Tab');
  await expect(master).toBeFocused();
  await expect(master).toHaveCSS('outline-style', 'solid');
});

test('current home only, including paired broken and healthy tabs, SPA exit, re-entry and close', async () => {
  await setup();
  const good = await load(home);
  const bad = await load(broken);
  await reopen(bad, 'Degraded');
  await expect(popup.getByRole('alert')).toContainText('standing down');
  await reopen(good, 'Active');
  await expect(popup.locator('#notice')).toBeEmpty();
  await reopen(bad, 'Degraded');
  const navigate = async (target: string) =>
    bad.evaluate((next) => {
      history.pushState({}, '', next);
      window.dispatchEvent(new Event('yt-navigate-finish'));
    }, target);
  await navigate(watch);
  await reopen(bad, 'YouTube homepage only');
  await bad.evaluate(() => (document.documentElement.lang = 'en'));
  await navigate(home);
  await expect(bad.locator('[data-newhome-ui=shield]').first()).toBeAttached();
  await reopen(bad, 'Active');
  await bad.close();
  await reopen(good, 'Active');
  await reopen(await load(other), 'YouTube homepage only');
});

test('real dwell and flush populate the ranked channel list and next-load freshness', async () => {
  await setup();
  const page = await load(home);
  await page.waitForTimeout(2200);
  await popup.bringToFront();
  await expect
    .poll(() =>
      worker.evaluate(async () =>
        Object.keys(await (globalThis as Probe).chrome.storage.local.get(null)),
      ),
    )
    .toContain('v:vid00000001');
  await popup.reload();
  await expect(popup.locator('#channels')).toContainText('Sample Handle Channel');
  await page.bringToFront();
  await page.reload();
  await expect(page.locator('[data-newhome-ui=shield]').first()).toBeAttached();
  await reopen(page, 'Active');
  await expect(popup.locator('#latest')).not.toHaveText('100%');
  await expect(popup.locator('#latest')).toHaveText(/^\d{1,2}%$/);
});

async function toolbarStatus(windowId?: number) {
  await worker.evaluate(async (windowId) => {
    await (globalThis as Probe).chrome.action.openPopup(windowId === undefined ? {} : { windowId });
  }, windowId);
  return () =>
    popup.evaluate(() => {
      const view = (globalThis as Probe).chrome.extension.getViews({ type: 'popup' })[0] as
        Window | undefined;
      return [
        view?.document.getElementById('status')?.textContent,
        view?.document.getElementById('details')?.hidden,
        view?.document.getElementById('settings')?.hidden,
      ];
    });
}

test('real toolbar popup resolves the active regular homepage', async () => {
  await setup();
  await load(home);
  await expect.poll(await toolbarStatus()).toEqual(['Active', false, false]);
  await popup.evaluate(() => {
    const doc = ((globalThis as Probe).chrome.extension.getViews({ type: 'popup' })[0] as Window)
      .document;
    doc.getElementById('removed')!.click();
  });
  await expect
    .poll(() =>
      popup.evaluate(() => {
        const doc = (
          (globalThis as Probe).chrome.extension.getViews({ type: 'popup' })[0] as Window
        ).document;
        return doc.getElementById('feedback')?.textContent;
      }),
    )
    .toBe('No hidden videos.');
});

test('Incognito toolbar popup hides regular data and performs no reads or saves', async () => {
  const details = await context.newPage();
  await details.goto('chrome://extensions/?id=' + new URL(worker.url()).host);
  const toggle = details.locator('#allow-incognito cr-toggle');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await context.close();
  await launch();
  await setup();
  const state = () =>
    worker.evaluate(async () => {
      const p = globalThis as Probe;
      return { log: p.log, writes: p.writes, data: await p.chrome.storage.local.get(null) };
    });
  const before = await state();
  const opened = context.waitForEvent('page');
  const windowId = await worker.evaluate(async (home) => {
    const win = await (globalThis as Probe).chrome.windows.create({ url: home, incognito: true });
    if (!win?.incognito) throw new Error('Expected private window');
    return win.id;
  }, home);
  const privateTab = await opened;
  await privateTab.waitForLoadState();
  await privateTab.bringToFront();
  await expect
    .poll(await toolbarStatus(windowId))
    .toEqual(['Unavailable in Incognito', true, true]);
  expect(await state()).toEqual(before);
});

test('a restarted worker probes the existing Home load after replaceState and sees feed pause', async () => {
  await setup();
  await worker.evaluate(() =>
    (globalThis as Probe).chrome.storage.local.set({ hiddenIndex: { vid00000001: Date.now() } }),
  );
  const page = await load(home);
  await expect(page.locator('.newhome-hidden')).toHaveCount(1);
  await reopen(page, 'Active');
  const priorRoute = await page.evaluate(() => {
    history.replaceState({}, '', '/?bp=quiet');
    return JSON.parse(document.documentElement.dataset.newhomeRouteState!).loadId;
  });
  const session = await context.newCDPSession(popup);
  const version = new Promise<string>((resolve) =>
    session.on('ServiceWorker.workerVersionUpdated', (event) => {
      for (const info of event.versions)
        if (info.scriptURL === worker.url() && info.runningStatus === 'running')
          resolve(info.versionId);
    }),
  );
  await session.send('ServiceWorker.enable');
  const versionId = await version;
  const stopped = new Promise<void>((resolve) =>
    session.on('ServiceWorker.workerVersionUpdated', (event) => {
      if (event.versions.some((v) => v.versionId === versionId && v.runningStatus === 'stopped'))
        resolve();
    }),
  );
  await session.send('ServiceWorker.stopWorker', { versionId });
  await stopped;
  await reopen(page, 'Active');
  expect(
    await page.evaluate(
      () => JSON.parse(document.documentElement.dataset.newhomeRouteState!).loadId,
    ),
  ).toEqual(priorRoute);
  await page.locator('ytd-continuation-item-renderer').evaluate((el) => el.remove());
  await expect(page.locator('.newhome-hidden')).toHaveCount(0);
  await reopen(page, 'Hiding paused for this load');
  await expect(page.locator('[data-newhome-ui=shield]')).toHaveCount(5);
  await expect(popup.locator('#shieldEnabled')).toBeChecked();
});

test('design token invariant and axe audits for degraded and empty removed states', async () => {
  for (const rel of ['src/entrypoints/popup/style.css', 'src/entrypoints/options/style.css']) {
    const css = fs.readFileSync(path.join(root, rel), 'utf8');
    // Strip custom-property token declarations (`--name: ...;`) and verify zero ad-hoc hex colors remain.
    const withoutTokenDefs = css.replace(/--[a-z0-9-]+\s*:[^;]+;/gi, '');
    const adHocHex = withoutTokenDefs.match(/#[0-9a-f]{3,8}\b/gi) ?? [];
    expect(adHocHex, `${rel} contains ad-hoc hex values outside token definitions`).toEqual([]);
  }

  await setup();
  const bad = await load(broken);
  await reopen(bad, 'Degraded');
  await expect(popup.getByRole('alert')).toContainText('standing down');
  for (const colorScheme of themes) {
    await popup.emulateMedia({ colorScheme });
    await audit(popup, 'Popup degraded ' + colorScheme);
  }

  await popup.locator('#removed').click();
  await expect(popup.locator('#feedback')).toHaveText('No hidden videos.');
  for (const colorScheme of themes) {
    await popup.emulateMedia({ colorScheme });
    await audit(popup, 'Popup empty removed ' + colorScheme);
  }
});
