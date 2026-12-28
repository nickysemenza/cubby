import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { joinMachineQueue } from "cubby/tooling/machine-queue";
import { signalStatus, spawnToExit } from "cubby/tooling/run";
import { startTemporaryPostgres } from "./postgres.ts";

async function runWithTestServices(
  command: readonly string[],
): Promise<number> {
  const [executable, ...args] = command;
  if (!executable || executable === "--down")
    throw new Error(
      "Usage: node tooling/dev-services/test-services.ts -- <command> [arguments]",
    );

  // Live model evaluations run for a long time and mostly wait on providers.
  if (!args.some((arg) => /(?:^|=)live-eval$/u.test(arg)))
    joinMachineQueue("tests");
  const run = randomBytes(12).toString("hex");
  const directory = await mkdtemp(join(tmpdir(), "cubby-test-"));
  const detached = process.platform !== "win32";
  let group: number | undefined;
  let interrupted: NodeJS.Signals | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let stop: (() => Promise<void>) | undefined;

  function signalChild(signal: NodeJS.Signals) {
    if (!group) return;
    try {
      process.kill(detached ? -group : group, signal);
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ESRCH"
      ))
        throw error;
    }
  }

  function interrupt(signal: NodeJS.Signals) {
    if (interrupted) return;
    interrupted = signal;
    signalChild(signal);
    killTimer = setTimeout(() => signalChild("SIGKILL"), 5_000);
    killTimer.unref();
  }

  const onInt = () => interrupt("SIGINT");
  const onTerm = () => interrupt("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  let status = 1;
  try {
    const postgres = await startTemporaryPostgres(join(directory, "postgres"));
    stop = postgres.stop;
    if (!interrupted) {
      status = await spawnToExit(executable, args, {
        detached,
        stdio: "inherit",
        env: {
          ...process.env,
          CUBBY_TEST_DATABASE_URL: postgres.url,
          CUBBY_TEST_DIRECTORY: directory,
          CUBBY_TEST_RUN: run,
          ...(postgres.preMigratedTemplate
            ? { CUBBY_TEST_PREMIGRATED_TEMPLATE: postgres.preMigratedTemplate }
            : {}),
        },
        onSpawn: (child) => {
          group = child.pid;
        },
      });
    }
  } finally {
    if (killTimer) clearTimeout(killTimer);
    try {
      // A test subprocess can outlive its leader. Stop the group before
      // shutting down its database.
      if (detached || interrupted) signalChild("SIGKILL");
    } finally {
      try {
        await stop?.();
      } finally {
        try {
          await rm(directory, { recursive: true, force: true });
        } finally {
          process.off("SIGINT", onInt);
          process.off("SIGTERM", onTerm);
        }
      }
    }
  }
  return interrupted ? signalStatus(interrupted) : status;
}

if (import.meta.main) {
  const [first, ...rest] = process.argv.slice(2);
  try {
    process.exitCode = await runWithTestServices(
      first === "--" ? rest : process.argv.slice(2),
    );
  } catch (error) {
    console.error("[test-services]", error);
    process.exitCode = 1;
  }
}
