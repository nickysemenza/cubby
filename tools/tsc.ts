#!/usr/bin/env node
// Local and CI checks share Vite+'s bundled tsrs and its declaration output contract.
// Keep checker counts bounded so parallel worktrees and CI runners stay within memory limits.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { joinMachineQueue } from "./lib/machine-queue.ts";

const vitePlusRequire = createRequire(
  import.meta.resolve("vite-plus/package.json"),
);
const compiler = join(
  dirname(vitePlusRequire.resolve("tsrs/package.json")),
  "bin/tsrs",
);

function parseJsonc(source: string): unknown {
  const stripped = source
    .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
    .replaceAll(/(^|[^:\\])\/\/.*$/gmu, "$1")
    .replaceAll(/,(\s*[}\]])/gu, "$1");
  return JSON.parse(stripped);
}

/** Reject `-p <solution>` runs that would silently check zero files. */
function assertNotSolutionConfig(args: readonly string[]): void {
  if (args.includes("-b") || args.includes("--build")) return;
  let projectArg: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-p" || arg === "--project") {
      projectArg = args[i + 1];
      break;
    }
    if (arg.startsWith("--project=")) {
      projectArg = arg.slice("--project=".length);
      break;
    }
  }
  if (!projectArg) return;
  const configPath = projectArg.endsWith(".json")
    ? resolve(projectArg)
    : resolve(projectArg, "tsconfig.json");
  let parsed: unknown;
  try {
    parsed = parseJsonc(readFileSync(configPath, "utf8"));
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const config = parsed as {
    files?: unknown;
    include?: unknown;
    references?: Array<{ path?: unknown }>;
  };
  if (
    !Array.isArray(config.files) ||
    config.files.length !== 0 ||
    config.include !== undefined ||
    !Array.isArray(config.references) ||
    config.references.length === 0
  ) {
    return;
  }
  const refs = config.references
    .map((entry) => (typeof entry.path === "string" ? entry.path : ""))
    .filter(Boolean)
    .join(", ");
  console.error(
    `[tsc] ${projectArg} is a solution tsconfig (files: [], references: ${refs}); running -p without -b checks zero files. Pass one of the referenced configs with -p or run the package's typecheck script.`,
  );
  process.exit(1);
}

/** Policy-owning Node launcher; imported callers use the same checker count. */
export const typeChecker = fileURLToPath(import.meta.url);

if (process.argv[1] === typeChecker) {
  const args = process.argv.slice(2);
  assertNotSolutionConfig(args);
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
