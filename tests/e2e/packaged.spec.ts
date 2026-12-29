import { expect, type Page, type Worker } from '@playwright/test';
import { cardId, cards, home } from '../fixtures/storage-stress';
import { mountHome, signedInIds } from '../fixtures/hydration';
import { audit, focused, themes } from './accessibility';
import { test, french, watch, delayed } from './packaged';

type ExtensionScope = typeof globalThis & { chrome: typeof browser };
const read = (worker: Worker) =>
  worker.evaluate(() => (globalThis as ExtensionScope).chrome.storage.local.get(null));
const shield = '[data-newhome-ui=shield]';
const owned = '[data-newhome-ui], .newhome-hidden';

// Load the actual popup document behind the selected tab so its active-tab query
// sees the same page as a toolbar open. No context, messages or data are mocked.
async function status(popup: Page, tab: Page, text: string) {
  await tab.bringToFront();
  await popup.reload();
  await expect(popup.locator('#status')).toHaveText(text);
}

test('ZIP: Removed uses only anonymous thumbnail GETs, handles offline and restores both Home tabs by keyboard', async ({
  app,
}) => {
  const { context, extension, worker, expected, images } = app;
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 354, height: 600 });
  await popup.goto(extension + '/popup.html');
  await expect(popup.locator('#removed')).toHaveText('Removed (0)');
  images.popup = popup;
  images.jpeg = Buffer.from(
    await popup.evaluate(
      () => document.createElement('canvas').toDataURL('image/jpeg').split(',')[1]!,
    ),
    'base64',
  );
  await context.addCookies([
    { name: 'test', value: 'private', url: 'https://i.ytimg.com/', sameSite: 'None', secure: true },
  ]);
  const ids = [cardId(1), cardId(2), cardId(30)];
  await worker.evaluate(async (ids) => {
    const local = (globalThis as ExtensionScope).chrome.storage.local;
    const now = Date.now();
    await local.set({
      hiddenIndex: Object.fromEntries(ids.map((id, i) => [id, now - i])),
      ...Object.fromEntries(
        ids.map((id, i) => [
          'v:' + id,
          { c: 3, n: 3, f: now, l: now, hc: null, ch: null, chn: 'Channel', title: 'Video ' + i },
        ]),
      ),
    });
  }, ids);
  expected.push(home, home);
  const tabs = [await context.newPage(), await context.newPage()];
  for (const tab of tabs) {
    await tab.goto(home);
    await expect(tab.locator('.newhome-hidden')).toHaveCount(2);
  }
  await popup.bringToFront();
  await popup.reload();
  const removed = popup.locator('#removed');
  await expect(removed).toHaveText('Removed (3)');
  await expect(popup.locator('img')).toHaveCount(0);
  for (const key of ['settings', 'overview', 'removed']) {
    await popup.keyboard.press('Tab');
    await focused(popup.locator('#' + key));
  }
  images.allowed.set(cardId(1), 'ok').set(cardId(2), 'offline').set(cardId(30), 'deny');
  await popup.keyboard.press('Enter');
  const img = popup.locator('#videos img').first();
  await expect(img).toHaveJSProperty('naturalWidth', 300);
  await expect(img).toHaveAttribute('alt', '');
  await expect(img).toHaveAttribute('loading', 'lazy');
  await expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(img).toHaveAttribute('crossorigin', 'anonymous');
  await expect(popup.locator('.thumbnail:empty')).toHaveCount(2);
  expect(images.seen.slice().sort()).toEqual(ids);
  await popup.keyboard.press('Tab');
  const first = popup.locator('#videos button').first();
  for (const colorScheme of themes) {
    await popup.emulateMedia({ colorScheme });
    await focused(first);
    await audit(popup, 'Removed ' + colorScheme);
  }
  await popup.keyboard.press('Space');
  await expect(removed).toHaveText('Removed (2)');
  await expect(first).toHaveAccessibleName('Unhide Video 1');
  await focused(first);
  for (const tab of tabs) await expect(tab.locator('.newhome-hidden')).toHaveCount(1);
  const state = await read(worker);
  expect(state.exemptIndex).toEqual({ [cardId(1)]: 'u' });
  expect(state['v:' + cardId(1)]).not.toHaveProperty('title');
  expect(JSON.stringify(state)).not.toMatch(/ytimg|data:image|base64/);
  await expect(popup.locator('.thumbnail:empty')).toHaveCount(2);
  await popup.keyboard.press('Shift+Tab');
  await focused(removed);
  await popup.keyboard.press('Shift+Tab');
  await popup.keyboard.press('Enter');
  await expect(popup.locator('#videos img')).toHaveCount(0);
  images.allowed.clear();
  await popup.reload();
  await expect(removed).toHaveText('Removed (2)');
  await expect(popup.locator('#details')).toBeVisible();
});

