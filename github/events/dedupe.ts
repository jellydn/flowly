/**
 * Duplicate-delivery detection for the event router.
 *
 * GitHub webhooks can be redelivered (and GitHub Actions workflows can rerun),
 * so the router remembers the fingerprint of every event it has dispatched.
 * A store is pluggable: in-memory for single runs, or file-backed so reruns
 * of a workflow don't double-dispatch the same delivery.
 */

import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { withFileLock } from '../../workspace.ts';

export interface DeliveryStore {
  has(id: string): Promise<boolean>;
  /** Record `id` and return true, or return false when it was already recorded. */
  remember(id: string): Promise<boolean>;
}

/** In-memory store. Sufficient for one-shot CLI invocations within a process. */
export function createMemoryDeliveryStore(): DeliveryStore {
  const seen = new Set<string>();
  return {
    async has(id: string): Promise<boolean> {
      return seen.has(id);
    },
    async remember(id: string): Promise<boolean> {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    },
  };
}

/**
 * File-backed store that persists seen delivery fingerprints as a JSON array.
 * Every call reads the file, and `remember` checks and writes under a lock
 * file, so processes that share the file never dispatch one delivery twice
 * or drop another process's entry.
 */
export function createFileDeliveryStore(filePath: string): DeliveryStore {
  async function load(): Promise<Set<string>> {
    try {
      const text = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((x): x is string => typeof x === 'string'));
      }
    } catch {
      // Missing or corrupt file: start empty. Corrupt files are overwritten on save.
    }
    return new Set();
  }

  return {
    async has(id: string): Promise<boolean> {
      return (await load()).has(id);
    },
    async remember(id: string): Promise<boolean> {
      return withFileLock(`${filePath}.lock`, async () => {
        const seen = await load();
        if (seen.has(id)) return false;
        seen.add(id);
        // Write a temporary file and rename it, so a reader never sees a partial file.
        const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporaryPath, JSON.stringify([...seen], null, 2), 'utf8');
          await rename(temporaryPath, filePath);
        } catch (error) {
          await rm(temporaryPath, { force: true });
          throw error;
        }
        return true;
      });
    },
  };
}
