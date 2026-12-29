import { estimateStorageBytes } from '../../src/core/prune';
import { boundedLog, LOG_KEY } from '../../src/core/diagnostics';
import { test, expect, chromium, type Worker } from '@playwright/test';
import {
  buildStressExtension,
  cleanStressExtension,
  session,
  stressSeed,
  home,
  cardId,
  writes,
  type Probe,
} from '../fixtures/storage-stress';
import { STORAGE_SOFT_CAP_BYTES, STORAGE_BUDGET_BYTES } from '../../src/core/settings';
import type { StatsDays, ReceiptsMap } from '../../src/core/model';

test.beforeAll(buildStressExtension);
test.afterAll(cleanStressExtension);
test('native Chrome byte budget with full UTF-8 records and indexes', async () => {
  const app = await session(chromium);
  try {
    // Use the previous second with nonzero low digits for full-width native timestamps.
    const fixture = stressSeed((Math.floor(Date.now() / 1000) - 1) * 1000 + 123);
    fixture[LOG_KEY] = boundedLog(
      crypto.randomUUID(),
      Array.from({ length: 500 }, () => ({
        timestamp: new Date().toISOString(),
        source: 'content',
        level: 'info',
        event: 'adapter.parse',
        details: { id: crypto.randomUUID(), matched: 10000, ignored: 10000, unknown: 10000 },
      })),
    );
    const result = await app.worker.evaluate(async (seed) => {
      const local = (globalThis as Probe).chrome.storage.local;
      await local.set(seed);
      const raw = await local.get(null);
      const bytes = await local.getBytesInUse(null);
      const quota = local.QUOTA_BYTES;
      const count = (v: unknown) => Object.keys(v as object).length;
      return {
        bytes,
        quota,
        headroom: quota - bytes,
        videos: Object.keys(raw).filter((k) => k.startsWith('v:')).length,
        titles: Object.values(raw).filter(
          (v) => v && typeof v === 'object' && 'title' in v && v.title === '界'.repeat(38) + '🚀',
        ).length,
        hidden: count(raw.hiddenIndex),
        exempt: count(raw.exemptIndex),
        days: Object.values(raw['stats:days'] as StatsDays).filter((d) => count(d.ch) === 500)
          .length,
        receipts: Object.values(raw.receipts as ReceiptsMap).filter(
          (r) => r.clicked.length === 200 && r.seen.length === 200,
        ).length,
      };
    }, fixture);
    console.log('native bytes', JSON.stringify(result));
    expect(result).toMatchObject({
      videos: 10000,
      titles: 5000,
      hidden: 5000,
      exempt: 20000,
      days: 8,
      receipts: 32,
    });
    expect(result.bytes).toBe(estimateStorageBytes(fixture));
    expect(result.headroom).toBeGreaterThanOrEqual(5_927_554);
    expect(result.bytes).toBeLessThan(
      Math.min(STORAGE_SOFT_CAP_BYTES, STORAGE_BUDGET_BYTES, result.quota),
    );
  } finally {
    await app.close();
  }
});

async function fill(worker: Worker) {
  return worker.evaluate(async () => {
    const p = globalThis as Probe;
    const local = p.chrome.storage.local;
    const spare = local.QUOTA_BYTES - (await local.getBytesInUse(null));
    await local.set({ filler: 'x'.repeat(spare - 'filler'.length - 2) });
    p.newhomeWrites.length = 0;
    return local.QUOTA_BYTES - (await local.getBytesInUse(null));
  });
}

test('at zero headroom diagnostics are reclaimed before a feature record or storageFull', async () => {
  const app = await session(chromium);
  const { worker, options } = app;
  try {
    await options.locator('#logging').press('Space');
    await expect(options.locator('#log-status')).toContainText('Logging on');
    await worker.evaluate(async () =>
      (globalThis as Probe).chrome.storage.local.set({
        'v:aaaaaaaaaaa': { c: 1, n: 1, l: 1, f: 1, hc: null, ch: null, chn: null },
      }),
    );
    expect(await fill(worker)).toBe(0);
    await options.getByLabel('30 days', { exact: true }).check();
    await expect(options.locator('#status')).toHaveText('Settings saved');
    const calls = await writes(worker);
    expect(calls.map((c) => c.op)).toEqual(['set', 'remove', 'set']);
    expect(calls[0]?.error).toMatch(/quota/i);
    expect(calls[1]?.keys).toEqual([LOG_KEY]);
    expect(
      await worker.evaluate(async () =>
        (globalThis as Probe).chrome.storage.local.get(['v:aaaaaaaaaaa', 'meta']),
      ),
    ).toMatchObject({
      meta: { storageFull: false },
      'v:aaaaaaaaaaa': { c: 1 },
    });
  } finally {
    await app.close();
  }
});

test('real quota rejection evicts one disposable key and retries once', async () => {
  const app = await session(chromium);
  const { worker, options } = app;
  try {
    await app.seed([1]);
    await worker.evaluate(async () => {
      const p = globalThis as Probe;
      await p.chrome.storage.local.set({
        'v:aaaaaaaaaaa': { c: 1, n: 1, l: 1, f: 1, hc: null, ch: null, chn: null },
      });
    });
    expect(await fill(worker)).toBe(0);
    await options.getByLabel('30 days', { exact: true }).check();
    await expect(options.locator('#status')).toHaveText('Settings saved');
    const calls = await writes(worker);
    console.log('emergency', JSON.stringify(calls));
    expect(calls.map((c) => c.op)).toEqual(['set', 'remove', 'set']);
    expect(calls[0]?.error).toMatch(/quota/i);
    expect(calls[1]?.keys).toEqual(['v:aaaaaaaaaaa']);
    await expect(options.locator('#full')).toBeHidden();
    const result = await worker.evaluate(async () =>
      (globalThis as Probe).chrome.storage.local.get([
        'hiddenIndex',
        'v:vid00000001',
        'v:aaaaaaaaaaa',
        'settings',
        'meta',
      ]),
    );
    expect(result).toMatchObject({
      settings: { hideDurationMs: 2592000000 },
      meta: { storageFull: false },
      'v:vid00000001': { c: 3 },
      hiddenIndex: { vid00000001: expect.any(Number) },
    });
    expect(result).not.toHaveProperty('v:aaaaaaaaaaa');
  } finally {
    await app.close();
  }
});

