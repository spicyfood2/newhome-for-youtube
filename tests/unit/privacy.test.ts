import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { build as viteBuild } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  MAX_CONTENT_BUNDLE_BYTES,
  scanDirectory,
  scanText,
  scanZipEntries,
  scanZipFile,
} from '../../scripts/check-privacy.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SCRIPT_PATH = path.join(ROOT, 'scripts', 'check-privacy.mjs');
const BUILD_DIR = path.join(ROOT, '.output', 'chrome-mv3');

/**
 * Builds a minimal valid uncompressed (method 0) ZIP archive for testing scanZipFile & CLI --zip.
 */
function createStoredZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.content, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method 0 (stored)
    local.writeUInt32LE(dataBuf.length, 18); // compressed size
    local.writeUInt32LE(dataBuf.length, 22); // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26); // name length
    local.writeUInt16LE(0, 28); // extra length
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir header signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(0, 10); // method 0 (stored)
    central.writeUInt32LE(dataBuf.length, 20); // compressed size
    central.writeUInt32LE(dataBuf.length, 24); // uncompressed size
    central.writeUInt16LE(nameBuf.length, 28); // name length
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt32LE(offset, 42); // relative local header offset
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function bundleWithViteProduction(sourceCode: string): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-vite-neg-'));
  try {
    const entry = path.join(tmpDir, 'entry.js');
    fs.writeFileSync(entry, sourceCode, 'utf8');
    const output = await viteBuild({
      logLevel: 'silent',
      build: {
        write: false,
        modulePreload: false,
        minify: true,
        lib: {
          entry,
          formats: ['iife'],
          name: 'NegControl',
          fileName: () => 'youtube.js',
        },
      },
    });
    const outputs = Array.isArray(output) ? output : [output];
    for (const chunkOrAsset of outputs) {
      if ('output' in chunkOrAsset) {
        const jsChunk = chunkOrAsset.output.find((item) => item.type === 'chunk');
        if (jsChunk && jsChunk.type === 'chunk') {
          return jsChunk.code;
        }
      }
    }
    throw new Error('Vite production build produced no JS chunk');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function bundleCssWithViteProduction(cssCode: string): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-vite-css-neg-'));
  try {
    const cssEntry = path.join(tmpDir, 'style.css');
    const jsEntry = path.join(tmpDir, 'entry.js');
    fs.writeFileSync(cssEntry, cssCode, 'utf8');
    fs.writeFileSync(jsEntry, `import './style.css';\nexport const ok = true;\n`, 'utf8');
    const output = await viteBuild({
      logLevel: 'silent',
      build: {
        write: false,
        modulePreload: false,
        minify: true,
        cssMinify: true,
        rollupOptions: {
          input: jsEntry,
        },
      },
    });
    const outputs = Array.isArray(output) ? output : [output];
    for (const chunkOrAsset of outputs) {
      if ('output' in chunkOrAsset) {
        const cssAsset = chunkOrAsset.output.find(
          (item) => item.type === 'asset' && item.fileName.endsWith('.css'),
        );
        if (cssAsset && cssAsset.type === 'asset') {
          return typeof cssAsset.source === 'string'
            ? cssAsset.source
            : Buffer.from(cssAsset.source).toString('utf8');
        }
      }
    }
    throw new Error('Vite production build produced no CSS asset');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe('privacy bundle scanner', () => {
  it('allows one guarded anonymous img in the popup bundle only', () => {
    const name =
      'chunks/' +
      fs.readdirSync(path.join(BUILD_DIR, 'chunks')).find((n) => /^popup-[\w-]{8}\.js$/.test(n))!;
    const chunk = fs.readFileSync(path.join(BUILD_DIR, name), 'utf8');
    expect(scanText(chunk, name)).toEqual([]);
    for (const other of [
      'background.js',
      'content-scripts/youtube.js',
      'chunks/options-abcdefgh.js',
      'chunks/popup-context-abcdefgh.js',
    ])
      expect(scanText(chunk, other).length).toBeGreaterThan(0);
    for (const [from, to] of [
      ['anonymous', 'use-credentials'],
      ['no-referrer', 'origin'],
      ['.crossOrigin=', '.other='],
      ['.referrerPolicy=', '.other='],
      ['.src=', '.href='],
      ['{11}', '{10}'],
      ['/vi/', '/other/'],
      ['mqdefault.jpg', 'mqdefault.jpg?q=1'],
      ['i.ytimg.com', 'i.ytimg.com.invalid'],
      ['createElement(`img`)', 'createElement(`script`)'],
      ['/vi/${', '/vi/x${'],
    ] as const) {
      const changed = chunk.replace(from, to);
      expect(changed).not.toBe(chunk);
      expect(scanText(changed, name).length, from).toBeGreaterThan(0);
    }
    for (const extra of [
      chunk,
      'fetch(url)',
      'new XMLHttpRequest()',
      'navigator.sendBeacon(url)',
      'x.src="https://i.ytimg.com/vi/wrong"',
    ])
      expect(scanText(chunk + extra, name).length).toBeGreaterThan(0);
    expect(scanText('<head></head>', 'options.html').length).toBeGreaterThan(0);
  });

  it('rejects permission drift, extra ZIP entries, missing content and production test hooks', () => {
    const files = fs
      .readdirSync(BUILD_DIR, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile())
      .map((file) => {
        const full = path.join(file.parentPath, file.name);
        return {
          name: path.relative(BUILD_DIR, full).replaceAll('\\', '/'),
          data: fs.readFileSync(full),
        };
      });
    const scan = (entries: typeof files) => scanZipEntries(entries, 'candidate.zip').violations;
    expect(scan(files)).toEqual([]);
    expect(
      scanZipEntries(files, 'candidate.zip', { maxContentBytes: 1 }).violations,
    ).toContainEqual(expect.stringContaining('exceeds limit'));
    const manifest = files.find((file) => file.name === 'manifest.json')!;
    const original = JSON.parse(manifest.data.toString());
    expect(original).toMatchObject({
      name: 'NewHome for YouTube',
      short_name: 'NewHome',
      version: '1.0.0',
      action: { default_title: 'NewHome' },
    });
    expect(original.options_ui).toEqual({ page: 'options.html', open_in_tab: true });
    for (const patch of [
      { options_ui: undefined },
      { options_ui: { page: 'options.html' } },
      { options_ui: { page: 'options.html', open_in_tab: false } },
      { options_ui: { page: 'popup.html', open_in_tab: true } },
      { manifest_version: 2 },
      { version: '1.0.1' },
      { name: 'NewHome Preview' },
      { short_name: undefined },
      { description: 'Preview build' },
      { content_security_policy: undefined },
      { content_security_policy: { extension_pages: 'img-src *' } },
      { permissions: ['storage', 'tabs'] },
      { host_permissions: ['<all_urls>'] },
      { optional_permissions: [] },
      { optional_host_permissions: ['https://example.org/*'] },
      { externally_connectable: { matches: ['https://example.org/*'] } },
      { content_scripts: [{ ...original.content_scripts[0], matches: ['<all_urls>'] }] },
    ]) {
      const data = Buffer.from(JSON.stringify({ ...original, ...patch }));
      expect(
        scan(files.map((file) => (file === manifest ? { ...file, data } : file))),
      ).toContainEqual(expect.stringContaining('manifest.json'));
    }
    for (const name of [
      'scripts/live-probe.mjs',
      'scripts/live-probe-page.ts',
      'docs/privacy.html',
      'assets/promo.png',
      'assets/demo.gif',
      'background.js.map',
      '../outside.js',
      'manifest.json',
    ]) {
      expect(scan([...files, { name, data: Buffer.alloc(0) }])).toContainEqual(
        expect.stringContaining('ZIP files'),
      );
    }
    expect(scan(files.filter((file) => file.name !== 'content-scripts/youtube.js'))).toHaveLength(
      1,
    );
    for (const marker of [
      'NEWHOME_LIVE_PROBE',
      'scripts/live-probe.mjs',
      'probe:live',
      '__NEWHOME_TEST_HOOK__',
      'newhomeRouteState',
      'newhomePass',
      'newhomeWrites',
      '@vite/client',
    ]) {
      expect(scanText(marker, 'background.js')).toContainEqual(
        expect.stringContaining('test marker'),
      );
    }
  });

  it('passes on the fresh production build and enforces <= 60 KB content bundle without test hook', () => {
    expect(fs.existsSync(BUILD_DIR)).toBe(true);
    const result = scanDirectory(BUILD_DIR);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.filesScanned).toBeGreaterThan(0);
    expect(result.contentBundleBytes).not.toBeNull();
    expect(result.contentBundleBytes ?? 0).toBeLessThanOrEqual(MAX_CONTENT_BUNDLE_BYTES);

    // Ensure the test-only route hook is tree-shaken out of production bundles
    const youtubeBundle = fs.readFileSync(
      path.join(BUILD_DIR, 'content-scripts', 'youtube.js'),
      'utf8',
    );
    expect(youtubeBundle).not.toContain('newhomeRouteState');
  });

  it('detects direct, optional, indirect fetch calls, other network APIs, and remote DOM/HTML/CSS assets', () => {
    expect(scanText('const r = fetch("https://evil.test");', 'a.js').length).toBeGreaterThan(0);
    expect(scanText('fetch?.("https://example.invalid");', 'a.js').length).toBeGreaterThan(0);
    expect(
      scanText('fetch.call(window, "https://example.invalid");', 'a.js').length,
    ).toBeGreaterThan(0);
    expect(scanText('window["fetch"]("https://example.invalid");', 'a.js').length).toBeGreaterThan(
      0,
    );
    expect(scanText('new XMLHttpRequest();', 'a.js').length).toBeGreaterThan(0);
    expect(scanText('new WebSocket("wss://evil.test");', 'a.js').length).toBeGreaterThan(0);
    expect(scanText('navigator.sendBeacon("/x");', 'a.js').length).toBeGreaterThan(0);
    expect(scanText('new EventSource("/stream");', 'a.js').length).toBeGreaterThan(0);
    expect(
      scanText('const img = new Image(); img.src = "https://example.invalid/px.gif";', 'a.js')
        .length,
    ).toBeGreaterThan(0);
    expect(
      scanText('el.setAttribute("src", "https://example.invalid/a.png");', 'a.js').length,
    ).toBeGreaterThan(0);
    expect(
      scanText(
        'document.body.append(Object.assign(document.createElement("img"), {src:"https://example.invalid/thumbnail.jpg"}));',
        'chunks/popup.js',
      ).length,
    ).toBeGreaterThan(0);
    expect(
      scanText('const props = { "src": "https://example.invalid/pixel" };', 'chunks/popup.js')
        .length,
    ).toBeGreaterThan(0);
    expect(scanText('el["src"] = "https://example.invalid/a.png";', 'a.js').length).toBeGreaterThan(
      0,
    );
    expect(scanText('<img src="https://i.ytimg.com/x.jpg">', 'p.html').length).toBeGreaterThan(0);
    expect(scanText('background: url("https://cdn.test/a.png");', 'p.css').length).toBeGreaterThan(
      0,
    );
    expect(
      scanText('@import "https://example.invalid/theme.css";', 'assets/options.css').length,
    ).toBeGreaterThan(0);
    expect(
      scanText("@import'https://example.invalid/theme.css';", 'assets/options.css').length,
    ).toBeGreaterThan(0);
    expect(
      scanText('@import url("https://example.invalid/theme.css");', 'assets/options.css').length,
    ).toBeGreaterThan(0);
    expect(
      scanText('background-image: image-set("https://example.invalid/bg.png" 1x);', 'p.css').length,
    ).toBeGreaterThan(0);

    // Approved navigation / origin URLs must remain allowed
    expect(
      scanText(
        'const YOUTUBE_ORIGIN = "https://www.youtube.com"; chrome.windows.create({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", incognito: true });',
        'background.js',
      ),
    ).toEqual([]);
  });

  it('rejects axe-core, remote image properties and CSS @import/url() in directory and ZIP scans', async () => {
    const bundledPopupJs = await bundleWithViteProduction(
      'document.body.append(Object.assign(document.createElement("img"), { src: "https://example.invalid/thumbnail.jpg" }));',
    );
    const bundledImportCss = await bundleCssWithViteProduction(
      '@import "https://example.invalid/theme.css"; body { color: #111; }',
    );
    const bundledUrlCss = await bundleCssWithViteProduction(
      'body { background-image: url("https://example.invalid/bg.png"); }',
    );

    const assetControls = [
      {
        label: 'test-only axe engine',
        relPath: 'chunks/options-neg.js',
        content: fs.readFileSync(path.join(ROOT, 'node_modules/axe-core/axe.min.js'), 'utf8'),
        expectedToken: 'axe-core',
      },
      {
        label: 'static remote img src object initializer',
        relPath: 'chunks/popup-neg.js',
        content: bundledPopupJs,
        expectedToken: 'remote asset property initializer',
      },
      {
        label: 'quoted CSS @import remote stylesheet',
        relPath: 'assets/options-neg.css',
        content: bundledImportCss,
        expectedToken: 'remote CSS @import',
      },
      {
        label: 'CSS url() remote image',
        relPath: 'assets/options-url-neg.css',
        content: bundledUrlCss,
        expectedToken: 'remote CSS url()',
      },
    ];

    for (const control of assetControls) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-privacy-asset-'));
      try {
        const targetFile = path.join(tmpDir, control.relPath);
        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        fs.writeFileSync(targetFile, control.content, 'utf8');

        const zipPath = path.join(tmpDir, 'neg-asset.zip');
        fs.writeFileSync(
          zipPath,
          createStoredZip([{ name: control.relPath, content: control.content }]),
        );

        const dirScan = scanDirectory(tmpDir);
        expect(dirScan.ok, `${control.label} dir scan`).toBe(false);
        expect(dirScan.violations.some((v) => v.includes(control.expectedToken))).toBe(true);

        const zipScan = scanZipFile(zipPath);
        expect(zipScan.ok, `${control.label} zip scan`).toBe(false);
        expect(zipScan.violations.some((v) => v.includes(control.expectedToken))).toBe(true);

        const dirProc = spawnSync(process.execPath, [SCRIPT_PATH, '--dir', tmpDir], {
          encoding: 'utf8',
        });
        expect(dirProc.status, `${control.label} CLI --dir`).toBe(1);
        expect(dirProc.stderr).toContain(control.expectedToken);

        const zipProc = spawnSync(process.execPath, [SCRIPT_PATH, '--zip', zipPath], {
          encoding: 'utf8',
        });
        expect(zipProc.status, `${control.label} CLI --zip`).toBe(1);
        expect(zipProc.stderr).toContain(control.expectedToken);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('negative controls: rejects surviving Vite production bundles in both directory and ZIP scans', async () => {
    const controls = [
      {
        label: 'optional fetch',
        source: 'window.__p1 = () => fetch?.("https://example.invalid");',
        expectedToken: 'fetch',
      },
      {
        label: 'fetch.call',
        source: 'window.__p2 = () => fetch.call(window, "https://example.invalid");',
        expectedToken: 'fetch',
      },
      {
        label: 'remote new Image().src',
        source:
          'window.__p3 = () => { const i = new Image(); i.src = "https://example.invalid/x"; return i; };',
        expectedToken: 'new Image',
      },
      {
        label: 'EventSource',
        source: 'window.__p4 = () => new EventSource("https://example.invalid/stream");',
        expectedToken: 'EventSource',
      },
    ];

    for (const control of controls) {
      const bundledCode = await bundleWithViteProduction(control.source);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-privacy-neg-'));
      try {
        fs.mkdirSync(path.join(tmpDir, 'content-scripts'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'content-scripts', 'youtube.js'), bundledCode, 'utf8');

        const zipPath = path.join(tmpDir, 'neg-control.zip');
        fs.writeFileSync(
          zipPath,
          createStoredZip([{ name: 'content-scripts/youtube.js', content: bundledCode }]),
        );

        const dirScan = scanDirectory(tmpDir);
        expect(dirScan.ok, `${control.label} dir scan`).toBe(false);
        expect(dirScan.violations.some((v) => v.includes(control.expectedToken))).toBe(true);

        const zipScan = scanZipFile(zipPath);
        expect(zipScan.ok, `${control.label} zip scan`).toBe(false);
        expect(zipScan.violations.some((v) => v.includes(control.expectedToken))).toBe(true);

        const dirProc = spawnSync(process.execPath, [SCRIPT_PATH, '--dir', tmpDir], {
          encoding: 'utf8',
        });
        expect(dirProc.status, `${control.label} CLI --dir`).toBe(1);
        expect(dirProc.stderr).toContain(control.expectedToken);

        const zipProc = spawnSync(process.execPath, [SCRIPT_PATH, '--zip', zipPath], {
          encoding: 'utf8',
        });
        expect(zipProc.status, `${control.label} CLI --zip`).toBe(1);
        expect(zipProc.stderr).toContain(control.expectedToken);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('fails when content bundle exceeds 60 KB', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newhome-size-neg-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'content-scripts'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'content-scripts', 'youtube.js'),
        'a'.repeat(MAX_CONTENT_BUNDLE_BYTES + 100),
        'utf8',
      );
      const res = scanDirectory(tmpDir);
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.includes('exceeds limit'))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
