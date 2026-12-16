import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signalStatus, spawnToExit } from "cubby/tooling/run";
import { dropDatabase, withPostgresClient } from "../db/schema-template.ts";
import { validateTestAdminUrl } from "../test/test-service-config.ts";

async function dropRunDatabases(url: string, prefix: string) {
  await withPostgresClient(url, async (admin) => {
    // A killed command can leave CREATE DATABASE running on the server.
    // Wait for that run's admin sessions to exit before listing its databases.
    await admin.query(
      "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1 AND pid <> pg_backend_pid()",
      [prefix],
    );
    const { rows } = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
      [prefix],
    );
    const errors: unknown[] = [];
    for (const { datname } of rows) {
      try {
        await dropDatabase(admin, datname);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, "Test database cleanup failed");
  });
}

export async function runWithTestServices(
  command: readonly string[],
): Promise<number> {
  const [executable, ...args] = command;
  if (!executable || executable === "--down")
    throw new Error(
      "Usage: node tooling/dev-services/test-services.ts -- <command> [arguments]",
    );

  const external = process.env.CUBBY_TEST_DATABASE_URL;
  const run = randomBytes(12).toString("hex");
  const prefix = `cubby_test_${run}_`;
  const directory = await mkdtemp(join(tmpdir(), "cubby-test-"));
  const detached = process.platform !== "win32";
  let group: number | undefined;
  let interrupted: NodeJS.Signals | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let stop: (() => Promise<void>) | undefined;
  let url: string | undefined;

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
    if (external) {
      url = validateTestAdminUrl(external);
    } else {
      const { startPostgres } = await import("./postgres.ts");
      const postgres = await startPostgres(join(directory, "postgres"));
      stop = postgres.stop;
      url = validateTestAdminUrl(postgres.url);
    }
    if (!interrupted) {
      status = await spawnToExit(executable, args, {
        detached,
        stdio: "inherit",
        env: {
          ...process.env,
          CUBBY_TEST_DATABASE_URL: url,
          CUBBY_TEST_DIRECTORY: directory,
          CUBBY_TEST_RUN: run,
          PGAPPNAME: prefix,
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
      // dropping databases so it cannot keep creating or using them.
      if (detached || interrupted) signalChild("SIGKILL");
      if (external && url && group) await dropRunDatabases(url, prefix);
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
