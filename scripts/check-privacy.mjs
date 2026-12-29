import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';

export const MAX_CONTENT_BUNDLE_BYTES = 60 * 1024;

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.css']);

const REMOTE_URL_PREFIX = '(?:https?:\\/\\/|\\/\\/[a-z0-9.-]+\\.[a-z]{2,})';

const FORBIDDEN_JS_PATTERNS = [
  { name: 'fetch', regex: /\bfetch\b/g },
  { name: 'XMLHttpRequest', regex: /\bXMLHttpRequest\b/g },
  { name: 'WebSocket', regex: /\bWebSocket\b/g },
  { name: 'sendBeacon', regex: /\bsendBeacon\b/g },
  { name: 'EventSource', regex: /\bEventSource\b/g },
  { name: 'importScripts', regex: /\bimportScripts\b/g },
  { name: 'RTCPeerConnection', regex: /\bRTCPeerConnection\b/g },
  { name: 'new Image', regex: /\bnew\s+Image\b/g },
  {
    name: 'remote Audio()',
    regex: new RegExp(`\\bnew\\s+Audio\\s*\\(\\s*["'\`]${REMOTE_URL_PREFIX}`, 'gi'),
  },
  {
    name: 'remote DOM src/href assignment',
    regex: new RegExp(
      `(?:\\.(?:src|href|srcset|action|poster))\\s*=\\s*["'\`]${REMOTE_URL_PREFIX}`,
      'gi',
    ),
  },
  {
    name: 'remote DOM bracket src/href assignment',
    regex: new RegExp(
      `\\[\\s*["'\`](?:src|href|srcset|action|poster)["'\`]\\s*\\]\\s*=\\s*["'\`]${REMOTE_URL_PREFIX}`,
      'gi',
    ),
  },
  {
    name: 'remote setAttribute(src/href)',
    regex: new RegExp(
      `\\bsetAttribute(?:NS)?\\s*\\([^)]*["'\`](?:src|href|srcset|action|poster)["'\`]\\s*,\\s*["'\`]${REMOTE_URL_PREFIX}`,
      'gi',
    ),
  },
  {
    name: 'remote asset property initializer',
    regex: new RegExp(
      `(?:^|[{,(\\s])(?:["'\`])?(?:src|srcset|poster)(?:["'\`])?\\s*:\\s*["'\`]${REMOTE_URL_PREFIX}`,
      'gi',
    ),
  },
  {
    name: 'remote HTML asset attribute in JS',
    regex: new RegExp(`\\b(?:src|srcset|poster)\\s*=\\s*\\\\?["'\`]${REMOTE_URL_PREFIX}`, 'gi'),
  },
  {
    name: 'remote image/CSS/font URL in JS',
    regex: new RegExp(
      `["'\`]${REMOTE_URL_PREFIX}[^"'\`\\s]*\\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|css|woff2?|ttf|otf)(?:[?#][^"'\`\\s]*)?["'\`]`,
      'gi',
    ),
  },
  {
    name: 'remote CSS url() in JS',
    regex: new RegExp(`url\\(\\s*["'\`]?${REMOTE_URL_PREFIX}`, 'gi'),
  },
  {
    name: 'remote CSS @import in JS',
    regex: new RegExp(`@import\\s*(?:url\\(\\s*)?["'\`]?${REMOTE_URL_PREFIX}`, 'gi'),
  },
  {
    name: 'remote CSS image-set() in JS',
    regex: new RegExp(`\\bimage-set\\s*\\([^)]*${REMOTE_URL_PREFIX}`, 'gi'),
  },
];

