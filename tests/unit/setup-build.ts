import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');

/**
 * Ensures unit tests (manifest.test.ts and privacy.test.ts) share a single fresh
 * production WXT build with NEWHOME_TEST_HOOK explicitly disabled, never inspecting
 * stale or instrumented output from earlier runs.
 */
export default function setupProductionBuild(): void {
  const wxtBin = path.join(ROOT, 'node_modules', 'wxt', 'bin', 'wxt.mjs');
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.NEWHOME_TEST_HOOK;
  delete cleanEnv.NEWHOME_OUT_DIR;

  execFileSync(process.execPath, [wxtBin, 'build'], {
    cwd: ROOT,
    stdio: 'pipe',
    env: cleanEnv,
  });
}
