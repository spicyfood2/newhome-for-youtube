import { execFileSync } from 'node:child_process';
import { audit, focused, themes } from './accessibility';
import type { LogEvent } from '../../src/core/diagnostics';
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
type Probe = typeof globalThis & {
  chrome: typeof browser;
  log: { type: string; epoch?: number }[];
  writes: number;
};
let context: BrowserContext;
let worker: Worker;
let options: Page;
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
  url = new URL('/options.html', worker.url()).href;
}
test.beforeEach(async () => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-options-'));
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
      req.url() === home &&
      req.isNavigationRequest() &&
      req.resourceType() === 'document' &&
      !req.frame().parentFrame()
    ) {
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: fixture,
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
      if (sender.id === p.chrome.runtime.id) p.log.push(msg);
    });
    p.chrome.storage.onChanged.addListener(() => p.writes++);
  });
  options = await context.newPage();
  await options.goto(url);
  await expect(options.locator('#controls')).toBeEnabled();
  await expect(options.locator('#controls')).toBeVisible();
}

async function state() {
  return worker.evaluate(async () => {
    const p = globalThis as Probe;
    return {
      log: p.log,
      writes: p.writes,
      data: await p.chrome.storage.local.get(null),
      bytes: await p.chrome.storage.local.getBytesInUse(null),
    };
  });
}
async function saved() {
  await expect(options.locator('#status')).toHaveText('Settings saved');
  await expect(options.locator('#controls')).toBeEnabled();
}

test('presets save in one patch, manual endpoints persist and invalid patches are atomic', async () => {
  await setup();
  const before = await state();
  const mode = options.locator('#mode');
  await expect(mode).toHaveText('Gentle');
  for (const [name, threshold, dwellMs, visibleFloor] of [
    ['Balanced', 2, 2000, 8],
    ['Gentle', 3, 2000, 8],
    ['Aggressive', 1, 1000, 4],
  ] as const) {
    const button = options.locator('#' + name);
    await button.press('Enter');
    await saved();
    await focused(button);
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(mode).toHaveText(name);
    const patch = { threshold, dwellMs, visibleFloor };
    const result = await state();
    expect(result.log.at(-1)).toMatchObject({ type: 'updateSettings', patch });
    expect(result.data.settings).toMatchObject(patch);
    for (const [field, value] of Object.entries(patch)) {
      await expect(options.locator('#' + field)).toHaveValue(String(value));
    }
  }
  expect((await state()).writes - before.writes).toBe(3);
  await expect(options.locator('#count')).toHaveText('1 pass');
  for (const [key, lo, hi] of [
    ['threshold', 1, 5],
    ['dwellMs', 1000, 2000],
    ['visibleFloor', 4, 8],
  ] as const) {
    const slider = options.locator('#' + key);
    await expect(slider).toHaveAttribute('min', String(lo));
    await expect(slider).toHaveAttribute('max', String(hi));
    for (const [press, value] of [
      ['End', hi],
      ['Home', lo],
      ['ArrowRight', lo + 1],
    ] as const) {
      await slider.press(press);
      await saved();
      await expect(slider).toHaveValue(String(value));
      expect((await state()).log.at(-1)).toEqual({
        v: 1,
        type: 'updateSettings',
        epoch: 1,
        patch: { [key]: value },
      });
    }
  }
  await options.reload();
  await expect(mode).toHaveText('Custom');
  await expect(options.locator('#profiles [aria-pressed=true]')).toHaveCount(0);
  await expect(options.locator('#dwellMs')).toHaveValue('1001');
  await expect(options.locator('#visibleFloor')).toHaveValue('5');
  const checkpoint = await state();
  const replies = await options.evaluate(async () => {
    const api = (globalThis as Probe).chrome;
    return Promise.all(
      [
        { threshold: 0 },
        { threshold: 6 },
        { dwellMs: 999 },
        { dwellMs: 2001 },
        { visibleFloor: 3 },
        { visibleFloor: 9 },
        { dwellMs: '1000' },
        { visibleFloor: 5.1 },
        { threshold: 1, dwellMs: 1000, visibleFloor: 0 },
        { threshold: 3, mode: 'Gentle' },
      ].map((patch) => api.runtime.sendMessage({ v: 1, type: 'updateSettings', epoch: 1, patch })),
    );
  });
  for (const reply of replies) expect(reply).toMatchObject({ ok: false, code: 'invalid_payload' });
  const after = await state();
  expect(after.data).toEqual(checkpoint.data);
  expect(after.writes).toBe(checkpoint.writes);
  await options.setViewportSize({ width: 320, height: 720 });
  expect(await options.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    320,
  );
  await audit(options, 'Custom narrow Settings');
});

