import type { Clock } from './clock';
import { STORAGE_KEYS, createDefaultLastLoad, createDefaultMeta, type MetaRecord } from './model';
import { SCHEMA_VERSION, clampSettings, type Settings } from './settings';

export class UnsupportedSchemaVersionError extends Error {
  readonly foundVersion: number;

  constructor(foundVersion: number) {
    super(`Unsupported storage schemaVersion ${foundVersion} (expected <= ${SCHEMA_VERSION})`);
    this.name = 'UnsupportedSchemaVersionError';
    this.foundVersion = foundVersion;
  }
}

export interface MigrationResult {
  migrated: boolean;
  updates: Record<string, unknown>;
  meta: MetaRecord;
  settings: Settings;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMeta(raw: unknown, nowMs: number): { meta: MetaRecord; changed: boolean } {
  if (!isPlainObject(raw)) {
    return { meta: createDefaultMeta(nowMs), changed: true };
  }

  const version = raw.schemaVersion;
  if (typeof version === 'number' && version > SCHEMA_VERSION) {
    throw new UnsupportedSchemaVersionError(version);
  }

  const installedAt =
    typeof raw.installedAt === 'number' && Number.isFinite(raw.installedAt) && raw.installedAt >= 0
      ? raw.installedAt
      : nowMs;
  const epoch =
    typeof raw.epoch === 'number' && Number.isInteger(raw.epoch) && raw.epoch >= 1 ? raw.epoch : 1;
  const storageFull = typeof raw.storageFull === 'boolean' ? raw.storageFull : false;

  const changed =
    version !== SCHEMA_VERSION ||
    raw.installedAt !== installedAt ||
    raw.epoch !== epoch ||
    raw.storageFull !== storageFull;

  return {
    meta: {
      schemaVersion: SCHEMA_VERSION,
      installedAt,
      epoch,
      storageFull,
    },
    changed,
  };
}

function settingsEqual(raw: unknown, normalized: Settings): boolean {
  if (!isPlainObject(raw)) return false;
  return (
    raw.enabled === normalized.enabled &&
    raw.shieldEnabled === normalized.shieldEnabled &&
    raw.threshold === normalized.threshold &&
    raw.dwellMs === normalized.dwellMs &&
    raw.visibleFloor === normalized.visibleFloor &&
    raw.hideDurationMs === normalized.hideDurationMs
  );
}

/**
 * Computes idempotent cold-start bootstrap / schema migration updates against an
 * existing storage snapshot.
 */
export function planMigration(existing: Record<string, unknown>, clock: Clock): MigrationResult {
  const nowMs = clock.now();
  const updates: Record<string, unknown> = {};

  const { meta, changed: metaChanged } = parseMeta(existing[STORAGE_KEYS.meta], nowMs);
  if (metaChanged) {
    updates[STORAGE_KEYS.meta] = meta;
  }

  const rawSettings = existing[STORAGE_KEYS.settings];
  const settings = clampSettings(rawSettings);
  if (!settingsEqual(rawSettings, settings)) {
    updates[STORAGE_KEYS.settings] = settings;
  }

  if (!isPlainObject(existing[STORAGE_KEYS.exemptIndex])) {
    updates[STORAGE_KEYS.exemptIndex] = {};
  }
  if (!isPlainObject(existing[STORAGE_KEYS.hiddenIndex])) {
    updates[STORAGE_KEYS.hiddenIndex] = {};
  }
  if (!isPlainObject(existing[STORAGE_KEYS.statsDays])) {
    updates[STORAGE_KEYS.statsDays] = {};
  }
  if (!isPlainObject(existing[STORAGE_KEYS.statsLastLoad])) {
    updates[STORAGE_KEYS.statsLastLoad] = createDefaultLastLoad();
  }
  if (!isPlainObject(existing[STORAGE_KEYS.receipts])) {
    updates[STORAGE_KEYS.receipts] = {};
  }

  return {
    migrated: Object.keys(updates).length > 0,
    updates,
    meta,
    settings,
  };
}
