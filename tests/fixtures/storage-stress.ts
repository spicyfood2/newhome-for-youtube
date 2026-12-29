import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { BrowserType, Worker } from '@playwright/test';
import { toLocalDateKey } from '../../src/core/clock';
import {
  STORAGE_KEYS,
  createDefaultMeta,
  createDefaultLastLoad,
  videoStorageKey,
  type DayStats,
  type ExemptIndex,
  type HiddenIndex,
  type StatsDays,
  type VideoRecord,
  type ReceiptsMap,
} from '../../src/core/model';
import {
  DEFAULT_SETTINGS,
  MAX_EXEMPT_IDS,
  MAX_HIDDEN_IDS,
  MAX_TRACKED_VIDEOS,
  MAX_STATS_DAYS,
  MAX_CHANNELS_PER_DAY,
  MAX_RECEIPTS,
  MAX_RECEIPT_IDS,
} from '../../src/core/settings';
function makeVideoId(index: number) {
  return 'v' + String(index).padStart(10, '0');
}
export function stressSeed(now: number) {
  const store: Record<string, unknown> = {
    [STORAGE_KEYS.meta]: createDefaultMeta(now),
    [STORAGE_KEYS.settings]: DEFAULT_SETTINGS,
    [STORAGE_KEYS.statsLastLoad]: createDefaultLastLoad(),
  };

  const exemptIndex: ExemptIndex = {};
  for (let i = 0; i < MAX_EXEMPT_IDS; i++) {
    exemptIndex[makeVideoId(i)] = 'c';
  }
  store[STORAGE_KEYS.exemptIndex] = exemptIndex;

  const hiddenIndex: HiddenIndex = {};
  for (let i = 0; i < MAX_HIDDEN_IDS; i++) {
    hiddenIndex[makeVideoId(100_000 + i)] = now;
  }
  store[STORAGE_KEYS.hiddenIndex] = hiddenIndex;

  // Worst-case 64-byte multibyte ch/chn strings and 120 serialized bytes per active title
  const maxCh = '@' + '界'.repeat(21);
  const maxChn = '日本語🚀'.repeat(4) + '界'.repeat(4);
  for (let i = 0; i < MAX_TRACKED_VIDEOS; i++) {
    const rec: VideoRecord = {
      c: i < MAX_HIDDEN_IDS ? 3 : 2,
      n: 12,
      f: now - 10_000,
      l: now,
      ch: maxCh,
      chn: maxChn,
      ...(i < MAX_HIDDEN_IDS ? { title: '界'.repeat(38) + '🚀' } : {}),
      hc: i < MAX_HIDDEN_IDS ? now : null,
    };
    store[videoStorageKey(makeVideoId(100_000 + i))] = rec;
  }

  // Representative maximum-length 64B channel keys & 64B multibyte names in stats:days
  const chKeyBase = '@' + '界'.repeat(19) + 'a';
  const statsDays: StatsDays = {};
  for (let d = 0; d < MAX_STATS_DAYS; d++) {
    const day: DayStats = { imp: 5000, hides: 100, clicks: 40, served: 400, fresh: 250, ch: {} };
    for (let c = 0; c < MAX_CHANNELS_PER_DAY; c++) {
      const key = `${chKeyBase}${String(c).padStart(5, '0')}`;
      day.ch[key] = { n: maxChn, imp: 999, clk: 99, lastImp: now };
    }
    const date = new Date(now);
    date.setDate(date.getDate() - d);
    statsDays[toLocalDateKey(date.getTime())] = day;
  }
  store[STORAGE_KEYS.statsDays] = statsDays;

  // Representative maximum-length UUID loadIds with 200 seen AND 200 clicked IDs
  const receipts: ReceiptsMap = {};
  for (let r = 0; r < MAX_RECEIPTS; r++) {
    const uuidLoadId = `load-00000000-0000-4000-8000-${String(r).padStart(12, '0')}`;
    receipts[uuidLoadId] = {
      epoch: 1,
      lastSeq: 5,
      servedDone: true,
      seen: Array.from({ length: MAX_RECEIPT_IDS }, (_, k) => makeVideoId(200_000 + k)),
      clicked: Array.from({ length: MAX_RECEIPT_IDS }, (_, k) => makeVideoId(r * 200 + k)),
      at: now,
      ord: r + 1,
    };
  }
  store[STORAGE_KEYS.receipts] = receipts;

  return store;
}

