import { readdirSync } from "node:fs";
import path from "node:path";

// Wrangler recompiles each glob for every discovered file. Only collapse the
// JS rules when the wildcard includes exactly the manifest's ESM files.
export function esmGlobs(bundleDir: string, globs: string[]) {
  const jsModules = new Set(globs.filter((name) => name.endsWith(".js")));
  if (jsModules.size <= 1) return globs;

  let matched = 0;
  for (const entry of readdirSync(bundleDir, {
    recursive: true,
    withFileTypes: true,
  })) {
    // Dependencies such as ical.js are directories containing nested chunks.
    if (entry.isDirectory() || !entry.name.endsWith(".js")) continue;
    const name = path.relative(
      bundleDir,
      path.join(entry.parentPath, entry.name),
    );
    if (!jsModules.has(name)) return globs;
    matched++;
  }
  if (matched !== jsModules.size) return globs;
  return [...globs.filter((name) => !jsModules.has(name)), "**/*.js"];
}
