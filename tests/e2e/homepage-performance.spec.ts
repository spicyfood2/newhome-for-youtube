import { test, expect, chromium } from '@playwright/test';
import {
  buildStressExtension,
  cleanStressExtension,
  session,
  home,
  writes,
  cards,
  cardId,
  type Probe,
} from '../fixtures/storage-stress';
import type { StatsDays } from '../../src/core/model';
import { IMPRESSION_FLUSH_MS } from '../../src/core/settings';

test.beforeAll(buildStressExtension);
test.afterAll(cleanStressExtension);
const hides = Array.from({ length: 20 }, (_, i) => 5 * (i + 1));

test('median enabled 50-card pass is at most 16 ms', async () => {
  test.setTimeout(60000);
  const app = await session(chromium);
  try {
    const samples: number[] = [];
    const { context, worker } = app;
    await app.options.locator('#logging').press('Space');
    await expect(app.options.locator('#log-status')).toContainText('Logging on');
    const start = await worker.evaluate(() => performance.now());
    const page = await context.newPage();
    for (let run = 0; run <= 20; run++) {
      await app.seed(hides.slice(0, 10));
      await page.goto(home);
      await page.waitForFunction(() => !!document.documentElement.dataset.newhomePass);
      const pass = await page.evaluate(() =>
        JSON.parse(document.documentElement.dataset.newhomePass!),
      );
      expect(pass).toMatchObject({ parsed: 50, observed: 40, shields: 40 });
      await expect(page.locator('.newhome-hidden')).toHaveCount(10);
      expect(pass.elapsed).toBeGreaterThan(0);
      if (run > 0) samples.push(Number(pass.elapsed.toFixed(3)));
      await expect
        .poll(async () =>
          worker.evaluate(async () => {
            const raw = await (globalThis as Probe).chrome.storage.local.get('stats:days');
            return Object.values(raw['stats:days'] as StatsDays).reduce((n, d) => n + d.hides, 0);
          }),
        )
        .toBe(10);
    }
    const ordered = [...samples].sort((a, b) => a - b);
    const median = (ordered[9]! + ordered[10]!) / 2;
    console.log(
      'benchmark ms',
      JSON.stringify({
        samples,
        median,
        p95: ordered[18],
        max: ordered[19],
        chrome: context.browser()?.version(),
      }),
    );
    expect(samples).toHaveLength(20);
    expect(median).toBeLessThanOrEqual(16);
    const duration = (await worker.evaluate(() => performance.now())) - start;
    const periodic = (await writes(worker)).filter(
      (call) => call.keys.includes('diagnostics') && call.at >= start,
    );
    expect(periodic.length).toBeLessThanOrEqual(Math.floor(duration / 5000) + 1);
    expect(periodic.every((call) => !call.error)).toBe(true);
    const snapshot = await app.options.evaluate(async () =>
      (globalThis as Probe).chrome.runtime.sendMessage({
        v: 1,
        type: 'diagnosticControl',
        action: 'export',
        epoch: 1,
      }),
    );
    expect(snapshot.snapshot.entries).toContainEqual(
      expect.objectContaining({ event: 'hide', details: expect.objectContaining({ count: 10 }) }),
    );
  } finally {
    await app.close();
  }
});