test('ZIP: Removed keeps every title, thumbnail, timing and action through scroll and pagination', async ({
  app,
}) => {
  const { context, extension, worker, expected, images } = app;
  const popup = await context.newPage();
  images.popup = popup;
  await popup.setViewportSize({ width: 354, height: 600 });
  await popup.goto(extension + '/popup.html');
  await expect(popup.locator('#removed')).toBeVisible();
  images.jpeg = Buffer.from(
    await popup.evaluate(
      () => document.createElement('canvas').toDataURL('image/jpeg').split(',')[1]!,
    ),
    'base64',
  );
  const ids = Array.from({ length: 27 }, (_, i) => cardId(i + 11));
  for (const id of ids) images.allowed.set(id, 'ok');
  // First three have titles. The next ten were hidden before title storage.
  const seed = async (offset: number, end: number) =>
    worker.evaluate(
      async ({ ids, offset, end }) => {
        const local = (globalThis as ExtensionScope).chrome.storage.local;
        const now = Date.now();
        const { hiddenIndex } = await local.get('hiddenIndex');
        const entries: Record<string, unknown> = {};
        const index = { ...(hiddenIndex as Record<string, number>) };
        for (let i = offset; i < end; i++) {
          const id = ids[i]!;
          index[id] = now - i * 10000;
          entries['v:' + id] = {
            c: 3,
            n: 3,
            f: now,
            l: now,
            hc: i < 13 ? index[id] : null,
            ch: null,
            chn: 'Channel ' + i,
            ...(i < 3 || i >= 13 ? { title: 'Engineering deep dive ' + (11 + i) } : {}),
          };
        }
        await local.set({ ...entries, hiddenIndex: index });
      },
      { ids, offset, end },
    );
  await seed(0, 13);
  expected.push(home);
  const page = await context.newPage();
  await page.goto(home);
  await expect(page.locator(shield)).toHaveCount(10);
  await page
    .locator('#contents')
    .first()
    .evaluate((el, html) => el.insertAdjacentHTML('beforeend', html), cards(11, 13));
  await expect(page.locator('.newhome-hidden')).toHaveCount(13);
  await seed(13, 27);
  await status(popup, page, 'Active');
  await popup.locator('#removed').evaluate((el: HTMLElement) => el.click());
  const rows = popup.locator('#videos li');
  await expect(rows).toHaveCount(25);
  await popup.bringToFront();
  const check = async (index: number, i: number) => {
    const row = rows.nth(index);
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expect(row).toBeInViewport({ ratio: 0.98 });
    const title = 'Engineering deep dive ' + (11 + i);
    await expect(row.locator('strong')).toHaveText(title);
    await expect(row.locator('strong')).toBeVisible();
    await expect(row.locator('.timing')).toBeVisible();
    await expect(row.locator('img')).toBeVisible();
    await expect(row.locator('small').first()).toHaveText('Channel ' + i);
    await expect(row.locator('.timing')).toHaveText(i < 13 ? 'Hidden here' : 'Next refresh');
    const image = row.locator('img');
    await expect(image).toHaveAttribute(
      'src',
      'https://i.ytimg.com/vi/' + ids[i] + '/mqdefault.jpg',
    );
    await expect(image).toHaveJSProperty('naturalWidth', 300);
    await expect(row.getByRole('button', { name: 'Unhide ' + title, exact: true })).toBeEnabled();
  };
  for (let i = 0; i < 25; i++) await check(i, i);
  expect(
    await popup
      .locator('#videos')
      .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
  ).toBeLessThanOrEqual(1);
  for (const colorScheme of themes) {
    await popup.emulateMedia({ colorScheme });
    await audit(popup, 'Removed bottom ' + colorScheme);
  }
  for (let i = 24; i >= 0; i--) await check(i, i);
  await page.bringToFront();
  await popup.locator('#next').evaluate((el: HTMLElement) => el.click());
  await expect(rows).toHaveCount(2);
  await check(0, 25);
  await check(1, 26);
  await rows
    .last()
    .locator('button')
    .evaluate((el: HTMLElement) => el.click());
  await expect(popup.locator('#removed')).toHaveText('Removed (26)');
});

