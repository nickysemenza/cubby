import { spawnSync } from "node:child_process";
import { openSync } from "node:fs";

/** `checks` holds one short, memory-heavy job; `tests` holds one long run. */
type MachineQueue = "checks" | "tests";

/**
 * Wait until this process is the only one on the Mac in `queue`, then keep the
 * place until it exits. Parallel worktrees otherwise stack multi-gigabyte
 * jobs. The kernel owns the lock through the open descriptor, so a killed
 * holder never blocks the next one. Children inherit the place through the
 * environment, so nested jobs do not wait on their own parent.
 */
export function joinMachineQueue(queue: MachineQueue): void {
  const marker = `CUBBY_QUEUE_${queue.toUpperCase()}`;
  if (process.env.CI || process.platform !== "darwin" || process.env[marker])
    return;
  const path = `/tmp/cubby-${queue}.lock`;
  const descriptor = openSync(path, "a");
  // `lockf` locks the inherited open file, which stays locked after it exits.
  const lock = (...options: string[]) => {
    const { error, signal, status } = spawnSync(
      "/usr/bin/lockf",
      ["-s", ...options, "3"],
      { stdio: ["ignore", "inherit", "inherit", descriptor] },
    );
    if (error) throw error;
    if (signal) process.kill(process.pid, signal);
    return status === 0;
  };
  if (!lock("-t", "0")) {
    console.error(
      `[queue] Another job on this Mac holds the ${queue} queue; waiting (${path})`,
    );
    const started = performance.now();
    if (!lock()) throw new Error(`Could not lock ${path}`);
    console.error(
      `[queue] Waited ${((performance.now() - started) / 1000).toFixed(1)}s for the ${queue} queue`,
    );
  }
  process.env[marker] = "1";
}