const FORBIDDEN_MARKUP_PATTERNS = [
  {
    name: 'remote src/href',
    regex: new RegExp(
      `\\b(?:src|href|srcset|action|poster)\\s*=\\s*["']?${REMOTE_URL_PREFIX}`,
      'gi',
    ),
  },
  {
    name: 'remote CSS url()',
    regex: new RegExp(`url\\(\\s*["']?${REMOTE_URL_PREFIX}`, 'gi'),
  },
  {
    name: 'remote CSS @import',
    regex: new RegExp(`@import\\s*(?:url\\(\\s*)?["']?${REMOTE_URL_PREFIX}`, 'gi'),
  },
  {
    name: 'remote CSS image-set()',
    regex: new RegExp(`\\bimage-set\\s*\\([^)]*${REMOTE_URL_PREFIX}`, 'gi'),
  },
];

// Match the emitted WXT image constructor as one unit. Bind the validated
// variable and the same image across every assignment. Fail closed if the
// minifier changes this shape. Never strip a host globally before scanning.
const popupChunk = /^(?:.*::)?chunks\/popup-[\w-]{8}\.js$/;
const thumbnail =
  /if\((?<frame>[\w$]+)\.className=`thumbnail`,!\/\^\[A-Za-z0-9_-\]\{11\}\$\/\.test\((?<id>[\w$]+)\)\)return \k<frame>;let (?<img>[\w$]+)=[\w$]+\.createElement\(`img`\);return \k<img>\.alt=``,\k<img>\.loading=`lazy`,\k<img>\.crossOrigin=`anonymous`,\k<img>\.referrerPolicy=`no-referrer`,\k<img>\.addEventListener\(`error`,\(\)=>\k<img>\.remove\(\),\{once:!0\}\),\k<img>\.src=`https:\/\/i\.ytimg\.com\/vi\/\$\{\k<id>\}\/mqdefault\.jpg`,\k<frame>\.append\(\k<img>\),\k<frame>\}/;

export function scanText(content, fileLabel) {
  const violations = [];
  const ext = path.extname(fileLabel).toLowerCase();
  if (popupChunk.test(fileLabel)) {
    if (!thumbnail.test(content))
      violations.push(fileLabel + ': missing safe thumbnail constructor');
    content = content.replace(thumbnail, '');
  }
  if (/ytimg\.com/i.test(content)) violations.push(fileLabel + ': unexpected thumbnail host');
  if (
    /(?:^|::)options\.html$/.test(fileLabel) &&
    !/<head>\s*<meta http-equiv="Content-Security-Policy" content="img-src 'self'">/.test(content)
  )
    violations.push(fileLabel + ': missing Options image restriction');

  if (/\baxe-core\b|dequeuniversity\.com\/rules\/axe\//i.test(content)) {
    violations.push(`${fileLabel}: test-only axe-core found in production`);
  }

  if (
    /NEWHOME_LIVE_PROBE|live-probe(?:-page\.ts|\.mjs)|probe:live|NEWHOME_TEST_HOOK|newhome(?:RouteState|Pass|Writes)|data-newhome-(?:route-state|pass)|@vite\/client|sourceMappingURL/i.test(
      content,
    )
  ) {
    violations.push(fileLabel + ': development or test marker found in production');
  }

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    for (const { name, regex } of FORBIDDEN_JS_PATTERNS) {
      regex.lastIndex = 0;
      const match = regex.exec(content);
      if (match) {
        violations.push(`${fileLabel}: forbidden network API "${name}" at offset ${match.index}`);
      }
    }
  }

  if (ext === '.html' || ext === '.css') {
    for (const { name, regex } of FORBIDDEN_MARKUP_PATTERNS) {
      regex.lastIndex = 0;
      const match = regex.exec(content);
      if (match) {
        violations.push(`${fileLabel}: forbidden remote asset "${name}" at offset ${match.index}`);
      }
    }
  }

  return violations;
}

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