test('ZIP: 5000 hides fit a toolbar-sized viewport with keyboard access to the last row', async ({
  app,
}) => {
  const { context, extension, worker, images } = app;
  const popup = await context.newPage();
  images.popup = popup;
  await popup.setViewportSize({ width: 354, height: 600 });
  await popup.goto(extension + '/popup.html');
  await popup.locator('#removed').press('Space');
  await expect(popup.locator('#feedback')).toHaveText('No hidden videos.');
  expect(images.seen).toHaveLength(0);
  const ids = Array.from({ length: 5000 }, (_, i) => cardId(i + 1));
  await worker.evaluate(async (ids) => {
    const now = Date.now();
    await (globalThis as ExtensionScope).chrome.storage.local.set({
      hiddenIndex: Object.fromEntries(ids.map((id, i) => [id, now - i])),
      ['v:' + ids[0]]: {
        c: 3,
        n: 3,
        f: now,
        l: now,
        hc: null,
        ch: null,
        chn: 'C'.repeat(64),
        title: 'A'.repeat(118),
      },
    });
  }, ids);
  await popup.reload();
  await expect(popup.locator('#removed')).toHaveText('Removed (5000)');
  for (const id of [...ids.slice(0, 25), ...ids.slice(-25)]) images.allowed.set(id, 'offline');
  await popup.locator('#removed').press('Enter');
  const rows = popup.locator('#videos button');
  await expect(rows).toHaveCount(25);
  const check = async () => {
    expect(
      await popup.evaluate(() => {
        const list = document.getElementById('videos')!;
        return (
          ['settings', 'status'].every((id) => {
            const el = document.getElementById(id)!;
            return el.scrollWidth <= el.clientWidth;
          }) &&
          getComputedStyle(document.querySelector('h1')!).whiteSpace === 'nowrap' &&
          document.documentElement.scrollWidth <= 354 &&
          document.documentElement.scrollHeight <= 600 &&
          list.scrollWidth <= list.clientWidth &&
          list.clientHeight <= 320 &&
          list.scrollHeight > list.clientHeight &&
          document.getElementById('pages')!.getBoundingClientRect().bottom <= 600
        );
      }),
    ).toBe(true);
  };
  await check();
  for (const colorScheme of themes) {
    await popup.emulateMedia({ colorScheme });
    await audit(popup, 'Removed legacy and long titles ' + colorScheme);
  }
  for (let i = 0; i < 25; i++) await popup.keyboard.press('Tab');
  await focused(rows.last());
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#next'));
  await popup.keyboard.press('Tab');
  await focused(popup.locator('#last'));
  await popup.keyboard.press('Enter');
  await expect(rows.last()).toHaveAccessibleName('Unhide Previously hidden video ' + cardId(5000));
  await expect(popup.locator('#videos strong').last()).toHaveText('Previously hidden video');
  await expect(popup.locator('#videos .timing').last()).toHaveText('Removed');
  await focused(rows.last());
  await check();
  await expect(popup.locator('.thumbnail:empty').last()).toBeAttached();
});

