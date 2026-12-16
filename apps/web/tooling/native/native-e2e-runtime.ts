import type { ChildProcess } from "node:child_process";
import {
  assertSimulatorAdminUrl,
  assertSimulatorDatabaseName,
  DEV_DB_PORT,
  LOCAL_ADMIN_URL,
} from "./sim-db-guard.ts";
import { startPostgres } from "../dev-services/postgres.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { request } from "@playwright/test";
import { runOrThrow, signalStatus } from "cubby/tooling/run";
import { z } from "zod";
import { buildWebWorker } from "../workerd/build-cf";
import { localTestEnvironment } from "../e2e/e2e-process-env";
import { migrateLocal } from "../db/local-database";
import { openWorkerdRuntime } from "../workerd/workerd-runtime";
import { sharedDeviceCommand } from "./shared-device-command";

export const webRoot = path.resolve(import.meta.dirname, "../..");
export const repoRoot = path.resolve(webRoot, "../..");

export function createNativeE2ERun(
  lane: string,
  profile: "offline" | "native-import",
) {
  const simulator = profile === "offline";
  const nonce = randomBytes(8).toString("hex");
  const databaseName = `cubby_sim_${nonce}`;
  const databaseURL = new URL(databaseName, LOCAL_ADMIN_URL).href;
  const artifacts = path.join(repoRoot, "artifacts", lane, databaseName);
  mkdirSync(artifacts, { recursive: true });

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
  const activeChildren = new Set<ChildProcess>();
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
    return openWorkerdRuntime(
      {
        profile,
        database: {
          lease: async () => {
            await using cleanup = new AsyncDisposableStack();
            const directory = await mkdtemp(
              path.join(tmpdir(), "cubby-native-"),
            );
            cleanup.defer(() =>
              rm(directory, { recursive: true, force: true }),
            );
            const pg = await startPostgres(directory, Number(DEV_DB_PORT));
            cleanup.defer(pg.stop);
            assertSimulatorDatabaseName(databaseName);
            await migrateLocal(
              assertSimulatorAdminUrl(pg.url).href,
              databaseName,
            );
            await options.seedDatabase?.(databaseURL);
            options.phase("worker-startup");
            const owned = cleanup.move();
            return {
              name: databaseName,
              databaseUrl: databaseURL,
              close: () => owned.disposeAsync(),
            };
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
