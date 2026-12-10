import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Dependency-free on purpose: native CI jobs run the generator from a
// filtered install where the root `cubby` package is not linked into
// apps/web, so `cubby/tooling/tree-digest` cannot resolve there.

/** Every regular file under `target`, as absolute paths in lexical order; symlinks are skipped. */
export function walkFiles(
  target: string,
  { skip }: { skip?: (name: string) => boolean } = {},
): string[] {
  if (!existsSync(target)) return [];
  const stat = lstatSync(target);
  if (stat.isSymbolicLink()) return [];
  if (stat.isFile()) return [target];
  return readdirSync(target, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap((entry) =>
      skip?.(entry.name) ? [] : walkFiles(join(target, entry.name), { skip }),
    );
}

/** SHA-256 over `seed`, then each regular file's root-relative path and bytes, in the order given. */
export function digestFiles(
  root: string,
  files: readonly string[],
  { seed }: { seed?: string } = {},
): string {
  const hash = createHash("sha256");
  if (seed !== undefined) hash.update(seed).update("\0");
  for (const file of files) {
    if (!existsSync(file)) continue;
    const stat = lstatSync(file);
    if (!stat.isFile()) continue;
    hash
      .update(relative(root, file))
      .update("\0")
      .update(readFileSync(file))
      .update("\0");
  }
  return hash.digest("hex");
}
