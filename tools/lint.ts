#!/usr/bin/env node
// Type-aware lint loads a type graph for the files it is given: all of
// apps/web peaks near 7 GB. Local runs lint the files changed from main; CI
// (and `--full`) lints everything.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { joinMachineQueue } from "./lib/machine-queue.ts";
import { captureSyncChecked } from "./lib/run.ts";
import { ROOT } from "./rust-fingerprint.ts";

const WEB = "apps/web/";
const LINTED = /\.[cm]?[jt]sx?$/u;
/** A change here can alter the result for files that did not change. */
const LINTS_EVERYTHING =
  /^(?:tools\/(?:oxlint\/|lint\.ts$|vite\/lint\.ts$)|vite\.config\.ts$|pnpm-(?:lock|workspace)\.yaml$|(?:.*\/)?(?:package|tsconfig[^/]*)\.json$)/u;

/** The changed files to lint in one scope, or `undefined` to lint all of it. */
export function lintTargets(
  scope: "web" | "other",
  changed: readonly string[],
): string[] | undefined {
  if (changed.some((file) => LINTS_EVERYTHING.test(file))) return undefined;
  return [...new Set(changed)].filter(
    (file) => LINTED.test(file) && file.startsWith(WEB) === (scope === "web"),
  );
}

const lines = (...args: string[]) =>
  captureSyncChecked("git", args, ROOT)
    .split("\0")
    .filter((line) => line !== "");

/** Files changed since main, committed or not, including untracked files. */
function changedFiles(): { all: string[]; present: Set<string> } | undefined {
  let base: string;
  try {
    base = captureSyncChecked(
      "git",
      ["merge-base", "HEAD", "origin/main"],
      ROOT,
    ).trim();
  } catch {
    // No origin/main to compare with, such as a shallow or renamed clone.
    return undefined;
  }
  const untracked = lines("ls-files", "-z", "--others", "--exclude-standard");
  const diff = ["diff", "-z", "--name-only", "--no-renames"];
  return {
    all: [...lines(...diff, base), ...untracked],
    present: new Set([
      ...lines(...diff, "--diff-filter=d", base),
      ...untracked,
    ]),
  };
}

function main(): number {
  const args = process.argv.slice(2);
  const full = args.includes("--full") || !!process.env.CI;
  const scope = args.find((arg) => arg !== "--full");
  if (scope !== "web" && scope !== "other")
    throw new Error("Usage: lint.ts web|other [--full]");
  const changed = full ? undefined : changedFiles();
  const targets =
    changed &&
    lintTargets(scope, changed.all)?.filter((file) =>
      changed.present.has(file),
    );
  if (targets?.length === 0) {
    console.log(`[lint] No ${scope} files changed from main`);
    return 0;
  }
  console.log(
    targets
      ? `[lint] ${targets.length} ${scope} file(s) changed from main; CI lints everything`
      : `[lint] All ${scope} files`,
  );
  joinMachineQueue("checks");
  const everything =
    scope === "web" ? ["apps/web"] : ["--ignore-pattern=apps/web/**", "."];
  const { error, status } = spawnSync(
    join(ROOT, "node_modules/.bin/vp"),
    // Two threads keep oxlint from starving other worktrees and CI's Node runner.
    [
      "lint",
      "--threads=2",
      ...(targets
        ? ["--no-error-on-unmatched-pattern", "--", ...targets]
        : everything),
    ],
    {
      cwd: ROOT,
      stdio: "inherit",
      // `oxlint` spawns `tsrs --lint headless` without forwarding `--threads`,
      // so Rayon defaults to every CPU core and duplicates the type graph.
      env: {
        ...process.env,
        RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS || "2",
      },
    },
  );
  if (error) throw error;
  return status ?? 1;
}

if (import.meta.main) process.exitCode = main();
