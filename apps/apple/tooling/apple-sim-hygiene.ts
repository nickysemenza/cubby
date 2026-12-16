// Node builtins-only iOS Simulator hygiene helpers shared by `pnpm apple sim`
// and simulator E2E runs.
import { spawnSync } from "node:child_process";

const SIMRUNTIME_ROOT = "simruntime/Contents/Resources/RuntimeRoot/";

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function listOrphanedSimulatorDaemonPids(): number[] {
  if (process.platform !== "darwin") return [];
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,args="], {
    encoding: "utf8",
  });
  if (result.status !== 0 || !result.stdout) return [];
  const pids: number[] = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const args = match[3] ?? "";
    if (
      ppid === 1 &&
      args.includes(SIMRUNTIME_ROOT) &&
      !args.includes("launchd_sim") &&
      Number.isSafeInteger(pid) &&
      pid > 1
    ) {
      pids.push(pid);
    }
  }
  return pids;
}

/**
 * Reaps orphaned (`PPID=1`) iOS simulator daemons whose `launchd_sim` has
 * already exited (for example, dead Xcode Previews simulators whose `sharingd`
 * and `logd` spin indefinitely after shutdown).
 */
export function reapOrphanedSimulatorDaemons(): number {
  const pids = listOrphanedSimulatorDaemonPids();
  if (pids.length === 0) return 0;
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process exited or is owned by another user.
    }
  }
  sleepMs(500);
  for (const pid of listOrphanedSimulatorDaemonPids()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  process.stdout.write(
    `[apple] Reaped ${pids.length} orphaned iOS simulator daemon(s)\n`,
  );
  return pids.length;
}

/**
 * Applies `simslim` to a booted simulator when installed locally so unneeded
 * background iOS daemons stay disabled. Non-fatal if `simslim` is absent.
 */
export function slimSimulatorIfAvailable(udid: string): void {
  if (process.platform !== "darwin" || process.env.CI) return;
  const result = spawnSync("simslim", ["on", udid, "--no-reboot"], {
    stdio: "inherit",
  });
  if (result.error && "code" in result.error && result.error.code === "ENOENT")
    return;
  if (result.status !== 0) {
    process.stderr.write(
      `[apple] simslim exited ${result.status ?? 1} for ${udid}; continuing\n`,
    );
  }
}