test('ZIP: Popup opens the Settings tab and Aggressive hides after one pass with a four-card guard', async ({
  app,
}) => {
  const { context, extension, worker, expected } = app;
  const popup = await context.newPage();
  await popup.goto(extension + '/popup.html');
  await expect(popup.locator('#enabled')).toBeEnabled();
  const opened = context.waitForEvent('page');
  await popup.getByRole('button', { name: 'Settings' }).press('Enter');
  const settings = await opened;
  await expect(settings).toHaveURL(extension + '/options.html');
  await expect(settings.getByRole('heading', { level: 2 })).toHaveText([
    'Removal Aggressiveness',
    'Duration & History',
    'Data Management',
    'Diagnostics',
  ]);
  await settings.locator('#Aggressive').click();
  await expect(settings.locator('#status')).toHaveText('Settings saved');
  await settings.reload();
  await expect(settings.locator('#mode')).toHaveText('Aggressive');
  expect((await read(worker)).settings).toMatchObject({
    threshold: 1,
    dwellMs: 1000,
    visibleFloor: 4,
  });

  expected.push(home, home);
  const page = await context.newPage();
  await page.goto(home);
  await expect(page.locator(shield)).toHaveCount(10);
  await page.waitForTimeout(1350);
  await settings.bringToFront();
  await expect
    .poll(() => read(worker))
    .toMatchObject({
      ['v:' + cardId(1)]: { n: 1, c: 1 },
      ['v:' + cardId(2)]: { n: 1, c: 1 },
    });
  expect((await read(worker))['v:' + cardId(1)]).toMatchObject({
    title: 'Engineering deep dive 1',
  });
  await expect(page.locator('.newhome-hidden')).toHaveCount(0);
  app.images.popup = popup;
  await popup.setViewportSize({ width: 354, height: 600 });
  for (const n of [1, 2]) app.images.allowed.set(cardId(n), 'offline');
  async function checkRows(text: string) {
    await status(popup, page, 'Active');
    await popup.locator('#removed').evaluate((el: HTMLElement) => el.click());
    await expect(popup.locator('#videos .timing')).toHaveText([text, text]);
    expect(await popup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      354,
    );
  }
  await checkRows('Next refresh');
  await page.reload();
  await expect(page.locator('.newhome-hidden')).toHaveCount(2);
  await checkRows('Hidden here');
  const cards = page.locator('ytd-rich-item-renderer');
  // Four visible with no continuation is healthy. One fewer must arm the stall timer.
  await cards.evaluateAll((nodes) => nodes.slice(6).forEach((node) => node.remove()));
  await expect(page.locator(shield)).toHaveCount(4);
  await expect(page.locator('.newhome-hidden')).toHaveCount(2);
  await cards
    .last()
    .evaluate((node) => node.replaceWith(document.createElement('ytd-continuation-item-renderer')));
  await expect(page.locator(shield)).toHaveCount(3);
  await expect(page.locator('.newhome-hidden')).toHaveCount(2);
  await expect(page.locator('.newhome-hidden,[data-newhome-ui=recovery]')).toHaveCount(0, {
    timeout: 7000,
  });
  await expect(page.locator(shield)).toHaveCount(5);
  await status(popup, page, 'Hiding paused for this load');
  await expect(cards.first()).toBeVisible();
  expect((await read(worker)).exemptIndex).toEqual({});
});

