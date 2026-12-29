import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../..');
const MANIFEST_PATH = path.join(ROOT, '.output', 'chrome-mv3', 'manifest.json');

interface EmittedManifest {
  icons: Record<string, string>;
  manifest_version: number;
  name: string;
  short_name: string;
  version: string;
  description: string;
  permissions?: string[];
  optional_permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
  content_scripts?: Array<{
    matches: string[];
    js?: string[];
    css?: string[];
  }>;
  background?: {
    service_worker: string;
  };
}

describe('emitted manifest snapshot', () => {
  let manifest: EmittedManifest;

  beforeAll(() => {
    expect(fs.existsSync(MANIFEST_PATH)).toBe(true);
    manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as EmittedManifest;
  });

  it('matches the release package and store metadata limits', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(manifest.icons).toEqual({
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    });
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.description).toBe(pkg.description);
    expect(manifest.description.length).toBeLessThanOrEqual(132);
    expect(manifest.name.length).toBeLessThanOrEqual(75);
  });

  it('uses MV3 with strictly storage permission and youtube host_permission', () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe('NewHome for YouTube');
    expect(manifest.short_name).toBe('NewHome');
    expect(manifest.permissions).toEqual(['storage']);
    expect(manifest.host_permissions).toEqual(['https://www.youtube.com/*']);
    expect(manifest.optional_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toBeUndefined();
  });

  it('pins content_scripts.matches strictly to https://www.youtube.com/*', () => {
    expect(manifest.content_scripts).toBeDefined();
    expect(manifest.content_scripts?.length).toBeGreaterThanOrEqual(1);
    for (const cs of manifest.content_scripts ?? []) {
      expect(cs.matches).toEqual(['https://www.youtube.com/*']);
    }
  });

  it('declares a service worker background script', () => {
    expect(manifest.background?.service_worker).toBe('background.js');
  });
});