test('exhaustion stops both tabs and new loads, keyboard recovery preserves protections', async () => {
  const app = await session(chromium);
  const { worker, context, options } = app;
  try {
    await app.seed([1, 2]);
    await worker.evaluate(() =>
      (globalThis as Probe).chrome.storage.local.set({ exemptIndex: { aaaaaaaaaaa: 'u' } }),
    );
    const pages = [];
    for (let n = 0; n < 2; n++) {
      const page = await context.newPage();
      await page.goto(home);
      await expect(page.locator('.newhome-hidden')).toHaveCount(2);
      await expect(page.locator('[data-newhome-ui=shield]')).toHaveCount(48);
      await expect(page.locator('[data-newhome-ui=recovery]')).toHaveCount(1);
      pages.push(page);
    }
    await expect.poll(async () => (await writes(worker)).length).toBe(7);
    // Both labels are repairable now. Model a store that has already
    // reclaimed all optional titles so the emergency retry must fail.
    const labels = await worker.evaluate(
      async (keys) => {
        const local = (globalThis as Probe).chrome.storage.local;
        const records = await local.get(keys);
        const titles = keys.map((key) => {
          const record = records[key] as { title?: string };
          const title = record.title;
          delete record.title;
          return title;
        });
        await local.set(records);
        return titles;
      },
      [1, 2].map((n) => 'v:' + cardId(n)),
    );
    expect(labels).toEqual(['Engineering deep dive 1', 'Engineering deep dive 2']);
    expect(await fill(worker)).toBe(0);
    await pages[1]!
      .locator('ytd-rich-item-renderer')
      .nth(2)
      .evaluate((node) =>
        node
          .querySelector('a')!
          .append(document.createElement('yt-thumbnail-overlay-progress-bar-view-model')),
      );
    const visible = '.newhome-hidden,[data-newhome-ui]';
    for (const page of pages) await expect(page.locator(visible)).toHaveCount(0);
    const calls = await writes(worker);
    console.log('exhausted', JSON.stringify(calls));
    expect(calls.filter((c) => c.error)).toHaveLength(2);
    expect(calls.map((c) => c.op)).toEqual(['set', 'set', 'set']);
    const state = () =>
      worker.evaluate(() =>
        (globalThis as Probe).chrome.storage.local.get(['meta', 'hiddenIndex', 'exemptIndex']),
      );
    expect(await state()).toMatchObject({
      meta: { storageFull: true },
      hiddenIndex: { [cardId(1)]: expect.any(Number) },
    });
    expect((await state()).exemptIndex).toEqual({ aaaaaaaaaaa: 'u' });
    const popup = await context.newPage();
    await popup.goto(app.extension + '/popup.html');
    await expect(popup.locator('#full')).toContainText('Reset hidden');
    await expect(popup.locator('#recover')).toBeVisible();
    await options.bringToFront();
    await options.reload();
    await expect(options.locator('#full')).toBeVisible();
    const confirm = async (id: string) => {
      await options.locator('#' + id).press('Enter');
      await expect(options.locator('#cancel')).toBeFocused();
      await options.keyboard.press('Tab');
      await options.keyboard.press('Enter');
      await expect(options.locator('#controls')).toBeEnabled();
    };
    await confirm('resetHidden');
    await expect(options.locator('#status')).toContainText('Hidden videos reset');
    await expect(options.locator('#full')).toBeVisible();
    expect(await state()).toMatchObject({
      hiddenIndex: {},
      meta: { storageFull: true },
      exemptIndex: { aaaaaaaaaaa: 'u' },
    });
    await worker.evaluate(() => (globalThis as Probe).chrome.storage.local.remove('filler'));
    await worker.evaluate(() =>
      (globalThis as Probe).chrome.storage.local.set({ hiddenIndex: { vid00000001: Date.now() } }),
    );
    const before = (await writes(worker)).length;
    const fresh = await context.newPage();
    await fresh.goto(home);
    await expect(fresh.locator('html')).toHaveAttribute('data-newhome-route-state', /active/);
    // Allow pending snapshot delivery and subsequent observer callbacks.
    await fresh.waitForTimeout(500);
    expect(await writes(worker)).toHaveLength(before);
    await expect(fresh.locator(visible)).toHaveCount(0);
    await options.bringToFront();
    await confirm('resetHidden');
    await expect(options.locator('#full')).toBeHidden();
    expect(await state()).toMatchObject({
      meta: { storageFull: false },
      exemptIndex: { aaaaaaaaaaa: 'u' },
    });
    await worker.evaluate(() =>
      (globalThis as Probe).chrome.storage.local.set({ hiddenIndex: { vid00000001: Date.now() } }),
    );
    await fresh.bringToFront();
    await fresh.reload();
    await expect(fresh.locator('.newhome-hidden')).toHaveCount(1);
    await options.bringToFront();
    await confirm('deleteAll');
    await expect(options.locator('#status')).toContainText('All history deleted');
    expect(await state()).toMatchObject({
      meta: { storageFull: false, epoch: 2 },
      hiddenIndex: {},
      exemptIndex: {},
    });
  } finally {
    await app.close();
  }
});
