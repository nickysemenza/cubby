import { spawnSync } from "node:child_process";
import { openSync } from "node:fs";
import { signalStatus } from "./run.ts";

const marker = "CUBBY_QUEUE_CHECKS";
const path = "/tmp/cubby-checks.lock";

/**
 * Wait until this process is the only lint, type-check or Worker build on the
 * Mac, then keep the place until it exits. Parallel worktrees otherwise stack
 * these short, multi-gigabyte jobs. The kernel owns the lock through the open
 * descriptor, so a killed holder never blocks the next one. Children inherit
 * the place through the environment, so nested jobs do not wait on their own
 * parent.
 */
export function joinCheckQueue(): void {
  if (process.env.CI || process.platform !== "darwin" || process.env[marker])
    return;
  const descriptor = openSync(path, "a");
  // Perl's `flock` locks the inherited open file, which stays locked after it
  // exits. macOS `lockf` can do this too, but uses a full core while it waits.
  // It gets no output pipe: a cancelled task leaves it waiting, and the task
  // runner would wait with it.
  const lock = (mode: "LOCK_EX" | "LOCK_EX | LOCK_NB") => {
    const { error, signal, status } = spawnSync(
      "/usr/bin/perl",
      [
        "-MFcntl=:flock",
        "-e",
        `open(my $file, ">>&=", 3) or die; exit(flock($file, ${mode}) ? 0 : $!{EWOULDBLOCK} ? 75 : 1)`,
      ],
      { stdio: ["ignore", "ignore", "ignore", descriptor] },
    );
    if (error) throw error;
    if (signal) process.exit(signalStatus(signal));
    // EX_TEMPFAIL: another process holds the lock.
    if (status !== 0 && !(status === 75 && mode === "LOCK_EX | LOCK_NB"))
      throw new Error(`Could not lock ${path} (flock exited ${status})`);
    return status === 0;
  };
  if (!lock("LOCK_EX | LOCK_NB")) {
    console.error(
      `[queue] Another job on this Mac holds the checks queue; waiting (${path})`,
    );
    const started = performance.now();
    lock("LOCK_EX");
    console.error(
      `[queue] Waited ${((performance.now() - started) / 1000).toFixed(1)}s for the checks queue`,
    );
  }
  process.env[marker] = "1";
}