test('ZIP: real passes, next-load hiding, keyboard recovery, stats, Reset hidden and Delete all', async ({
  app,
}) => {
  const { context, worker, extension, expected } = app;
  expected.push(home, home, home, home);
  const options = await context.newPage();
  await options.goto(extension + '/options.html');
  const threshold = options.getByRole('slider', { name: 'Hide after' });
  await expect(threshold).toHaveValue('3');
  await options.locator('#Balanced').press('Space');
  await expect(options.locator('#status')).toHaveText('Settings saved');
  const duration = options.getByRole('radio', { name: '7 days' });
  await duration.click();
  await expect(duration).toBeChecked();
  await expect(options.locator('#controls')).toBeEnabled();
  await options.reload();
  await expect(threshold).toHaveValue('2');
  await expect(duration).toBeChecked();

  const popup = await context.newPage();
  await popup.goto(extension + '/popup.html');
  const page = await context.newPage();
  const videos = page.locator('ytd-rich-item-renderer');
  for (const pass of [1, 2]) {
    await page.bringToFront();
    await page.goto(home);
    await expect(page.locator(shield)).toHaveCount(10);
    await expect(videos.first()).toBeInViewport({ ratio: 0.99 });
    await expect(videos.nth(2)).not.toBeInViewport();
    await page.waitForTimeout(2200); // Continuous foreground dwell, then flush on visibility change.
    await popup.bringToFront();
    await expect
      .poll(() => read(worker))
      .toMatchObject({
        ['v:' + cardId(1)]: { n: pass, c: pass },
        ['v:' + cardId(2)]: { n: pass, c: pass },
      });
    expect((await read(worker))['v:' + cardId(3)]).toBeUndefined();
    await expect(page.locator('.newhome-hidden')).toHaveCount(0);
    await status(popup, page, 'Active');
    await expect(popup.locator('#latest')).toHaveText(pass === 1 ? '100%' : '80%');
    await expect(popup.locator('#channels li')).toHaveCount(2);
    await expect(popup.locator('#channels')).toContainText('Channel 1' + pass);
  }
  await page.reload();
  await expect(page.locator('.newhome-hidden')).toHaveCount(2);
  await expect(videos.first()).toBeHidden();
  await page.getByRole('button', { name: '2 hidden · Show' }).press('Enter');
  const panel = page.getByRole('dialog', { name: 'This is what we removed' });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Channel 1')).toBeVisible();
  await expect(panel.locator('[src],[href]')).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: 'Unhide Engineering deep dive 1' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(videos.first()).toBeVisible();
  await expect(videos.nth(1)).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(panel).not.toBeVisible();
  await expect
    .poll(() => read(worker))
    .toMatchObject({
      exemptIndex: { [cardId(1)]: 'u' },
      hiddenIndex: { [cardId(2)]: expect.any(Number) },
    });
  await status(popup, page, 'Active');
  await expect(popup.locator('#hidden')).toHaveText('2');

  await options.bringToFront();
  await options.locator('#resetHidden').click();
  await options.locator('#confirm').click();
  await expect(options.locator('#status')).toContainText('Hidden videos reset');
  const reset = await read(worker);
  expect(reset.hiddenIndex).toEqual({});
  expect(reset.exemptIndex).toEqual({ [cardId(1)]: 'u' });
  expect(reset['v:' + cardId(2)]).not.toHaveProperty('title');
  expect(reset['v:' + cardId(2)]).toMatchObject({ c: 0, n: 2 });
  await page.reload();
  await expect(page.locator(shield)).toHaveCount(10);
  await expect(page.locator('.newhome-hidden')).toHaveCount(0);
  await status(popup, page, 'Active');
  await expect(popup.locator('#hidden')).toHaveText('2');
  await options.bringToFront();
  await options.locator('#deleteAll').click();
  await options.locator('#confirm').click();
  await expect(options.locator('#status')).toHaveText('All history deleted. Settings kept.');
  const deleted = await read(worker);
  expect(deleted.settings).toEqual(reset.settings);
  expect(Object.keys(deleted).filter((key) => key.startsWith('v:'))).toEqual([]);
  expect(deleted.exemptIndex).toEqual({});
  expect(deleted.receipts).toEqual({});
  await popup.reload();
  await expect(popup.locator('dd')).toHaveText(['0', '—', '—']);
  await expect(popup.locator('#empty')).toBeVisible();
});

