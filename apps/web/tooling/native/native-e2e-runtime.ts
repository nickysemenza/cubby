import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { request } from "@playwright/test";
import { runOrThrow, signalStatus } from "cubby/tooling/run";
import { z } from "zod";
import { buildWebWorker } from "../workerd/build-cf";
import { localTestEnvironment } from "../e2e/e2e-process-env";
import { leaseNamedDatabase } from "../test/test-database-lease";
import { openWorkerdRuntime } from "../workerd/workerd-runtime";
import { sharedDeviceCommand } from "cubby/tooling/shared-device-command";

export const webRoot = path.resolve(import.meta.dirname, "../..");
export const repoRoot = path.resolve(webRoot, "../..");

const adminURL = "postgresql://postgres:password@localhost:55432/postgres";

export function createNativeE2ERun(
  lane: string,
  profile: "offline" | "native-import",
) {
  const simulator = profile === "offline";
  const nonce = randomBytes(8).toString("hex");
  const databaseName = `cubby_sim_${nonce}`;
  const databaseURL = new URL(databaseName, adminURL).href;
  const artifacts = path.join(repoRoot, "artifacts", lane, databaseName);
  mkdirSync(artifacts, { recursive: true });

  // Local Postgres bootstrap checks the caller's environment.
  const bootstrapEnvironment = { ...process.env };
  process.env.DATABASE_URL = databaseURL;
  if (simulator) {
    for (const [key, value] of Object.entries(
      localTestEnvironment({
        R2_PUBLIC_URL: "http://127.0.0.1:9",
        BETTER_AUTH_SECRET: "cubby-sim-local-secret",
      }),
    ))
      process.env[key] ??= value;
  } else {
    process.env.BETTER_AUTH_SECRET = "cubby-sim-local-secret";
  }

  const interruption = new AbortController();
  const activeChildren = new Set<ReturnType<typeof spawn>>();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      // A second signal can break a hung cleanup.
      if (interruption.signal.aborted) process.exit(signalStatus(signal));
      interruption.abort(new Error(`${lane} interrupted by ${signal}`));
      for (const child of activeChildren) child.kill("SIGTERM");
    });
  }

  async function run(
    program: string,
    args: string[],
    options: {
      env?: NodeJS.ProcessEnv;
      stdoutFile?: string;
      allowInterrupted?: boolean;
    } = {},
  ): Promise<void> {
    const { env = process.env, stdoutFile, allowInterrupted } = options;
    if (!allowInterrupted) interruption.signal.throwIfAborted();
    const routed = simulator
      ? sharedDeviceCommand(program, args, env)
      : { command: program, args };
    if (!routed) return;
    const { command, args: commandArgs } = routed;
    appendFileSync(
      path.join(artifacts, "commands.log"),
      `${command} ${commandArgs.join(" ")}\n`,
    );
    await runOrThrow(command, commandArgs, {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      onSpawn: (child) => {
        activeChildren.add(child);
        child.stdout?.on("data", (chunk: Buffer) => {
          appendFileSync(path.join(artifacts, "runner.log"), chunk);
          if (stdoutFile) appendFileSync(stdoutFile, chunk);
          else process.stdout.write(chunk);
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          appendFileSync(path.join(artifacts, "runner.log"), chunk);
          process.stderr.write(chunk);
        });
      },
      onClose: (child) => {
        activeChildren.delete(child);
      },
    });
    if (!allowInterrupted) interruption.signal.throwIfAborted();
  }

  async function startRuntime(options: {
    memberName: string;
    phase: (name: "web-build" | "database" | "worker-startup") => void;
    seedDatabase?: (databaseUrl: string) => Promise<void>;
  }) {
    options.phase("web-build");
    await buildWebWorker();
    interruption.signal.throwIfAborted();
    options.phase("database");
    if (process.env.CUBBY_SIM_DB_EXTERNAL !== "1")
      await run("node", ["apps/web/tooling/dev-services/dev-db.ts", "up"], {
        env: bootstrapEnvironment,
      });
    return openWorkerdRuntime(
      {
        profile,
        database: {
          lease: async () => {
            const { lease } = await leaseNamedDatabase(
              {
                adminUrl: adminURL,
                name: databaseName,
                retention: "drop",
                onCreated: () => {
                  const watchdog = spawn(
                    process.execPath,
                    [
                      path.join(webRoot, "tooling/e2e/e2e-db-watchdog.mjs"),
                      adminURL,
                      databaseName,
                      String(process.pid),
                      path.join(artifacts, "watchdog.log"),
                    ],
                    { cwd: webRoot, detached: true, stdio: "ignore" },
                  );
                  if (!watchdog.pid)
                    throw new Error(
                      "Could not start disposable database watchdog",
                    );
                  watchdog.unref();
                },
              },
              async ({ databaseUrl }) => options.seedDatabase?.(databaseUrl),
            );
            options.phase("worker-startup");
            return lease;
          },
        },
        objectStorage: {},
      },
      async ({ origin, objectStorageUrl }) => {
        interruption.signal.throwIfAborted();
        if (!objectStorageUrl)
          throw new Error("Native runtime is missing object storage");
        const context = await request.newContext({
          baseURL: origin,
          extraHTTPHeaders: { Origin: origin },
        });
        try {
          const response = await context.post("/api/auth/sign-up/email", {
            data: {
              email: "sim@cubby.localhost",
              password: "cubby-sim-local-only",
              name: options.memberName,
            },
          });
          if (!response.ok())
            throw new Error(
              `Synthetic signup failed: ${response.status()} ${await response.text()}`,
            );
          const { user } = z
            .object({ user: z.object({ id: z.string().min(1) }) })
            .parse(await response.json());
          return { url: new URL(origin), userId: user.id, objectStorageUrl };
        } finally {
          await context.dispose();
        }
      },
    );
  }

  return {
    nonce,
    databaseName,
    databaseURL,
    artifacts,
    signal: interruption.signal,
    run,
    startRuntime,
  };
}