test('keyboard edits persist, invalid input sends nothing and both themes meet contrast bounds', async () => {
  await setup();
  const before = await state();
  const slider = options.getByRole('slider', { name: 'Hide after' });
  await slider.focus();
  await options.keyboard.press('Shift+Tab');
  await options.keyboard.press('Tab');
  await expect(slider).toBeFocused();
  await expect(slider).toHaveValue('3');
  for (const colorScheme of ['light', 'dark'] as const) {
    await options.emulateMedia({ colorScheme });
    await expect(slider).toHaveCSS('outline-style', 'solid');
    const ratios = await options.evaluate(() => {
      const luminance = (rgb: string) => {
        const [r = 0, g = 0, b = 0] = (rgb.match(/\d+/g) ?? [])
          .map((v) => Number(v) / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const background = getComputedStyle(document.body).backgroundColor;
      return [
        'h1',
        '#help',
        '#status',
        '#count',
        '#deleteAll',
        '#resetHidden',
        '#presets label:has(:checked)',
        '#threshold',
      ].map((selector) => {
        const style = getComputedStyle(document.querySelector(selector)!);
        const a = luminance(selector === '#threshold' ? style.outlineColor : style.color);
        const b = luminance(
          style.backgroundColor.startsWith('rgba') ? background : style.backgroundColor,
        );
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      });
    });
    expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
  }
  await options.keyboard.press('End');
  await saved();
  await expect(slider).toBeFocused();
  await expect(slider).toHaveValue('5');
  await options.keyboard.press('Tab');
  await expect(options.locator('#dwellMs')).toBeFocused();
  await options.keyboard.press('Tab');
  await expect(options.locator('#visibleFloor')).toBeFocused();
  await options.keyboard.press('Tab');
  await expect(options.getByLabel('2 days', { exact: true })).toBeFocused();
  await options.keyboard.press('ArrowRight');
  await saved();
  await expect(options.getByLabel('7 days', { exact: true })).toBeChecked();
  await options.reload();
  await expect(slider).toHaveValue('5');
  await expect(options.getByLabel('7 days', { exact: true })).toBeChecked();
  await options.getByLabel('Custom', { exact: true }).check();
  const amount = options.getByLabel('Custom duration');
  await options.getByLabel('Duration unit').selectOption('hours');
  const checkpoint = await state();
  for (const invalid of ['', '0.5', 'NaN', 'Infinity', '2161', '1e999']) {
    await amount.fill(invalid);
    await amount.press('Enter');
    await expect(options.getByRole('alert')).toContainText('90 days');
  }
  expect(await state()).toEqual(checkpoint);
  await amount.fill('1');
  await amount.press('Enter');
  await saved();
  await options.reload();
  await expect(amount).toHaveValue('1');
  await options.getByLabel('Duration unit').selectOption('days');
  await amount.fill('90');
  await options.getByRole('button', { name: 'Apply' }).click();
  await saved();
  await options.reload();
  await expect(amount).toHaveValue('90');
  await expect(options.getByLabel('Duration unit')).toHaveValue('days');
  const after = await state();
  expect(after.data.settings).toMatchObject({ threshold: 5, hideDurationMs: 7776000000 });
  expect(after.writes - before.writes).toBe(4);
  expect(after.log.filter((m) => m.type === 'updateSettings')).toHaveLength(4);
  console.log('Options profile', {
    bytes: after.bytes,
    writes: after.writes - before.writes,
    version: context.browser()!.version(),
  });
});

for (const colorScheme of themes) {
  test('axe Options and keyboard walkthrough in ' + colorScheme, async () => {
    await setup();
    await options.emulateMedia({ colorScheme });
    const press = (key: string) => options.keyboard.press(key);
    const slider = options.getByRole('slider', { name: 'Hide after' });
    const profiles = async () => {
      for (const name of ['Gentle', 'Balanced', 'Aggressive']) {
        await press('Tab');
        await focused(options.locator('#' + name));
      }
    };
    const manual = async () => {
      for (const name of ['Dwell time', 'Visible floor']) {
        await press('Tab');
        await focused(options.getByRole('slider', { name }));
      }
    };
    await profiles();
    await press('Tab');
    await focused(slider);
    await audit(options, 'Options ' + colorScheme);
    await press('ArrowLeft');
    await saved();
    await focused(slider);
    await expect(slider).toHaveValue('2');
    await manual();
    await press('Tab');
    const checkPreset = async (name: string) => {
      const radio = options.getByRole('radio', { name, exact: true });
      await expect(radio).toBeChecked();
      await focused(radio, radio.locator('..'));
    };
    await checkPreset('2 days');
    await press('ArrowLeft');
    await saved();
    await checkPreset('1 day');
    for (const name of ['2 days', '7 days', '30 days']) {
      await press('ArrowRight');
      await saved();
      await checkPreset(name);
    }
    await press('ArrowRight');
    await checkPreset('Custom');
    await press('Tab');
    const amount = options.getByLabel('Custom duration');
    await focused(amount);
    await press('Control+a');
    await press('0');
    await press('Enter');
    await expect(amount).toHaveAttribute('aria-invalid', 'true');
    await focused(amount);
    await audit(options, 'Options invalid duration ' + colorScheme);
    await press('Control+a');
    await press('6');
    await press('Tab');
    const unit = options.getByLabel('Duration unit');
    await focused(unit);
    await press('Home');
    await expect(unit).toHaveValue('hours');
    await press('Tab');
    const apply = options.getByRole('button', { name: 'Apply' });
    await focused(apply);
    await press('Space');
    await saved();
    await focused(apply);
    expect((await state()).data.settings).toMatchObject({ hideDurationMs: 21600000 });

    await worker.evaluate(async () => {
      const local = (globalThis as Probe).chrome.storage.local;
      const { meta } = await local.get('meta');
      await local.set({ meta: { ...(meta as object), storageFull: true } });
    });
    await options.reload();
    await expect(options.locator('#full')).toBeVisible();
    await audit(options, 'Options storageFull ' + colorScheme);
    await profiles();
    await press('Tab');
    await focused(slider);
    await manual();
    await press('Tab');
    await checkPreset('Custom');
    for (const control of [amount, unit, apply]) {
      await press('Tab');
      await focused(control);
    }
    const cancel = options.locator('#cancel');
    const confirm = options.locator('#confirm');
    for (const action of ['resetHidden', 'deleteAll']) {
      const trigger = options.locator('#' + action);
      await press('Tab');
      await focused(trigger);
      await press('Enter');
      await focused(cancel);
      await audit(options, action + ' dialog ' + colorScheme);
      await press('Shift+Tab');
      await focused(confirm);
      await press('Tab');
      await focused(cancel);
      await press('Escape');
      await focused(trigger);
      await press('Space');
      await focused(cancel);
      await press('Enter');
      await focused(trigger);
      await press('Enter');
      await press('Tab');
      await focused(confirm);
      await press('Space');
      await expect(options.locator('#status')).toContainText(
        action === 'deleteAll' ? 'deleted' : 'reset',
      );
      await focused(trigger);
    }
    for (const button of ['logging', 'copy', 'download', 'clear']) {
      await press('Tab');
      await focused(options.locator('#' + button));
    }
  });
}

test('cancel and Escape are inert, confirmed reset preserves stats and exemptions, deletion clears history once', async () => {
  await setup();
  await worker.evaluate(async () => {
    const t = Date.now();
    await (globalThis as Probe).chrome.storage.local.set({
      'v:aaaaaaaaaaa': { c: 3, n: 7, f: t, l: t, ch: null, chn: null, hc: t },
      hiddenIndex: { aaaaaaaaaaa: t },
      exemptIndex: { bbbbbbbbbbb: 'w' },
      'stats:lastLoad': { at: t, fresh: 2, served: 3 },
    });
  });
  const before = await state();
  for (const action of ['resetHidden', 'deleteAll']) {
    const button = options.locator('#' + action);
    await button.focus();
    await options.keyboard.press('Enter');
    await expect(options.getByRole('dialog')).toBeVisible();
    await expect(options.locator('#cancel')).toBeFocused();
    await options.keyboard.press('Escape');
    await expect(button).toBeFocused();
    await button.click();
    await options.locator('#cancel').click();
    await expect(button).toBeFocused();
  }
  expect(await state()).toEqual(before);
  await options.locator('#resetHidden').click();
  await options.keyboard.press('Tab');
  await expect(options.locator('#confirm')).toBeFocused();
  await options.keyboard.press('Space');
  await expect(options.locator('#status')).toContainText('reset');
  await expect(options.locator('#resetHidden')).toBeFocused();
  const reset = await state();
  expect(reset.data).toMatchObject({
    hiddenIndex: {},
    'v:aaaaaaaaaaa': { c: 0, n: 7, hc: null },
    exemptIndex: before.data.exemptIndex,
    'stats:lastLoad': before.data['stats:lastLoad'],
    meta: before.data.meta,
  });
  expect(reset.data.hiddenIndex).toEqual({});
  await options.locator('#deleteAll').click();
  await expect(options.getByRole('dialog')).toContainText('cannot be undone');
  await options.locator('#confirm').click();
  await expect(options.locator('#status')).toContainText('deleted');
  const after = await state();
  const expected = { ...before.data };
  delete expected['v:aaaaaaaaaaa'];
  expect(after.data).toStrictEqual({
    ...expected,
    meta: { ...(before.data.meta as object), epoch: 2 },
    hiddenIndex: {},
    exemptIndex: {},
    'stats:lastLoad': { at: 0, served: 0, fresh: 0 },
  });
  expect(Object.keys(after.data).some((k) => k.startsWith('v:'))).toBe(false);
  expect(after.log.filter((m) => ['resetHidden', 'deleteAll'].includes(m.type))).toEqual([
    { v: 1, type: 'resetHidden', epoch: 1 },
    { v: 1, type: 'deleteAll', epoch: 1 },
  ]);
});

test('concurrent Popup and Options patches merge and old views cannot save after deletion', async () => {
  await setup();
  const stale = await context.newPage();
  await stale.goto(url);
  await expect(stale.locator('#controls')).toBeVisible();
  const popup = await context.newPage();
  await popup.goto(new URL('/popup.html', url).href);
  await expect(popup.locator('#enabled')).toBeEnabled();
  await Promise.all([
    popup.locator('#shieldEnabled').evaluate((el: HTMLInputElement) => el.click()),
    options.locator('#Aggressive').evaluate((el: HTMLButtonElement) => el.click()),
  ]);
  await saved();
  await expect(popup.locator('#shieldEnabled')).not.toBeChecked();
  await options.locator('input[value="30"]').evaluate((el: HTMLInputElement) => el.click());
  await saved();
  const before = await state();
  expect(before.data.settings).toMatchObject({
    shieldEnabled: false,
    threshold: 1,
    dwellMs: 1000,
    visibleFloor: 4,
    hideDurationMs: 2592000000,
  });
  await options.evaluate(() => {
    document.getElementById('deleteAll')!.click();
    document.getElementById('confirm')!.click();
  });
  await expect(options.locator('#status')).toContainText('deleted');
  const deleted = await state();
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#settings'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#overview'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#removed'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#enabled'));
  await popup.keyboard.press('Space');
  await focused(popup.locator('#retry'));
  await stale.locator('input[value="7"]').evaluate((el: HTMLInputElement) => el.click());
  await expect(stale.locator('#retry')).toBeVisible();
  const after = await state();
  expect(after.log.slice(-2)).toMatchObject([
    { type: 'updateSettings', epoch: 1 },
    { type: 'updateSettings', epoch: 1 },
  ]);
  expect(after.writes).toBe(deleted.writes);
  expect(after.data).toEqual(deleted.data);
  expect(after.data.settings).toEqual(before.data.settings);
  await popup.keyboard.press('Enter');
  await focused(popup.locator('#enabled'));
  await stale.bringToFront();
  await expect(stale.locator('#retry')).toBeFocused();
  await stale.keyboard.press('Space');
  await focused(stale.locator('#threshold'));
  await expect(stale.locator('#mode')).toHaveText('Aggressive');
  await expect(stale.locator('input[value="30"]')).toBeChecked();
  await stale.locator('input[value="7"]').check();
  await expect(stale.locator('#status')).toHaveText('Settings saved');
  expect((await state()).log.at(-1)).toMatchObject({ type: 'updateSettings', epoch: 2 });
});

test('an open homepage flushes its old epoch after deletion without recreating any data', async () => {
  await setup();
  const page = await context.newPage();
  await page.goto(home);
  await page.bringToFront();
  await expect(page.locator('[data-newhome-ui=shield]').first()).toBeAttached();
  await expect.poll(async () => (await state()).log.some((m) => m.type === 'exempt')).toBe(true);
  await options.evaluate(() => {
    document.getElementById('deleteAll')!.click();
    document.getElementById('confirm')!.click();
  });
  await expect(options.locator('#status')).toContainText('deleted');
  const deleted = await state();
  expect(deleted.data.receipts).toEqual({});
  await expect
    .poll(
      async () =>
        (await state()).log
          .slice(deleted.log.length)
          .some((m) => m.type === 'impressions' && m.epoch === 1),
      { timeout: 9000 },
    )
    .toBe(true);
  await expect(page.locator('[data-newhome-ui]')).toHaveCount(0);
  const after = await state();
  expect(after.data).toEqual(deleted.data);
  expect(after.writes).toBe(deleted.writes);
});

test('Incognito focus blocks Options reads, edits and destructive commands in the worker', async () => {
  const details = await context.newPage();
  await details.goto('chrome://extensions/?id=' + new URL(worker.url()).host);
  const toggle = details.locator('#allow-incognito cr-toggle');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await context.close();
  await launch();
  await setup();
  await options.locator('#logging').click();
  await expect(options.locator('#log-status')).toContainText('Logging on');
  const before = await state();
  const opened = context.waitForEvent('page');
  await worker.evaluate(async (home) => {
    const win = await (globalThis as Probe).chrome.windows.create({ url: home, incognito: true });
    if (!win?.incognito) throw new Error('Expected private window');
  }, home);
  const privateTab = await opened;
  await privateTab.waitForLoadState();
  await privateTab.bringToFront();
  await expect
    .poll(() =>
      worker.evaluate(
        async () =>
          (
            await (globalThis as Probe).chrome.tabs.query({ active: true, lastFocusedWindow: true })
          )[0]?.incognito,
      ),
    )
    .toBe(true);
  await expect(privateTab.locator('[data-newhome-ui]')).toHaveCount(0);
  const replies = await options.evaluate(async () => {
    const api = (globalThis as Probe).chrome;
    return Promise.all(
      ['getSettings', 'updateSettings', 'deleteAll', 'resetHidden', 'diagnosticControl'].map(
        (type) =>
          api.runtime.sendMessage({
            v: 1,
            type,
            epoch: 1,
            action: 'export',
            patch: { threshold: 5 },
          }),
      ),
    );
  });
  for (const reply of replies) expect(reply).toMatchObject({ ok: false, code: 'context_changed' });
  await options.reload();
  await expect(options.locator('#retry')).toBeVisible();
  await expect(options.locator('#controls')).toBeHidden();
  const after = await state();
  expect(after.data).toEqual(before.data);
  expect(after.writes).toBe(before.writes);
  expect(after.bytes).toBe(before.bytes);
  expect(
    after.log.filter((m) => m.type === 'contentEvents' || m.type === 'diagnosticStart'),
  ).toEqual([]);
});

test('Diagnostics captures a failed probe and real Home events, exports matching JSON and wipes history', async () => {
  await setup();
  const logging = options.locator('#logging');
  const status = options.locator('#log-status');
  await expect(logging).not.toBeChecked();
  await logging.focus();
  await options.keyboard.press('Space');
  await expect(status).toContainText('Logging on');
  await focused(logging);
  const popup = await context.newPage();
  await popup.goto(new URL('/popup.html', url).href);
  await expect(popup.locator('#status')).toHaveText('YouTube homepage only');
  await worker.evaluate(async () => {
    const api = (globalThis as Probe).chrome;
    const t = Date.now();
    await api.storage.local.set({
      hiddenIndex: { vid00000002: t },
      'v:vid00000002': { c: 3, n: 3, f: t, l: t, ch: null, chn: null, hc: null },
    });
    Object.defineProperty(api.tabs, 'sendMessage', {
      value: async () => {
        throw new Error('sensitive probe failure');
      },
    });
    Object.defineProperty(api.windows, 'create', {
      value: async () => {
        throw new Error('Blocked by policy');
      },
    });
  });
  const page = await context.newPage();
  await page.goto(home);
  await page.bringToFront();
  await expect(page.locator('.newhome-hidden')).toHaveCount(1);
  await popup.reload();
  await expect(popup.locator('#status')).toHaveText('Health unavailable');
  const button = page
    .locator('[data-newhome-ui=shield]')
    .first()
    .getByRole('button', { name: /Shield/ });
  await button.press('Enter');
  await expect(page.getByRole('alert')).toContainText('administrator');
  await page.waitForTimeout(2200);
  await page.evaluate(() => {
    const unknown = document.createElement('ytd-future-card-renderer');
    unknown.textContent = 'private-canary';
    unknown.setAttribute('title', 'sensitive');
    document.querySelector('ytd-continuation-item-renderer')!.replaceWith(unknown);
  });
  await page.waitForTimeout(400);
  await page.evaluate(() =>
    document.querySelector('ytd-future-card-renderer')!.append('private-canary'),
  );
  await expect(page.locator('.newhome-hidden')).toHaveCount(0);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('yt-navigate-start'));
    window.dispatchEvent(new Event('yt-navigate-finish'));
  });
  await expect(page.locator('html')).toHaveAttribute('data-newhome-route-state', /"enterCount":2/);
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    history.pushState({}, '', '/watch?v=private-canary');
    window.dispatchEvent(new Event('yt-navigate-finish'));
  });
  await options.bringToFront();
  await expect
    .poll(async () => (await state()).log.some((m) => m.type === 'popupEvents'))
    .toBe(true);
  // Capture the exact clipboard payload without changing the user's clipboard.
  await options.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: async (text: string) => {
        document.body.dataset.copied = text;
      },
    });
  });
  await options.locator('#copy').press('Enter');
  await expect(status).toContainText('Copied');
  const json = await options.evaluate(() => document.body.dataset.copied!);
  const savedFile = options.waitForEvent('download');
  await options.locator('#download').click();
  const download = await savedFile;
  expect(download.suggestedFilename()).toBe('newhome-diagnostics.json');
  expect(fs.readFileSync(await download.path(), 'utf8')).toBe(json);
  expect(json).not.toMatch(/private-canary|sensitive|vid0000|Sample|https:|cookie|generation/i);
  const { version, entries }: { version: number; entries: LogEvent[] } = JSON.parse(json);
  expect(version).toBe(1);
  expect(new Set(entries.map((e) => e.source))).toEqual(
    new Set(['options', 'content', 'sw', 'popup']),
  );
  for (const e of entries) expect(new Date(e.timestamp).toISOString()).toBe(e.timestamp);
  const probe = entries.find((e) => e.event === 'HOME_PROBE');
  expect(probe).toMatchObject({
    level: 'warn',
    details: { code: 'rejected', ms: expect.any(Number), id: expect.any(String) },
  });
  expect(entries.find((e) => e.event === 'popup.health')?.details).toEqual({
    id: probe!.details.id,
    code: 'unavailable',
  });
  expect(entries.find((e) => e.event === 'adapter.parse')?.details).toMatchObject({
    matched: 5,
    ignored: expect.any(Number),
    unknown: expect.any(Number),
  });
  for (const event of [
    'home.enter',
    'home.refresh',
    'home.exit',
    'adapter.health',
    'dwell.start',
    'dwell.count',
    'dwell.cancel',
    'exempt',
    'hide',
    'shield.open',
    'feed.failOpen',
  ])
    expect(entries.map((e) => e.event)).toContain(event);
  const parses = entries.filter(
    (e) =>
      e.event === 'adapter.parse' &&
      e.details.id === entries.find((x) => x.event === 'home.enter')?.details.id &&
      e.details.tags?.includes('ytd-future-card-renderer'),
  );
  expect(parses).toHaveLength(1);
  expect(entries.find((e) => e.event === 'feed.failOpen')?.details.code).toBe('missing-boundary');
  expect(entries.find((e) => e.event === 'shield.open')?.details.code).toBe('policy_blocked');
  await options.locator('#clear').click();
  await expect(status).toHaveText('Logs cleared.');
  await options.locator('#copy').click();
  await expect(status).toHaveText('Copied 0 events.');
  await logging.press('Space');
  await expect(status).toContainText('Logging off');
  await logging.press('Space');
  await expect(status).toContainText('Logging on');
  await options.locator('#deleteAll').click();
  await options.locator('#confirm').click();
  await expect(options.locator('#status')).toContainText('deleted');
  await expect(logging).not.toBeChecked();
  expect((await state()).data.diagnostics).toBeUndefined();
});