test('ZIP: per-tab health, locale fail-open and both Popup switches on reload', async ({ app }) => {
  const { context, extension, expected, worker } = app;
  expected.push(home, french, home, home, home);
  const popup = await context.newPage();
  await popup.goto(extension + '/popup.html');
  const page = await context.newPage();
  await page.goto(home);
  await expect(page.locator(shield)).toHaveCount(10);
  const bad = await context.newPage();
  await bad.goto(french);
  await status(popup, bad, 'Degraded');
  await expect(bad.locator(owned)).toHaveCount(0);
  await status(popup, page, 'Active');
  const master = popup.getByRole('checkbox', { name: 'Enable NewHome' });
  const toggle = popup.getByRole('checkbox', { name: 'Algorithm Shield' });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await status(popup, page, 'Active');
  await expect(page.locator(shield)).toHaveCount(0);
  await master.click();
  await expect(popup.locator('#status')).toHaveText('Paused');
  await toggle.click();
  await expect(toggle).toBeChecked();
  // The outgoing active load may flush its dwell on pagehide. A paused load
  // must never register a new receipt, even if the old receipt advances.
  const loadIds = async () => Object.keys((await read(worker)).receipts as object).sort();
  const before = await loadIds();
  expect(before.length).toBeGreaterThan(0);
  await page.reload();
  await status(popup, page, 'Paused');
  await expect(page.locator(owned)).toHaveCount(0);
  expect(await loadIds()).toEqual(before);
  await master.click();
  await expect(master).toBeChecked();
  await page.reload();
  await expect(page.locator(shield)).toHaveCount(10);
  await status(popup, page, 'Active');
});

test('ZIP: trusted Shield opens one private watch tab and leaves the regular feed intact', async ({
  app,
}) => {
  const { context, cdp, worker, expected } = app;
  expected.push(home, watch);
  const page = await context.newPage();
  await page.goto(home);
  await expect(page.locator(shield)).toHaveCount(10);
  const opened = context.waitForEvent('page');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: /Shield/ }).first()).toBeFocused();
  await page.keyboard.press('Enter');
  const privateTab = await opened;
  await expect(privateTab).toHaveURL(watch);
  await expect(page).toHaveURL(home);
  const targets = (await cdp.send('Target.getTargets')).targetInfos.filter(
    (t) => t.type === 'page',
  );
  const privateTargets = targets.filter((t) => t.url === watch);
  expect(privateTargets).toHaveLength(1);
  expect(privateTargets[0]!.browserContextId).toBeTruthy();
  expect(privateTargets[0]!.browserContextId).not.toBe(
    targets.find((t) => t.url === home)!.browserContextId,
  );
  await expect.poll(() => read(worker)).toMatchObject({ exemptIndex: { [cardId(1)]: 's' } });
  await expect(privateTab.locator(owned)).toHaveCount(0);
});

test('ZIP: SPA exit and direct /watch stay inert even with a visible homepage grid', async ({
  app,
}) => {
  const { context, worker, extension, expected } = app;
  expected.push(home, watch);
  const popup = await context.newPage();
  await popup.goto(extension + '/popup.html');
  const page = await context.newPage();
  await page.goto(home);
  await expect(page.locator(shield)).toHaveCount(10);
  await page.evaluate((url) => {
    history.pushState({}, '', url);
    window.dispatchEvent(new Event('yt-navigate-finish'));
  }, watch);
  await expect(page.locator(owned)).toHaveCount(0);
  await status(popup, page, 'YouTube homepage only');
  const before = await read(worker);
  // Passive Chrome listeners also catch transient writes and read-only feature messages.
  const activity = await worker.evaluateHandle(() => {
    const { runtime, storage } = (globalThis as ExtensionScope).chrome;
    const events: string[] = [];
    storage.onChanged.addListener(() => events.push('write'));
    runtime.onMessage.addListener((_message, sender) => {
      if (sender.url?.startsWith('https://www.youtube.com/')) events.push('message');
    });
    return events;
  });
  await page.goto(watch);
  await expect(page.locator('ytd-rich-item-renderer').first()).toBeInViewport();
  await page.waitForTimeout(5300); // Beyond a real dwell and periodic flush.
  await expect(page.locator(owned)).toHaveCount(0);
  expect(await activity.jsonValue()).toEqual([]);
  expect(await read(worker)).toEqual(before);
});

