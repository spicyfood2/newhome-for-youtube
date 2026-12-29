import { estimateStorageBytes } from '../core/prune';

export function isLocalQuotaError(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /\bQUOTA_BYTES\b|\bkQuotaBytes\b/i.test(message);
}

export interface StorageBackend {
  readonly quotaBytes?: number;
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  getBytesInUse(keys?: string | string[] | null): Promise<number>;
  setTrustedContextsOnly?(): Promise<void>;
}

/**
 * Wraps chrome.storage.local / browser.storage.local for the service worker.
 * Content scripts never instantiate or call this module (TRUSTED_CONTEXTS).
 */
export function createBrowserStorageBackend(): StorageBackend {
  return {
    quotaBytes: browser.storage.local.QUOTA_BYTES,
    async get(keys = null) {
      return (await browser.storage.local.get(keys ?? undefined)) as Record<string, unknown>;
    },
    async set(items) {
      await browser.storage.local.set(items);
    },
    async remove(keys) {
      await browser.storage.local.remove(keys);
    },
    async getBytesInUse(keys = null) {
      const local = browser.storage.local as unknown as {
        getBytesInUse?: (k?: string | string[] | null) => Promise<number>;
      };
      if (typeof local.getBytesInUse === 'function') {
        return await local.getBytesInUse(keys);
      }
      const all = (await browser.storage.local.get(keys ?? undefined)) as Record<string, unknown>;
      return estimateStorageBytes(all);
    },
    async setTrustedContextsOnly() {
      if (typeof browser.storage.local.setAccessLevel === 'function') {
        await browser.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      }
    },
  };
}

export interface MemoryStorageOptions {
  initial?: Record<string, unknown>;
  onBeforeSet?: (items: Record<string, unknown>) => void;
  onAfterSet?: (items: Record<string, unknown>) => void;
  onBeforeRemove?: (keys: string[]) => void;
}

/**
 * Deterministic in-memory storage backend for unit tests & SW-restart simulations.
 */
export function createMemoryStorageBackend(
  options: MemoryStorageOptions = {},
): StorageBackend & { snapshot(): Record<string, unknown> } {
  const data: Record<string, unknown> = options.initial ? structuredClone(options.initial) : {};

  return {
    async get(keys = null) {
      if (keys === null || keys === undefined) {
        return structuredClone(data);
      }
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (Object.prototype.hasOwnProperty.call(data, k)) {
          out[k] = structuredClone(data[k]);
        }
      }
      return out;
    },
    async set(items) {
      options.onBeforeSet?.(items);
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
      options.onAfterSet?.(items);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      options.onBeforeRemove?.(list);
      for (const k of list) {
        delete data[k];
      }
    },
    async getBytesInUse(keys = null) {
      const subset = await this.get(keys);
      return estimateStorageBytes(subset);
    },
    snapshot() {
      return structuredClone(data);
    },
  };
}
