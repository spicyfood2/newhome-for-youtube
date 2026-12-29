import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium, expect, test, type BrowserContext, type CDPSession } from '@playwright/test';

const ROOT = path.resolve(import.meta.dirname, '../..');
const E2E_OUT_DIR = path.join(ROOT, '.output-e2e');
const EXT_PATH = path.join(E2E_OUT_DIR, 'chrome-mv3');

interface RouteState {
  active: boolean;
  loadId: string | null;
  enterCount: number;
  exitCount: number;
  firedCallbacks: number;
  cancelledCallbacks: number;
}

const FAKE_YT_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>YouTube Fixture</title></head>
  <body>
    <main id="app">Fixture</main>
    <script>
      window.__ytNavigate = function(url) {
        history.pushState({}, '', url);
        window.dispatchEvent(new Event('yt-navigate-finish'));
      };
    </script>
  </body>
</html>`;

const ALLOWED_FIXTURE_DOC_URLS = new Set([
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://www.youtube.com/',
]);

async function attachExtensionWorkerNetworkMonitor(
  context: BrowserContext,
  workerRequests: string[],
): Promise<CDPSession | null> {
  let sw = context.serviceWorkers()[0];
  if (!sw) {
    sw = await context.waitForEvent('serviceworker', { timeout: 10_000 });
  }
  const swUrl = sw.url();
  const browser = context.browser();
  if (!browser) return null;

  const browserCdp = await browser.newBrowserCDPSession();
  const { targetInfos } = await browserCdp.send('Target.getTargets');
  const swTarget = targetInfos.find((t) => t.type === 'service_worker' && t.url === swUrl);
  if (!swTarget) {
    await browserCdp.detach();
    return null;
  }

  const { sessionId } = await browserCdp.send('Target.attachToTarget', {
    targetId: swTarget.targetId,
    flatten: false,
  });

  browserCdp.on('Target.receivedMessageFromTarget', (evt) => {
    if (evt.sessionId !== sessionId) return;
    try {
      const payload = JSON.parse(evt.message) as {
        method?: string;
        params?: { request?: { url?: string } };
      };
      if (payload.method === 'Network.requestWillBeSent') {
        const reqUrl = payload.params?.request?.url ?? '';
        if (reqUrl && !reqUrl.startsWith('chrome-extension://')) {
          workerRequests.push(reqUrl);
        }
      }
    } catch {
      // Ignore non-JSON CDP protocol messages.
    }
  });

  await browserCdp.send('Target.sendMessageToTarget', {
    sessionId,
    message: JSON.stringify({ id: 1, method: 'Network.enable' }),
  });

  return browserCdp;
}

test.describe('SPA route guard & zero-network smoke', () => {
  let userDataDir: string;
  let context: BrowserContext;
  let browserCdp: CDPSession | null = null;
  const unexpectedRequests: string[] = [];
  const workerRequests: string[] = [];

  test.beforeAll(async () => {
    // Build the hook-enabled bundle into an isolated directory (.output-e2e)
    // so the production bundle in .output/chrome-mv3 is never overwritten.
    const wxtBin = path.join(ROOT, 'node_modules', 'wxt', 'bin', 'wxt.mjs');
    execFileSync(process.execPath, [wxtBin, 'build'], {
      cwd: ROOT,
      stdio: 'pipe',
      env: {
        ...process.env,
        NEWHOME_TEST_HOOK: '1',
        NEWHOME_OUT_DIR: '.output-e2e',
      },
    });

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-e2e-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        `--disable-extensions-except=${EXT_PATH}`,
        `--load-extension=${EXT_PATH}`,
        '--no-first-run',
      ],
    });

    // Context-wide cold-cache network monitor:
    // ONLY allow explicit main-frame document navigations to expected fixture URLs.
    // Any subrequest (even same-origin https://www.youtube.com/* fetch/img/xhr) is flagged & aborted.
    await context.route('**/*', async (route) => {
      const req = route.request();
      const url = req.url();
      if (
        req.isNavigationRequest() &&
        req.resourceType() === 'document' &&
        req.frame().parentFrame() === null &&
        ALLOWED_FIXTURE_DOC_URLS.has(url)
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: FAKE_YT_HTML,
        });
        return;
      }

      if (!url.startsWith('chrome-extension://')) {
        unexpectedRequests.push(`${req.resourceType()}:${url}`);
      }
      await route.abort();
    });

    browserCdp = await attachExtensionWorkerNetworkMonitor(context, workerRequests);
  });

  test.afterAll(async () => {
    try {
      await browserCdp?.detach().catch(() => {});
      await context?.close().catch(() => {});
    } finally {
      if (userDataDir) {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      }
      fs.rmSync(E2E_OUT_DIR, { recursive: true, force: true });
    }
  });

  test('verifies direct /, direct /watch, /watch -> / -> /watch -> back, query change, duplicate event, cancelled callback, and zero extension network requests', async () => {
    unexpectedRequests.length = 0;
    workerRequests.length = 0;

    const page = await context.newPage();

    const readState = async (): Promise<RouteState | null> => {
      const raw = await page.evaluate(() => document.documentElement.dataset.newhomeRouteState);
      return raw ? (JSON.parse(raw) as RouteState) : null;
    };

    // 1. Direct /watch -> zero activation & zero DOM changes
    await page.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForTimeout(200);
    expect(await readState()).toBeNull();

    // 2. SPA navigate /watch -> /
    await page.evaluate(() => {
      (window as unknown as { __ytNavigate: (u: string) => void }).__ytNavigate('/');
    });
    await expect.poll(async () => (await readState())?.active).toBe(true);
    const s1 = await readState();
    expect(s1?.enterCount).toBe(1);
    const loadId1 = s1?.loadId;
    expect(loadId1).toBeTruthy();

    // 3. Duplicate yt-navigate-finish on same '/' keeps single loadId
    await page.evaluate(() => {
      window.dispatchEvent(new Event('yt-navigate-finish'));
    });
    await page.waitForTimeout(50);
    const sDup = await readState();
    expect(sDup?.loadId).toBe(loadId1);
    expect(sDup?.enterCount).toBe(1);

    // 4. Leave '/' immediately before delayed callback (120ms) fires -> cancelled!
    await page.evaluate(() => {
      (window as unknown as { __ytNavigate: (u: string) => void }).__ytNavigate(
        '/watch?v=abc12345678',
      );
    });
    await page.waitForTimeout(200);
    const sExit = await readState();
    expect(sExit?.active).toBe(false);
    expect(sExit?.exitCount).toBe(1);
    expect(sExit?.cancelledCallbacks).toBe(1);
    expect(sExit?.firedCallbacks).toBe(0);

    // 5. Browser back (/watch -> /) via popstate
    await page.goBack();
    await expect.poll(async () => (await readState())?.active).toBe(true);
    const sBack = await readState();
    expect(sBack?.enterCount).toBe(2);
    expect(sBack?.loadId).not.toBe(loadId1);

    // 6. Query change '/?bp=1' starts new loadId
    const loadIdBack = sBack?.loadId;
    await page.evaluate(() => {
      (window as unknown as { __ytNavigate: (u: string) => void }).__ytNavigate('/?bp=1');
    });
    await expect.poll(async () => (await readState())?.enterCount).toBe(3);
    const sQuery = await readState();
    expect(sQuery?.loadId).not.toBe(loadIdBack);

    // 7. Direct '/' load
    await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded' });
    await expect.poll(async () => (await readState())?.active).toBe(true);
    const sDirect = await readState();
    expect(sDirect?.enterCount).toBe(1);

    await page.evaluate(() => {
      for (const name of ['yt-navigate-start', 'yt-navigate-finish', 'yt-navigate-finish'])
        window.dispatchEvent(new Event(name));
    });
    const refreshed = await readState();
    expect(refreshed?.loadId).not.toBe(sDirect?.loadId);
    expect(refreshed).toMatchObject({ enterCount: 2, exitCount: 1, active: true });

    // 8. Cold-cache network monitor: zero unexpected page or extension worker network requests
    expect(unexpectedRequests).toEqual([]);
    expect(workerRequests).toEqual([]);

    await page.close();
  });

  test('negative control: monitor catches an unexpected same-origin YouTube subrequest', async () => {
    unexpectedRequests.length = 0;

    const page = await context.newPage();
    await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded' });

    const failed = await page.evaluate(async () => {
      try {
        await window.fetch('https://www.youtube.com/api/unexpected-ping');
        return false;
      } catch {
        return true;
      }
    });

    expect(failed).toBe(true);
    expect(unexpectedRequests).toContain('fetch:https://www.youtube.com/api/unexpected-ping');

    await page.close();
  });
});
