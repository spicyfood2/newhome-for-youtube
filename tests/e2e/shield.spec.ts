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
import type { NewHomeMessage } from '../../src/platform/messages';

const root = path.resolve(import.meta.dirname, '../..');
const output = path.join(root, '.output-e2e');
const extension = path.join(output, 'chrome-mv3');
const home = 'https://www.youtube.com/';
const id = 'vid00000001';
const watch = home + 'watch?v=' + id;
const cards = 'ytd-rich-item-renderer';
const host = '[data-newhome-ui=shield]';
const fixture = fs
  .readFileSync(path.join(root, 'tests/fixtures/youtube/2026-12-27-home.html'), 'utf8')
  .replace(
    '</head>',
    `<link rel="icon" href="data:,"><style>
  button {display:none!important}
  ytd-rich-item-renderer {display:block;height:340px;width:380px}
  yt-lockup-view-model, .ytLockupViewModelContentImage {display:block}
  yt-thumbnail-view-model {display:block;aspect-ratio:16/9}
  </style></head>`,
  );

type Probe = typeof globalThis & {
  chrome: typeof browser;
  log: NewHomeMessage[];
  writes: number;
  attempts: unknown[];
};
let context: BrowserContext;
let profile: string;
let page: Page;
let worker: Worker;
let unexpected: string[];
let navigations: string[];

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
}

test.beforeEach(async () => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-shield-'));
  unexpected = [];
  navigations = [];
  await launch();
});
test.afterEach(async () => {
  await context?.close();
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
  expect(unexpected).toEqual([]);
});

async function setup() {
  await context.route('**/*', (route) => {
    const req = route.request();
    if (req.url().startsWith('chrome-extension:')) return route.continue();
    if (
      [home, watch].includes(req.url()) &&
      req.isNavigationRequest() &&
      req.resourceType() === 'document' &&
      !req.frame().parentFrame()
    ) {
      navigations.push(req.url());
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: fixture });
    }
    unexpected.push(req.url());
    return route.abort();
  });
  context.on('weberror', (error) => unexpected.push(String(error.error())));
  const cdp = await context.browser()!.newBrowserCDPSession();
  const targets = await cdp.send('Target.getTargets');
  const sw = targets.targetInfos.find(
    (t) => t.type === 'service_worker' && t.url === worker.url(),
  )!;
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: sw.targetId,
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
    p.attempts = [];
    p.chrome.runtime.onMessage.addListener((msg, sender) => {
      if (sender.url?.startsWith('https://www.youtube.com/')) p.log.push(msg as NewHomeMessage);
    });
    p.chrome.storage.onChanged.addListener(() => {
      p.writes++;
    });
  });
  page = await context.newPage();
  await page.goto(home);
  await page.bringToFront();
  await expect(page.locator(host)).toHaveCount(5);
  await page
    .locator(cards)
    .first()
    .evaluate((card) => {
      for (const name of ['click', 'keydown', 'auxclick']) {
        card.addEventListener(name, () => {
          throw new Error('Shield bubbled ' + name);
        });
      }
    });
  return page
    .locator(cards)
    .first()
    .getByRole('button', { name: /Shield/ });
}
function state() {
  return worker.evaluate(async () => {
    const p = globalThis as Probe;
    const local = p.chrome.storage.local;
    return {
      messages: p.log,
      writes: p.writes,
      attempts: p.attempts,
      bytes: await local.getBytesInUse(null),
      data: await local.get(null),
    };
  });
}
async function navigate(url: string) {
  await page.evaluate((url) => {
    history.pushState({}, '', url);
    window.dispatchEvent(new Event('yt-navigate-finish'));
  }, url);
}
function access() {
  return worker.evaluate(() => (globalThis as Probe).chrome.extension.isAllowedIncognitoAccess());
}
for (const allowed of [false, true]) {
  test(
    'real Shield opens once in a distinct private context, access ' +
      (allowed ? 'ON with private home isolation' : 'OFF'),
    async () => {
      if (allowed) {
        // Toggle only the disposable profile. Chrome reloads the extension on change.
        const details = await context.newPage();
        await details.goto('chrome://extensions/?id=' + new URL(worker.url()).host);
        const toggle = details.locator('#allow-incognito cr-toggle');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-checked', 'true');
        await context.close();
        await launch();
      }
      expect(await access()).toBe(allowed);
      const button = await setup();
      await expect(button).toHaveCSS('opacity', '0');
      if (allowed) {
        await page.evaluate(() => document.documentElement.toggleAttribute('dark', true));
        await page.keyboard.press('Tab');
        await expect(button).toBeFocused();
        await expect(button).toHaveCSS('outline-style', 'solid');
      } else {
        await page.locator(cards).first().hover();
      }
      await expect(button).toHaveCSS('opacity', '1');
      const opened = context.waitForEvent('page', { timeout: 6000 });
      if (allowed) await page.keyboard.press('Space');
      else await button.click();
      const privateTab = await opened;
      await expect(privateTab).toHaveURL(watch);
      await expect(page).toHaveURL(home);
      const session = await context.browser()!.newBrowserCDPSession();
      const pages = (await session.send('Target.getTargets')).targetInfos.filter(
        (t) => t.type === 'page',
      );
      const regular = pages.find((t) => t.url === home)!;
      const privateTargets = pages.filter((t) => t.url === watch);
      expect(privateTargets).toHaveLength(1);
      expect(privateTargets[0]!.browserContextId).toBeTruthy();
      expect(privateTargets[0]!.browserContextId).not.toBe(regular.browserContextId);
      await expect.poll(async () => (await state()).data.exemptIndex).toMatchObject({ [id]: 's' });
      const { messages } = await state();
      expect(
        messages.filter(
          (m) => m.type === 'openShield' || (m.type === 'exempt' && m.videoId === id),
        ),
      ).toMatchObject([
        { type: 'openShield', videoId: id },
        { type: 'exempt', videoId: id, reason: 'shield' },
      ]);
      expect(navigations).toEqual([home, watch]);
      await navigate('/watch?v=vid00000002');
      await expect(page.locator('[data-newhome-ui]')).toHaveCount(0);
      if (!allowed) return;
      await worker.evaluate(async (videoId) => {
        const p = globalThis as Probe;
        await p.chrome.storage.local.set({ hiddenIndex: { [videoId]: Date.now() } });
      }, 'vid00000002');
      await expect.poll(async () => (await state()).data.hiddenIndex).toHaveProperty('vid00000002');
      const before = await state();
      await privateTab.goto(home);
      await privateTab.bringToFront();
      await expect(privateTab.locator(cards)).toHaveCount(10);
      await privateTab.waitForTimeout(5500);
      await expect(
        privateTab.locator('[data-newhome-ui],.newhome-hidden,[data-newhome-route-state]'),
      ).toHaveCount(0);
      expect(await state()).toEqual(before);
      expect(navigations).toEqual([home, watch, home]);
      console.log('Private home unchanged', {
        bytes: before.bytes,
        writes: before.writes,
        version: context.browser()!.version(),
      });
    },
  );
}