test('ZIP: post-idle hydration and same-URL refresh use distinct served batches', async ({
  app,
}) => {
  const { worker, context, expected, extension } = app;
  expected.push(delayed);
  const popup = await context.newPage();
  await popup.goto(extension + '/popup.html');
  const tab = await context.newPage();
  await tab.goto(delayed);
  await tab.bringToFront();
  const current = () =>
    worker.evaluate(async () => {
      const api = (globalThis as ExtensionScope).chrome;
      const [active] = await api.tabs.query({ active: true, lastFocusedWindow: true });
      return api.tabs
        .sendMessage(active!.id!, { v: 1, type: 'getHomeLoad' }, { frameId: 0 })
        .then((reply: { loadId: string }) => reply.loadId)
        .catch(() => null);
    });
  await expect.poll(current).toBeTruthy();
  const first = (await current())!;
  await tab.evaluate(() => window.dispatchEvent(new Event('yt-navigate-finish')));
  expect((await read(worker)).receipts ?? {}).toEqual({});
  await expect(tab.locator(owned)).toHaveCount(0);
  // Stamp a browse, a bare grid, then its cards on separate observer turns.
  await tab.evaluate(() => {
    const home = document.createElement('ytd-browse');
    document.querySelector('ytd-app')!.append(home);
  });
  await tab.evaluate(() => {
    const home = document.querySelector('ytd-browse:last-of-type')!;
    home.setAttribute('page-subtype', 'home');
    home.append(document.createElement('ytd-rich-grid-renderer'));
  });
  await status(popup, tab, 'Loading…');
  expect((await read(worker)).receipts ?? {}).toEqual({});
  await tab.evaluate(() => {
    const contents = document
      .querySelector<HTMLTemplateElement>('#home')!
      .content.querySelector('#contents')!;
    document
      .querySelector('ytd-browse[page-subtype=home] ytd-rich-grid-renderer')!
      .append(contents.cloneNode(true));
  });
  await expect(tab.locator(shield)).toHaveCount(21);
  await expect(tab.locator(shield + ' section').first()).toHaveCSS('color-scheme', 'dark');
  await status(popup, tab, 'Active');
  expect(await current()).toBe(first);
  await expect
    .poll(() => read(worker))
    .toMatchObject({
      receipts: { [first]: { servedDone: true } },
      'stats:lastLoad': { served: 21 },
    });
  await tab.evaluate(() => {
    window.dispatchEvent(new Event('yt-navigate-start'));
    document.querySelector('ytd-browse[page-subtype=home]')!.remove();
    window.dispatchEvent(new Event('yt-navigate-finish'));
    window.dispatchEvent(new Event('yt-navigate-finish'));
  });
  const second = (await current())!;
  expect(second).toBeTruthy();
  expect(second).not.toBe(first);
  await tab.evaluate(mountHome);
  await expect(tab.locator(shield)).toHaveCount(21);
  await expect
    .poll(() => read(worker))
    .toMatchObject({ receipts: { [second]: { servedDone: true } } });
  expect(Object.keys((await read(worker)).receipts as object).sort()).toEqual(
    [first, second].sort(),
  );
  // Independent per-card observers can deliver the two dwell completions in either order.
  await expect
    .poll(
      async () => {
        const receipts = (await read(worker)).receipts as Record<string, { seen: string[] }>;
        return receipts[second]?.seen.slice().sort();
      },
      { timeout: 8000 },
    )
    .toEqual(signedInIds.slice(0, 2));
});