export function scanDirectory(dirPath, options = {}) {
  const maxContentBytes = options.maxContentBytes ?? MAX_CONTENT_BUNDLE_BYTES;
  if (!fs.existsSync(dirPath)) {
    return {
      ok: false,
      violations: [`Directory not found: ${dirPath}`],
      contentBundleBytes: null,
      filesScanned: 0,
    };
  }

  const violations = [];
  let filesScanned = 0;
  let contentBundleBytes = null;

  for (const fullPath of walkFiles(dirPath)) {
    const rel = path.relative(dirPath, fullPath).replace(/\\/g, '/');
    const ext = path.extname(rel).toLowerCase();
    if (
      rel === 'manifest.json' &&
      !isDeepStrictEqual(JSON.parse(fs.readFileSync(fullPath, 'utf8')), productionManifest)
    )
      violations.push('manifest.json does not match the approved NewHome MV3 manifest');

    if (rel === 'content-scripts/youtube.js') {
      const stat = fs.statSync(fullPath);
      contentBundleBytes = stat.size;
      if (stat.size > maxContentBytes) {
        violations.push(
          `${rel}: content bundle size ${stat.size} bytes exceeds limit ${maxContentBytes} bytes`,
        );
      }
    }

    if (TEXT_EXTENSIONS.has(ext)) {
      filesScanned += 1;
      const content = fs.readFileSync(fullPath, 'utf8');
      violations.push(...scanText(content, rel));
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    contentBundleBytes,
    filesScanned,
  };
}

/**
 * Minimal ZIP central-directory reader using Node built-in zlib (zero external deps).
 */
export function readZipEntries(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const EOCD_SIG = 0x06054b50;
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`Invalid ZIP archive (EOCD not found): ${zipPath}`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    const sig = buf.readUInt32LE(cursor);
    if (sig !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at offset ${cursor}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;

    const localSig = buf.readUInt32LE(localHeaderOffset);
    if (localSig !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for ${name}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawData = buf.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = rawData;
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    entries.push({ name, data });
  }

  return entries;
}

// Pin the whole MV3 surface, including absence of optional hosts, external
// connections, extra content scripts and development resources.
const host = 'https://www.youtube.com/*';
const productionManifest = {
  manifest_version: 3,
  name: 'NewHome for YouTube',
  short_name: 'NewHome',
  description:
    'Hide repeat recommendations on your homepage, bring videos back and review your feed stats on this device.',
  version: '1.0.0',
  icons: { 16: 'icon/16.png', 32: 'icon/32.png', 48: 'icon/48.png', 128: 'icon/128.png' },
  content_security_policy: {
    extension_pages:
      "default-src 'self'; script-src 'self'; object-src 'none'; connect-src 'none'; img-src 'self' https://i.ytimg.com/vi/; base-uri 'none'; form-action 'none'",
  },
  permissions: ['storage'],
  host_permissions: [host],
  background: { service_worker: 'background.js' },
  action: { default_title: 'NewHome', default_popup: 'popup.html' },
  options_ui: { open_in_tab: true, page: 'options.html' },
  content_scripts: [
    {
      matches: [host],
      run_at: 'document_idle',
      css: ['content-scripts/youtube.css'],
      js: ['content-scripts/youtube.js'],
    },
  ],
};

// Validate every name before extraction. Only the generated asset hashes vary.
const productionFiles = [
  'manifest.json',
  'background.js',
  'options.html',
  'popup.html',
  ...Object.values(productionManifest.icons),
  'content-scripts/youtube.css',
  'content-scripts/youtube.js',
  'assets/options-#.css',
  'assets/popup-#.css',
  'chunks/options-#.js',
  'chunks/popup-#.js',
  'chunks/popup-context-#.js',
].sort();

export function scanZipEntries(entries, zipPath, options = {}) {
  const maxContentBytes = options.maxContentBytes ?? MAX_CONTENT_BUNDLE_BYTES;
  const violations = [];
  const names = entries.map(({ name }) => name.replace(/-[\w-]{8}\.(css|js)$/, '-#.$1')).sort();
  if (
    entries.some(({ name }) => name.includes('#')) ||
    !isDeepStrictEqual(names, productionFiles)
  ) {
    violations.push('Unexpected, missing or duplicate ZIP files: ' + names.join(', '));
  }
  const manifest = entries.find(({ name }) => name === 'manifest.json');
  try {
    if (
      !manifest ||
      !isDeepStrictEqual(JSON.parse(manifest.data.toString('utf8')), productionManifest)
    ) {
      violations.push('manifest.json does not match the approved NewHome MV3 manifest');
    }
  } catch {
    violations.push('Invalid manifest.json in ZIP');
  }
  let filesScanned = 0;
  let contentBundleBytes = null;

  for (const entry of entries) {
    const rel = entry.name.replace(/\\/g, '/');
    const ext = path.extname(rel).toLowerCase();

    if (rel === 'content-scripts/youtube.js') {
      contentBundleBytes = entry.data.length;
      if (entry.data.length > maxContentBytes) {
        violations.push(
          `${path.basename(zipPath)}::${rel}: content bundle size ${entry.data.length} bytes exceeds limit ${maxContentBytes} bytes`,
        );
      }
    }

    if (TEXT_EXTENSIONS.has(ext)) {
      filesScanned += 1;
      violations.push(
        ...scanText(entry.data.toString('utf8'), `${path.basename(zipPath)}::${rel}`),
      );
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    contentBundleBytes,
    filesScanned,
  };
}

export function scanZipFile(zipPath, options = {}) {
  return scanZipEntries(readZipEntries(zipPath), zipPath, options);
}

function runCli() {
  const args = process.argv.slice(2);
  let dirTarget = null;
  let zipDirTarget = null;
  let zipFileTarget = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir' && args[i + 1]) {
      dirTarget = args[++i];
    } else if (args[i] === '--zip-dir' && args[i + 1]) {
      zipDirTarget = args[++i];
    } else if (args[i] === '--zip' && args[i + 1]) {
      zipFileTarget = args[++i];
    }
  }

  const allViolations = [];
  let totalFiles = 0;

  if (dirTarget) {
    const res = scanDirectory(path.resolve(dirTarget));
    totalFiles += res.filesScanned;
    allViolations.push(...res.violations);
    if (res.contentBundleBytes !== null) {
      console.log(
        `[privacy-check] dir=${dirTarget} files=${res.filesScanned} contentBundle=${res.contentBundleBytes}B (limit ${MAX_CONTENT_BUNDLE_BYTES}B)`,
      );
    } else {
      console.log(`[privacy-check] dir=${dirTarget} files=${res.filesScanned}`);
    }
  }

  if (zipFileTarget) {
    const res = scanZipFile(path.resolve(zipFileTarget));
    totalFiles += res.filesScanned;
    allViolations.push(...res.violations);
    console.log(
      `[privacy-check] zip=${zipFileTarget} files=${res.filesScanned} contentBundle=${res.contentBundleBytes ?? 'n/a'}B`,
    );
  }

  if (zipDirTarget) {
    const resolved = path.resolve(zipDirTarget);
    const zips = fs.existsSync(resolved)
      ? fs.readdirSync(resolved).filter((f) => f.endsWith('.zip'))
      : [];
    if (zips.length === 0) {
      allViolations.push(`No .zip files found in ${zipDirTarget}`);
    }
    for (const z of zips) {
      const res = scanZipFile(path.join(resolved, z));
      totalFiles += res.filesScanned;
      allViolations.push(...res.violations);
      console.log(
        `[privacy-check] zip=${z} files=${res.filesScanned} contentBundle=${res.contentBundleBytes ?? 'n/a'}B`,
      );
    }
  }

  if (!dirTarget && !zipDirTarget && !zipFileTarget) {
    console.error(
      'Usage: node scripts/check-privacy.mjs [--dir <path>] [--zip <file>] [--zip-dir <dir>]',
    );
    process.exit(2);
  }

  if (allViolations.length > 0) {
    console.error('[privacy-check] FAILED:');
    for (const v of allViolations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(`[privacy-check] PASSED (${totalFiles} files scanned, 0 violations).`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  runCli();
}
