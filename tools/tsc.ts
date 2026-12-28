#!/usr/bin/env node
// Local and CI checks share Vite+'s bundled tsrs and its declaration output contract.
// Keep checker counts bounded so parallel worktrees and CI runners stay within memory limits.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { joinMachineQueue } from "./lib/machine-queue.ts";

const vitePlusRequire = createRequire(
  import.meta.resolve("vite-plus/package.json"),
);
const compiler = join(
  dirname(vitePlusRequire.resolve("tsrs/package.json")),
  "bin/tsrs",
);

/** Policy-owning Node launcher; imported callers use the same checker count. */
export const typeChecker = fileURLToPath(import.meta.url);

if (process.argv[1] === typeChecker) {
  const args = process.argv.slice(2);
  const hasExplicitCheckers = args.some(
    (arg) => arg === "--checkers" || arg.startsWith("--checkers="),
  );
  // One native checker avoids duplicating the large generic type graph across
  // parallel worktrees and CI runners (measured -23% CPU, -538 MB RSS).
  const checkers = 1;
  // Listing files checks nothing.
  if (!args.includes("--listFilesOnly")) joinMachineQueue("checks");
  const result = spawnSync(
    process.execPath,
    // Build mode must remain the first argument.
    [
      compiler,
      ...args,
      ...(hasExplicitCheckers ? [] : ["--checkers", String(checkers)]),
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