test('session writes scale with action and batch counts', async () => {
  test.setTimeout(45000);
  const app = await session(chromium);
  const { context, worker } = app;
  try {
    await app.seed(hides);
    const init = await writes(worker);
    expect(init.map((c) => c.op)).toEqual(['set']);
    const page = await context.newPage();
    await page.goto(home);
    const audit = async () => (await writes(worker)).slice(init.length);
    const phase = async (n: number) => {
      await expect.poll(async () => (await audit()).length, { timeout: 8000 }).toBe(n);
    };
    await phase(3);
    await expect(page.locator('.newhome-hidden')).toHaveCount(10);
    // A genuine activation, with only the fixture's default navigation cancelled.
    await page.evaluate(() =>
      document.addEventListener('click', (e) => e.preventDefault(), { once: true }),
    );
    await page.locator('h3 a').first().click({ timeout: 3000 });
    await phase(4);
    await page
      .locator('ytd-rich-item-renderer')
      .nth(1)
      .evaluate((node) =>
        node
          .querySelector('a')!
          .append(document.createElement('yt-thumbnail-overlay-progress-bar-view-model')),
      );
    await phase(5);
    await phase(6);
    for (const first of [51, 76]) {
      await page.evaluate(
        (html) => {
          const boundary = document.querySelector('ytd-continuation-item-renderer')!;
          const parsed = new DOMParser().parseFromString(html, 'text/html');
          boundary.replaceWith(
            ...parsed.body.children,
            document.createElement('ytd-continuation-item-renderer'),
          );
          window.scrollTo(0, document.body.scrollHeight);
        },
        cards(first, 25),
      );
      await phase(first === 51 ? 7 : 8);
    }
    await expect(page.locator('.newhome-hidden')).toHaveCount(20);
    await phase(9);
    // Force repeated observer scans and an entire idle periodic interval.
    for (let i = 0; i < 5; i++)
      await page.evaluate(() => {
        for (const node of document.querySelectorAll('h3 a'))
          node.append(document.createTextNode(' '));
      });
    await page.waitForTimeout(IMPRESSION_FLUSH_MS + 200);
    const calls = await audit();
    const batches = calls.filter(
      (c) =>
        c.keys.includes('stats:days') &&
        c.keys.some((k) => k.startsWith('v:')) &&
        !c.keys.includes('hiddenIndex'),
    );
    const data = await worker.evaluate(async () => {
      const raw = await (globalThis as Probe).chrome.storage.local.get([
        'stats:days',
        'exemptIndex',
      ]);
      const days = Object.values(raw['stats:days'] as StatsDays);
      return {
        hides: days.reduce((s, d) => s + d.hides, 0),
        impressions: days.reduce((s, d) => s + d.imp, 0),
        exempt: raw.exemptIndex,
      };
    });
    console.log(
      'writes',
      JSON.stringify({
        init: init.length,
        sets: calls.filter((c) => c.op === 'set').length,
        removes: calls.filter((c) => c.op === 'remove').length,
        ...data,
        phases: calls.map((c) => ({
          at: Math.round(c.at),
          keys: c.keys.filter((k) => !k.startsWith('v:')),
          videos: c.keys.filter((k) => k.startsWith('v:')).length,
        })),
      }),
    );
    expect(calls).toHaveLength(9);
    expect(calls.every((c) => c.op === 'set' && !c.error)).toBe(true);
    expect(data.exempt).toEqual({ [cardId(1)]: 'c', [cardId(2)]: 'w' });
    expect(data.hides).toBe(20);
    expect(data.impressions).toBeGreaterThan(2);
    expect(batches).toHaveLength(5);
    const suppressed = calls.filter((c) =>
      c.keys.some((key) => hides.some((id) => key === 'v:' + cardId(id))),
    );
    expect(suppressed.map((c) => c.keys.filter((key) => key.startsWith('v:')).length)).toEqual([
      10, 5, 5,
    ]);
    expect(calls.filter((c) => c.keys.includes('exemptIndex'))).toHaveLength(2);
    expect(calls[0]?.keys).toEqual(['receipts']);
    expect(calls[1]?.keys).toContain('stats:lastLoad');
    for (const index of [5, 8])
      expect(calls[index]!.keys.some((k) => k.startsWith('v:'))).toBe(true);
    // Lifecycle flush bypasses the periodic cadence, but repeated exits cannot duplicate it.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
    await page.waitForTimeout(2300);
    await page.evaluate(() => {
      for (let n = 0; n < 2; n++) window.dispatchEvent(new Event('pagehide'));
    });
    await phase(10);
    const final = await audit();
    expect(final[9]?.keys).toContain('receipts');
    expect(final[9]?.op).toBe('set');
    console.log('lifecycle additional sets', final.length - calls.length);
  } finally {
    await app.close();
  }
});

test('own class writes stay quiet and many mutation deliveries produce one scan per frame', async () => {
  const app = await session(chromium);
  try {
    await app.seed([1, 2]);
    const page = await app.context.newPage();
    await page.goto(home);
    await expect(page.locator('.newhome-hidden')).toHaveCount(2);
    const counts = await page.evaluate(async () => {
      const scans = () => Number(document.documentElement.dataset.newhomeScans);
      const frame = () => new Promise(requestAnimationFrame);
      await frame();
      await frame();
      const before = scans();
      const target = document.querySelector('h3 a')!;
      for (let n = 0; n < 30; n++) {
        target.append(' ');
        await Promise.resolve();
      }
      const during = scans();
      await frame();
      await frame();
      return [before, during, scans()];
    });
    expect(counts).toEqual([2, 2, 3]);
  } finally {
    await app.close();
  }
});
