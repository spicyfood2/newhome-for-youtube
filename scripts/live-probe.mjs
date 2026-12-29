import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { build } from 'vite';

const world = 'NEWHOME_LIVE_PROBE';
const origin = 'https://www.youtube.com';
const interactive = process.argv.includes('--interactive');

async function install(page) {
  const output = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: { entry: 'scripts/live-probe-page.ts', formats: ['iife'], name: world },
    },
  });
  const { code } = (Array.isArray(output) ? output[0] : output).output[0];
  const session = await page.context().newCDPSession(page);
  let contextId;
  session.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.name === world && context.auxData.frameId === frame) contextId = context.id;
  });
  await session.send('Page.enable');
  const { frameTree } = await session.send('Page.getFrameTree');
  const frame = frameTree.frame.id;
  await session.send('Runtime.enable');
  await session.send('Page.addScriptToEvaluateOnNewDocument', { source: code, worldName: world });
  return async () => {
    if (new URL(page.url()).origin !== origin) return null;
    if (!contextId) throw Error('missing isolated world');
    const { result } = await session.send('Runtime.evaluate', {
      contextId,
      expression: world + '()',
      returnByValue: true,
    });
    if (!result.value) throw Error('missing sample');
    return result.value;
  };
}

async function run(context) {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent('serviceworker', { timeout: 10000 }));
  const popup = await context.newPage();
  await popup.goto(new URL('/popup.html', worker.url()).href);
  const page = await context.newPage();
  const inspect = await install(page);
  const loads = new Map();
  async function check(step, previous) {
    await page.bringToFront();
    const deadline = Date.now() + 22000;
    let report, health;
    do {
      await delay(300);
      report = await inspect();
      if (!report?.home) break;
      health = await popup.evaluate(async () => {
        const { tabHealth } = await globalThis.chrome.runtime.sendMessage({
          v: 1,
          type: 'getStats',
        });
        return tabHealth;
      });
      if (
        health?.status === 'degraded' ||
        health?.status === 'paused' ||
        (health?.status === 'ok' &&
          report.grid &&
          (report.nudge || report.shields || report.hidden))
      )
        break;
    } while (Date.now() < deadline);
    if (!report?.home) {
      console.log(step, 'unobserved: Home unavailable, check consent or network');
      process.exitCode = 2;
      return;
    }
    const key = health?.loadId;
    if (key && !loads.has(key)) loads.set(key, loads.size + 1);
    const load = loads.get(key);
    const failed =
      health?.status !== 'ok' ||
      !report.grid ||
      load === previous ||
      (report.cards > 0 && !report.shields && !report.hidden) ||
      (report.preview && !report.shieldHit);
    const verdict = failed ? 'fail' : report.cards || report.nudge ? 'pass' : 'unobserved';
    const reasons = [
      'missing-grid',
      'zero-valid-parses',
      'unsupported-locale',
      'adapter-error',
      'tracker-error',
      'stall',
      'batch-cap',
      'missing-boundary',
      'disabled',
      'storage_full',
    ];
    console.log(
      JSON.stringify({
        step,
        verdict,
        load,
        health: health?.status ?? 'unavailable',
        reason: reasons.includes(health?.reason) ? health.reason : undefined,
        ...report,
        previewCheck: report.preview ? (report.shieldHit ? 'pass' : 'fail') : 'unobserved',
        watchedCheck: report.watched
          ? 'marker present'
          : report.watchedCandidates
            ? 'inspect candidates'
            : 'unobserved',
      }),
    );
    if (failed) process.exitCode = 1;
    if (verdict === 'unobserved') process.exitCode = 2;
    return load;
  }
  const response = await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  console.log(
    'Document status',
    response?.status(),
    new URL(page.url()).hostname === 'consent.youtube.com' ? 'consent' : '',
  );
  const cold = await check('cold');
  if (!interactive) {
    // Use only navigation links on the disposable signed-out profile. Do not
    // play a video, interact with account controls or synthesize page events.
    const logo = page.locator('a#logo[href="/"]:visible').first();
    const feed = page.locator('a[href="/feed/subscriptions"]:visible').first();
    const finishes = async () =>
      (await inspect())?.timings.filter((event) => event.name === 'yt-navigate-finish').length ?? 0;
    async function navigate(action) {
      const before = await finishes();
      await action();
      const until = Date.now() + 10000;
      while ((await finishes()) === before) {
        if (Date.now() >= until) return false;
        await delay(100);
      }
      return true;
    }
    let previous = cold;
    if (cold && (await logo.isVisible()) && (await navigate(() => logo.click({ timeout: 5000 })))) {
      previous = await check('refresh', cold);
    } else console.log('Home refresh unobserved');
    const away = () => new URL(page.url()).pathname === '/feed/subscriptions';
    const back = () => navigate(() => page.goBack({ timeout: 10000 }));
    const forward = () => navigate(() => page.goForward({ timeout: 10000 }));
    if (
      cold &&
      (await feed.isVisible()) &&
      (await navigate(() => feed.click({ timeout: 5000 }))) &&
      away() &&
      (await back())
    ) {
      previous = await check('history back', previous);
      // Return to the feed and create a forward history entry pointing at Home.
      if ((await forward()) && away() && (await navigate(() => logo.click({ timeout: 5000 })))) {
        previous = await check('SPA entry', previous);
        if ((await back()) && away() && (await forward())) await check('history forward', previous);
        else console.log('History Forward unobserved');
      } else console.log('History Forward unobserved');
    } else console.log('History unobserved');
    console.log(
      'Use --interactive for signed-in checks. No watched or preview evidence means unobserved.',
    );
    return;
  }
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await input.question(
      'Manually sign in in the temporary browser if desired. Return to English Home, then press Enter here. ',
    );
    let load = await check('baseline');
    for (const [name, action] of [
      ['history', 'Visit a video and use Back to return to Home'],
      ['refresh', 'Click the Home link or logo on the same Home URL'],
    ]) {
      await input.question(action + ', wait for the feed, then press Enter here. ');
      load = await check(name, load);
    }
    await input.question(
      'Find a partially watched card if available. Press Enter then hover a thumbnail for five seconds to activate its inline preview. ',
    );
    await page.bringToFront();
    await delay(4000);
    await check('preview and watched');
  } finally {
    input.close();
  }
}

const extension = path.resolve('.output/chrome-mv3');
let context;
try {
  // Playwright owns and removes a fresh temporary user data directory, including
  // on its default SIGINT/SIGTERM shutdown path. Never open a real profile.
  context = await chromium.launchPersistentContext('', {
    headless: false,
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--no-first-run',
    ],
  });
  await run(context);
} catch (error) {
  // Playwright errors can contain navigation URLs or account-specific page text.
  const code = String(error).match(/net::ERR_[A-Z_]+/)?.[0];
  console.error(
    'Live probe incomplete',
    code ??
      (['missing isolated world', 'missing sample'].includes(error.message)
        ? error.message
        : error.name === 'TimeoutError'
          ? 'timeout'
          : 'browser or inspection error'),
  );
  process.exitCode = 2;
} finally {
  await context?.close();
}
