import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";

interface CacheEntry {
  name: string;
  fullPath: string;
  mtimeMs: number;
}

/**
 * List matching cache subdirectories beyond `maxEntries` (counting
 * `keepEntryName` as one kept slot), ordered newest-first so callers remove
 * oldest entries last-in-list.
 */
export function listStaleCacheEntries(
  cacheRoot: string,
  keepEntryName: string,
  namePattern: RegExp,
  maxEntries: number,
): CacheEntry[] {
  const entries = readdirSync(cacheRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== keepEntryName &&
        namePattern.test(entry.name),
    )
    .map((entry) => {
      const fullPath = join(cacheRoot, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(fullPath).mtimeMs;
      } catch {
        // Ignore races with concurrent pruners.
      }
      return { name: entry.name, fullPath, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.slice(Math.max(0, maxEntries - 1));
}

/** Best-effort LRU touch for a cache entry directory. */
export function touchCacheEntry(entryDir: string): void {
  const now = new Date();
  try {
    utimesSync(entryDir, now, now);
  } catch {
    // Best-effort LRU touch.
  }
}

/**
 * Stage cache contents in a sibling temporary directory and atomically rename
 * it into `entryName` only when `stage` returns `true`. Always removes the
 * staging directory on exit.
 */
export function stageCacheEntry(
  cacheRoot: string,
  entryName: string,
  options: {
    stage: (stageDir: string) => boolean;
    onError: (error: unknown, entryDir: string) => void;
  },
): boolean {
  const entryDir = join(cacheRoot, entryName);
  const stageDir = join(
    cacheRoot,
    `.tmp-${entryName}-${process.pid}-${Date.now()}`,
  );
  try {
    mkdirSync(stageDir, { recursive: true });
    if (!options.stage(stageDir)) return false;
    rmSync(entryDir, { recursive: true, force: true });
    renameSync(stageDir, entryDir);
    return true;
  } catch (error) {
    options.onError(error, entryDir);
    return false;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/** Best-effort removal of stale matching cache directories. */
export function pruneCacheEntries(
  cacheRoot: string,
  keepEntryName: string,
  namePattern: RegExp,
  maxEntries: number,
): void {
  try {
    for (const stale of listStaleCacheEntries(
      cacheRoot,
      keepEntryName,
      namePattern,
      maxEntries,
    )) {
      rmSync(stale.fullPath, { recursive: true, force: true });
    }
  } catch {
    // Cache pruning is best-effort.
  }
}
