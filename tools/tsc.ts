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

function stripJsonc(source: string): string {
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      if (i + 1 >= text.length)
        throw new SyntaxError("Unterminated block comment");
      i++;
      out += " ";
    } else {
      out += ch;
    }
  }
  // Strip trailing commas outside string literals.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/u.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

const NON_PROJECT_FLAGS = new Set([
  "-b",
  "--build",
  "-v",
  "--version",
  "-h",
  "--help",
  "--all",
  "--init",
  "--showconfig",
]);

/** Reject `-p <solution>` (or implicit cwd solution) runs that would check zero files. */
function assertNotSolutionConfig(args: readonly string[]): void {
  if (args.some((arg) => NON_PROJECT_FLAGS.has(arg.toLowerCase()))) return;
  let projectArg: string | undefined;
  let hasPositionalFile = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (lower === "-p" || lower === "--project") {
      projectArg = args[i + 1];
      i++;
      continue;
    }
    if (lower.startsWith("--project=")) {
      projectArg = arg.slice("--project=".length);
      continue;
    }
    if (!arg.startsWith("-") && /\.[cm]?tsx?$/iu.test(arg)) {
      hasPositionalFile = true;
    }
  }
  if (!projectArg && hasPositionalFile) return;
  const target = projectArg ?? ".";
  const configPath = target.toLowerCase().endsWith(".json")
    ? resolve(target)
    : resolve(target, "tsconfig.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(readFileSync(configPath, "utf8")));
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const config = parsed as {
    files?: unknown;
    include?: unknown;
    references?: unknown;
  };
  const hasNoInclude =
    config.include === undefined ||
    (Array.isArray(config.include) && config.include.length === 0);
  if (
    !Array.isArray(config.files) ||
    config.files.length !== 0 ||
    !hasNoInclude ||
    !Array.isArray(config.references) ||
    config.references.length === 0
  ) {
    return;
  }
  const refs: string[] = [];
  for (const entry of config.references) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.path !== "string" ||
      !entry.path
    ) {
      return;
    }
    refs.push(entry.path);
  }
  console.error(
    `[tsc] ${projectArg ?? "tsconfig.json"} is a solution tsconfig (files: [], references: ${refs.join(", ")}); running -p without -b checks zero files. Pass one of the referenced configs with -p or run the package's typecheck script.`,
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
