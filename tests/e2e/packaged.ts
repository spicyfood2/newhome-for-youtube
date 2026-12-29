import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  expect,
  test as base,
  type BrowserContext,
  type CDPSession,
  type Request,
  type Page,
  type Worker,
} from '@playwright/test';
import { readZipEntries, scanZipEntries } from '../../scripts/check-privacy.mjs';
import { shell } from '../fixtures/hydration';
import { cards, cardId, home } from '../fixtures/storage-stress';

export const watch = home + 'watch?v=' + cardId(1);
export const delayed = home + '?hydrate';
export const french = home + '?hl=fr';
// Two complete cards in the viewport and eight spares to keep the feed guard satisfied.
const body = fs
  .readFileSync('tests/fixtures/youtube/2026-12-27-home.html', 'utf8')
  .replace(
    /(<div id="contents">)[\s\S]*?(<\/div>\s*<\/ytd-rich-grid-renderer>)/,
    '$1' + cards(1, 10) + '$2',
  )
  .replace(
    '</head>',
    '<link rel="icon" href="data:,"><style>body{margin:0}ytd-rich-item-renderer{display:block;height:360px}</style></head>',
  );

function extractProduction(directory: string) {
  const zip = '.output/newhome-1.0.0-chrome.zip';
  // On a clean checkout build once. Never overwrite a supplied release candidate.
  if (!fs.existsSync(zip)) {
    execFileSync(process.execPath, ['node_modules/wxt/bin/wxt.mjs', 'zip'], {
      env: { ...process.env, NEWHOME_TEST_HOOK: '0', NEWHOME_OUT_DIR: '.output' },
    });
  }
  const entries = readZipEntries(zip);
  const audit = scanZipEntries(entries, zip);
  expect(audit.violations).toEqual([]);
  expect(audit.contentBundleBytes).toBeGreaterThan(0);
  for (const { name, data } of entries) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { flag: 'wx' });
  }
}

interface Images {
  popup?: Page;
  url?: string;
  jpeg?: Buffer;
  allowed: Map<string, 'ok' | 'deny' | 'offline'>;
  seen: string[];
}

// Context routing turns off Chromium's HTTP cache for pages and service workers.
// Install it before extension startup. The fixture has no remote assets, so even
// requests from the content script's isolated world need no initiator heuristics.
async function monitor(context: BrowserContext, expected: string[], images: Images) {
  expect(process.env.PLAYWRIGHT_DISABLE_SERVICE_WORKER_NETWORK).toBeFalsy();
  const unexpected: string[] = [];
  const requests: string[] = [];
  const responses: string[] = [];
  const local = (req: Request) => req.url().startsWith('chrome-extension://');
  const fixtureDocument = (req: Request) =>
    !req.serviceWorker() &&
    req.isNavigationRequest() &&
    req.resourceType() === 'document' &&
    req.method() === 'GET' &&
    !req.frame().parentFrame() &&
    [home, french, watch, delayed].includes(req.url());

  const approved = new Set<Request>();
  function imageId(req: Request) {
    if (
      req.serviceWorker() ||
      req.method() !== 'GET' ||
      req.resourceType() !== 'image' ||
      req.redirectedFrom() ||
      req.frame() !== images.popup?.mainFrame() ||
      req.frame().url() !== images.url
    )
      return;
    const id = /^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\/mqdefault\.jpg$/.exec(req.url())?.[1];
    return id && images.allowed.has(id) ? id : undefined;
  }
  context.on('request', (req) => {
    if (local(req)) return;
    if (imageId(req)) return;
    if (fixtureDocument(req)) requests.push(req.url());
    else unexpected.push((req.serviceWorker() ? 'worker' : req.resourceType()) + ' ' + req.url());
  });
  context.on('response', (res) => {
    if (local(res.request())) return;
    if (approved.has(res.request()) && res.status() === 200) return;
    if (fixtureDocument(res.request()) && res.status() === 200) responses.push(res.url());
    else unexpected.push('response ' + res.url());
  });
  context.on('weberror', (error) => unexpected.push(String(error.error())));
  await context.routeWebSocket('**/*', async (socket) => {
    unexpected.push('websocket ' + socket.url());
    await socket.close();
  });
  await context.route('**/*', async (route) => {
    const req = route.request();
    if (local(req)) return route.continue();
    const id = imageId(req);
    if (id) {
      const headers = await req.allHeaders();
      const active = await req
        .frame()
        .evaluate(
          (url) =>
            document.querySelector('#removed')?.getAttribute('aria-pressed') === 'true' &&
            !!document.querySelector(
              '#recovery:not([hidden]) #videos img[crossorigin=anonymous][referrerpolicy=no-referrer][src="' +
                url +
                '"]',
            ),
          req.url(),
        );
      if (
        !active ||
        'cookie' in headers ||
        'authorization' in headers ||
        'referer' in headers ||
        headers.origin !== req.frame().url().split('/popup.html')[0]
      ) {
        unexpected.push('unsafe thumbnail ' + id + ' ' + Object.keys(headers).join(','));
        return route.abort();
      }
      approved.add(req);
      images.seen.push(id);
      const mode = images.allowed.get(id);
      if (mode === 'offline') return route.abort('internetdisconnected');
      return route.fulfill({
        contentType: 'image/jpeg',
        body: images.jpeg,
        headers: { 'access-control-allow-origin': mode === 'ok' ? '*' : 'https://denied.invalid' },
      });
    }
    if (!fixtureDocument(req) || req.url() !== expected[requests.length - 1]) {
      unexpected.push('blocked ' + req.url());
      return route.abort();
    }
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body:
        req.url() === delayed
          ? shell
          : req.url() === french
            ? body.replace('lang="en"', 'lang="fr"')
            : body,
    });
  });
  return () => {
    expect(unexpected).toEqual([]);
    expect(requests).toEqual(expected);
    expect(responses).toEqual(expected);
  };
}

type App = {
  context: BrowserContext;
  worker: Worker;
  cdp: CDPSession;
  extension: string;
  expected: string[];
  images: Images;
};

export const test = base.extend<{ app: App }>({
  app: async ({ playwright }, use) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-packaged-'));
    try {
      extractProduction(directory);
      // An empty profile path gives Playwright ownership of a fresh temporary profile.
      const context = await playwright.chromium.launchPersistentContext('', {
        headless: false,
        viewport: { width: 1280, height: 720 },
        ignoreDefaultArgs: ['--disable-extensions'],
        args: ['--enable-unsafe-extension-debugging', '--host-resolver-rules=MAP * ~NOTFOUND'],
      });
      let verify: () => void;
      try {
        const expected: string[] = [];
        const images: Images = { allowed: new Map(), seen: [] };
        verify = await monitor(context, expected, images);
        const cdp = await context.browser()!.newBrowserCDPSession();
        const { id } = await cdp.send('Extensions.loadUnpacked', { path: directory });
        const extension = 'chrome-extension://' + id;
        const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
        expect(worker.url()).toBe(extension + '/background.js');
        images.url = extension + '/popup.html';
        await use({ context, worker, cdp, extension, expected, images });
      } finally {
        await context.close();
      }
      verify();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  },
});