test('Enter, Space and pointer show only cause-specific guidance, no retry, navigation or exemption', async () => {
  const button = await setup();
  await worker.evaluate(() => {
    const p = globalThis as Probe;
    const errors = [
      'Incognito access not allowed',
      'Blocked by policy',
      '<img src=x> window error',
    ];
    Object.defineProperty(p.chrome.windows, 'create', {
      value: async (options: unknown) => {
        p.attempts.push(options);
        throw new Error(errors.shift());
      },
    });
  });
  await button.evaluate((el) => (el as HTMLButtonElement).click());
  await button.dispatchEvent('click');
  await button.dispatchEvent('auxclick', { button: 1 });
  expect((await state()).messages.filter((m) => m.type === 'openShield')).toEqual([]);
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  const alert = page.getByRole('alert');
  for (const theme of themes) {
    await youtubeTheme(page, theme, button);
    await focused(button);
    await audit(page, 'Shield ' + theme, host);
  }
  for (const [action, copy] of [
    ['Enter', 'Allow in Incognito'],
    ['Space', 'administrator'],
    ['click', 'existing window'],
  ] as const) {
    if (action === 'click') await button.click();
    else await page.keyboard.press(action);
    await expect(alert).toContainText(copy);
    await expect(page.locator(host + ' [src],' + host + ' [href]')).toHaveCount(0);
    if (action === 'Enter') {
      const dismiss = page.getByRole('button', { name: 'Dismiss' });
      await page.keyboard.press('Tab');
      for (const theme of themes) {
        await youtubeTheme(page, theme, button, page.locator(host + ' aside'), dismiss);
        await focused(dismiss);
        await audit(page, 'Shield failure ' + theme, host);
      }
      await page.keyboard.press('Shift+Tab');
      await focused(button);
      await page.keyboard.press('Escape');
    } else {
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: 'Dismiss' })).toBeFocused();
      await page.keyboard.press('Enter');
    }
    await expect(button).toBeFocused();
    await expect(alert).toHaveCount(0);
  }
  const { messages, data, attempts } = await state();
  expect(attempts).toEqual(Array(3).fill({ url: watch, incognito: true }));
  expect(messages.filter((m) => m.type === 'openShield')).toHaveLength(3);
  expect(messages.filter((m) => m.type === 'exempt' && m.videoId === id)).toEqual([]);
  expect(data.exemptIndex).not.toHaveProperty(id);
  await expect(page).toHaveURL(home);
  expect(navigations).toEqual([home]);
  await button.press('Enter');
  await expect(alert).toBeVisible();
  await navigate('/watch?v=' + id);
  await expect(page.locator('[data-newhome-ui]')).toHaveCount(0);
  await navigate('/');
  await expect(page.locator(host)).toHaveCount(5);
  await expect(alert).toHaveCount(0);
  await page.evaluate(() => {
    document.documentElement.lang = 'fr';
  });
  await expect(page.locator('[data-newhome-ui]')).toHaveCount(0);
});