export const home = 'https://www.youtube.com/';
export const cardId = (n: number) => 'vid' + String(n).padStart(8, '0');
export type Probe = typeof globalThis & {
  chrome: typeof browser;
  newhomeWrites: { op: string; at: number; keys: string[]; error?: string }[];
};
export const writes = (worker: Worker) => worker.evaluate(() => (globalThis as Probe).newhomeWrites);
export function cards(first: number, count: number) {
  const source = fs.readFileSync('tests/fixtures/youtube/2026-12-27-home.html', 'utf8');
  const entry = source.match(/<ytd-rich-item-renderer[\s\S]*?<\/ytd-rich-item-renderer>/)![0];
  return Array.from({ length: count }, (_, i) =>
    entry
      .replaceAll(cardId(1), cardId(first + i))
      .replaceAll('Sample Engineering Deep Dive', 'Engineering deep dive ' + (first + i))
      .replaceAll('samplehandle', 'channel' + ((first + i) % 12))
      .replaceAll('Sample Handle Channel', 'Channel ' + ((first + i) % 12)),
  ).join('');
}

export function buildStressExtension() {
  execFileSync(process.execPath, ['node_modules/wxt/bin/wxt.mjs', 'build'], {
    env: { ...process.env, NEWHOME_TEST_HOOK: '1', NEWHOME_OUT_DIR: '.output-e2e' },
  });
}

export function cleanStressExtension() {
  fs.rmSync(path.resolve('.output-e2e'), { recursive: true, force: true, maxRetries: 5 });
}

export async function session(chromium: BrowserType) {
  const ext = path.resolve('.output-e2e/chrome-mv3');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-stress-'));
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    viewport: { width: 1280, height: 800 },
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--no-first-run'],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const extension = 'chrome-extension://' + new URL(worker.url()).host;
  const unexpected: string[] = [];
  const body = fs
    .readFileSync('tests/fixtures/youtube/2026-12-27-home.html', 'utf8')
    .replace(
      /(<div id="contents">)[\s\S]*?(<\/div>\s*<\/ytd-rich-grid-renderer>)/,
      '$1' + cards(1, 50) + '<ytd-continuation-item-renderer></ytd-continuation-item-renderer>$2',
    )
    .replace(
      '</head>',
      '<style>#contents{display:grid;grid-template-columns:repeat(4,1fr)}ytd-rich-item-renderer{display:block;height:180px}</style></head>',
    );
  await context.route('**/*', (route) => {
    const req = route.request();
    if (req.url() === home && req.isNavigationRequest())
      return route.fulfill({ body, contentType: 'text/html; charset=utf-8' });
    if (req.url().startsWith('chrome-extension:')) return route.continue();
    unexpected.push(req.url());
    return route.abort();
  });
  const options = await context.newPage();
  await options.goto(extension + '/options.html');
  await options.locator('#controls:enabled').waitFor();
  const seed = async (ids: number[]) =>
    worker.evaluate(async (keys) => {
      const local = (globalThis as Probe).chrome.storage.local;
      const now = Date.now();
      await local.set({
        hiddenIndex: Object.fromEntries(keys.map((id) => [id, now])),
        exemptIndex: {},
        receipts: {},
        'stats:days': {},
        ...Object.fromEntries(
          keys.map((id) => [
            'v:' + id,
            { n: 3, c: 3, l: now, f: now, hc: null, ch: null, chn: null },
          ]),
        ),
      });
    }, ids.map(cardId));
  return {
    context,
    worker,
    options,
    extension,
    seed,
    async close() {
      await context.close();
      fs.rmSync(profile, { recursive: true, force: true });
      if (unexpected.length) throw new Error('Unexpected network requests: ' + unexpected.length);
    },
  };
}