test('external inline preview keeps Shield reachable without blocking playback controls', async () => {
  const button = await setup();
  const card = page.locator(cards).first();
  await card.evaluate((node) => {
    node.style.position = 'relative';
  });
  const box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 180, box.y + 110);
  await expect(button).toHaveCSS('opacity', '1');
  // External preview observed on signed-in Home. Its geometry and stacking here are synthetic.
  await card.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const preview = document.createElement('ytd-video-preview');
    Object.assign(preview.style, {
      position: 'absolute',
      left: rect.left + 'px',
      top: rect.top + 'px',
      width: rect.width + 'px',
      height: '215px',
      zIndex: '100',
      background: 'black',
    });
    preview.addEventListener('pointermove', () => preview.setAttribute('data-playback', ''));
    document.body.append(preview);
  });
  await page.mouse.move(box.x + 160, box.y + 100);
  await expect(page.locator('ytd-video-preview')).toHaveAttribute('data-playback', '');
  await expect(button).toHaveCSS('opacity', '1', { timeout: 1200 });
  // A true exit clears the bridge. Returning via the card re-establishes it.
  await page.mouse.move(box.x + box.width + 20, box.y + 130);
  await expect(button).toHaveCSS('opacity', '0');
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  const hit = () =>
    button.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return (
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) ===
        (el.getRootNode() as ShadowRoot).host
      );
    });
  expect(await hit()).toBe(true);
  await page.keyboard.press('Tab');
  await page.mouse.move(box.x + 120, box.y + 265);
  await page.mouse.move(box.x + 120, box.y + 140);
  await expect(button).toHaveCSS('opacity', '1');
  const b = (await button.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 });
  expect(await hit()).toBe(true);
  expect(await card.boundingBox()).toEqual(box);
  const opened = context.waitForEvent('page');
  await button.click();
  await expect(await opened).toHaveURL(watch);
  await expect(page).toHaveURL(home);
  await expect.poll(async () => (await state()).data.exemptIndex).toMatchObject({ [id]: 's' });
  expect(
    (await state()).messages.filter(
      (m) => m.type === 'openShield' || (m.type === 'exempt' && m.videoId === id),
    ),
  ).toEqual([
    expect.objectContaining({ type: 'openShield', videoId: id }),
    expect.objectContaining({ type: 'exempt', videoId: id, reason: 'shield' }),
  ]);
});

test('a linkless floating player inherits the hovered card for click exemption', async () => {
  await setup();
  const card = page.locator(cards).first();
  const box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 130, box.y + 80);
  await card.evaluate((node) => {
    const r = node.getBoundingClientRect();
    const preview = document.createElement('ytd-video-preview');
    Object.assign(preview.style, {
      position: 'fixed',
      top: r.top + 'px',
      left: r.left + 'px',
      width: '240px',
      height: '180px',
      zIndex: 100,
    });
    document.body.append(preview);
  });
  await page.mouse.move(box.x + 140, box.y + 90);
  await page.mouse.click(box.x + 140, box.y + 90);
  await expect.poll(async () => (await state()).data.exemptIndex).toMatchObject({ [id]: 'c' });
  expect(
    (await state()).messages.filter((m) => m.type === 'exempt' && m.videoId === id),
  ).toMatchObject([{ reason: 'click' }]);
});
