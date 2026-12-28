import {
  processIdentity,
  processStatus,
} from "../dev-services/process-identity.ts";
import {
  devSessionSchema as sessionSchema,
  type DevSession as Session,
} from "./state";
import { execFileSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  renameSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Effect as EffectNamespace } from "effect";
import { lockCheckout } from "../../../../tools/ensure.ts";
import { pollUntil, retryWithBackoff } from "../../src/lib/retry.ts";
import {
  groupIsAlive,
  runOrThrow,
  signalStatus,
  spawnToExit,
  type SpawnToExitOptions,
} from "cubby/tooling/run";

import { z } from "zod";
import {
  devProcessEnvironment,
  resolveDevProfile,
  type DevProfile,
} from "../dev-services/dev-profile.ts";

const root = path.resolve(import.meta.dirname, "../../../..");
interface DiagnosticChecks {
  session: boolean;
  process: boolean;
  ready: boolean;
  diagnostic?: string;
  tools: Record<string, boolean>;
  database?: boolean | string;
}

function sessionPath(profile: DevProfile): string {
  return path.join(profile.stateDir, "session.json");
}
function readSession(profile: DevProfile): Session | undefined {
  if (!existsSync(sessionPath(profile))) return undefined;
  const session = sessionSchema.parse(
    JSON.parse(readFileSync(sessionPath(profile), "utf8")),
  );
  if (
    session.id !== profile.id ||
    session.database !== profile.name ||
    session.stateDir !== profile.stateDir
  )
    throw new Error("Refusing session manifest for another checkout/database");
  if (!/^http:\/\/localhost:\d+$/u.test(session.origin))
    throw new Error("Refusing non-local session origin");
  return session;
}
function alive(session: Session): boolean {
  return ownedProcessAlive(session.supervisorPid, session.supervisorIdentity);
}
function ownedProcessAlive(pid: number, identity: string | undefined): boolean {
  const status = processStatus(pid, identity);
  if (status === "unknown")
    throw new Error(
      `PID ${pid} ownership unknown; stop that process (kill ${pid}), then run pnpm dev down before retrying. Persistent data retained`,
    );
  return status === "alive";
}
function writeSession(profile: DevProfile, session: Session): void {
  const destination = sessionPath(profile);
  writeFileSync(`${destination}.tmp`, `${JSON.stringify(session, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(`${destination}.tmp`, destination);
}
async function freePort(
  port: number,
  strict: boolean,
  reserved?: number,
): Promise<number> {
  for (let candidate = port; candidate <= 65535; candidate++) {
    if (candidate === reserved) {
      if (strict) throw new Error("Worker and inspector ports must differ");
      continue;
    }
    const available = (
      await Promise.all(
        ["127.0.0.1", "::1"].map(
          (host) =>
            new Promise<boolean>((resolve) => {
              const server = net.createServer();
              server.once("error", (error: NodeJS.ErrnoException) =>
                resolve(error.code === "EADDRNOTAVAIL"),
              );
              server.listen(candidate, host, () =>
                server.close(() => resolve(true)),
              );
            }),
        ),
      )
    ).every(Boolean);
    if (available) return candidate;
    if (strict)
      throw new Error(`Port ${port} is occupied; choose another explicit port`);
  }
  throw new Error("No local port available");
}
function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  try {
    if (pid) process.kill(-pid, signal);
  } catch {
    /* Already exited. */
  }
}
function installEnvironment(profile: DevProfile): void {
  const safe = devProcessEnvironment(profile);
  for (const key of Object.keys(process.env))
    if (!(key in safe)) delete process.env[key];
  Object.assign(process.env, safe);
}
/** The core corpus seeds inside the dev Worker (tooling/dev/seed-core.ts). */
async function seedCore(origin: string, signal?: AbortSignal): Promise<void> {
  const response = await fetch(`${origin}/__dev/seed`, {
    method: "POST",
    signal,
  });
  if (!response.ok)
    throw new Error(
      `Core fixture seeding failed (${response.status}): ${await response.text()}`,
    );
  console.log(
    `[dev-db] Core fixtures seeded in ${z.object({ ms: z.number() }).parse(await response.json()).ms} ms`,
  );
}

async function workerHealthy(profile: DevProfile): Promise<true> {
  const response = await fetch(`${profile.origin}/__dev/health`, {
    signal: AbortSignal.timeout(3_000),
  });
  const body = z
    .object({ devId: z.string(), database: z.string() })
    .parse(await response.json());
  if (
    !response.ok ||
    body.devId !== profile.id ||
    body.database !== profile.name
  )
    throw new Error("Worker health identity mismatch");
  return true;
}
async function readiness(session: Session) {
  const response = await fetch(`${session.origin}/__dev/ready`, {
    signal: AbortSignal.timeout(3_000),
  });
  const body = z
    .object({ devId: z.string(), database: z.string(), ready: z.boolean() })
    .passthrough()
    .parse(await response.json());
  if (body.devId !== session.id || body.database !== session.database)
    throw new Error("Runtime identity differs from session manifest");
  if (!response.ok || !body.ready)
    throw new Error(`Runtime is not ready (${response.status})`);
  return body;
}
/** Wait up to `timeoutMs` for `isAlive` to turn false; the caller re-checks and decides. */
const untilGone = (isAlive: () => boolean, timeoutMs: number) =>
  pollUntil(() => (isAlive() ? undefined : true), {
    label: "process exit",
    timeoutMs,
    intervalMs: 25,
  }).catch(() => undefined);

async function stop(profile: DevProfile, existing?: Session): Promise<void> {
  const session = existing ?? readSession(profile);
  if (!session) return;
  const runtimeAlive = () =>
    !!session.runtimePid &&
    ownedProcessAlive(session.runtimePid, session.runtimeIdentity);
  // Verify both owners before signalling either or changing persistent state.
  const supervisorRunning = alive(session);
  let runtimeRunning = runtimeAlive();
  if (supervisorRunning) {
    process.kill(session.supervisorPid, "SIGTERM");
    await untilGone(() => alive(session), 5000);
    if (alive(session))
      throw new Error(
        "Development supervisor did not stop; persistent data retained",
      );
    runtimeRunning = runtimeAlive();
  }
  if (runtimeRunning && session.runtimePid) {
    process.kill(-session.runtimePid, "SIGTERM");
    await untilGone(runtimeAlive, 5000);
    if (runtimeAlive()) {
      process.kill(-session.runtimePid, "SIGKILL");
      await untilGone(runtimeAlive, 2000);
    }
    if (runtimeAlive())
      throw new Error("Owned runtime did not stop; persistent data retained");
  }
  if (session.readiness !== "stopped") {
    session.readiness = "stopped";
    writeSession(profile, session);
  }
}
const links = (profile: DevProfile) => ({
  origin: profile.origin,
  explorerURL: `${profile.origin}/cdn-cgi/local/explorer`,
  inspectorURL: `http://localhost:${profile.inspectorPort}`,
});
function printLinks(session: Session, profile: DevProfile): void {
  console.log(
    `[dev] ${session.profile}: ${session.origin}\n[dev] Login: ${session.origin}/__dev/login\n[dev] Explorer: ${session.explorerURL}\n[dev] Inspector: ${session.inspectorURL}\n[dev] Postgres: ${new URL(profile.databaseUrl).host}/${session.database}\n[dev] Discovery: ${session.stateDir}/session.json`,
  );
}

async function start(profile: DevProfile, preview: boolean): Promise<void> {
  if (preview && profile.profile === "integrations")
    throw new Error(
      "Integration peers run under Vite HMR; use pnpm dev integrations. Built preview currently supports the offline profile.",
    );
  const previous = readSession(profile);
  const mode = preview ? "preview" : "development";
  if (previous && alive(previous)) {
    if (previous.profile !== profile.profile)
      throw new Error(
        "Stop the current development session before changing profiles",
      );
    if (previous.mode !== mode)
      throw new Error(
        "Stop the current development session before changing between HMR and built preview",
      );
    await readiness(previous);
    printLinks(previous, profile);
    return;
  }
  if (previous) await stop(profile, previous);
  const [{ Cause, Effect, Exit }, { startPostgres }, port] = await Promise.all([
    import("effect"),
    import("../dev-services/postgres.ts"),
    freePort(
      profile.port,
      !!process.env.PORT,
      process.env.CUBBY_DEV_INSPECTOR_PORT ? profile.inspectorPort : undefined,
    ),
  ]);
  const inspectorPort = await freePort(
    profile.inspectorPort,
    !!process.env.CUBBY_DEV_INSPECTOR_PORT,
    port,
  );
  const selectedEnvironment = { ...process.env };
  for (const key of ["APP_ORIGIN", "BETTER_AUTH_URL", "R2_PUBLIC_URL"])
    Reflect.deleteProperty(selectedEnvironment, key);
  const profileForPorts = (port: number, inspectorPort: number) =>
    resolveDevProfile(root, {
      ...selectedEnvironment,
      PORT: String(port),
      CUBBY_DEV_INSPECTOR_PORT: String(inspectorPort),
    });
  if (port !== profile.port || inspectorPort !== profile.inspectorPort)
    profile = profileForPorts(port, inspectorPort);
  mkdirSync(profile.stateDir, { recursive: true });
  const session: Session = {
    schemaVersion: 1,
    id: profile.id,
    profile: profile.profile,
    mode,
    ...links(profile),
    database: profile.name,
    stateDir: profile.stateDir,
    supervisorPid: process.pid,
    supervisorIdentity: processIdentity(process.pid),
    startedAt: new Date().toISOString(),
    readiness: "starting",
    phases: {},
  };
  writeSession(profile, session);
  /**
   * A child leading its own process group, owned by the enclosing scope.
   * `exited` settles when the leader exits, even while a descendant holds its
   * output pipes; `closed` settles once that output has drained. Closing the
   * scope (success, failure or a SIGINT/SIGTERM interrupt) SIGTERMs the group,
   * leader gone or not, and SIGKILLs whatever remains after 3 s.
   */
  const ownedChild = (
    command: string,
    args: readonly string[],
    options: SpawnToExitOptions,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let child!: ChildProcess;
        const closed = spawnToExit(command, args, {
          ...options,
          detached: true,
          onSpawn: (spawned) => {
            child = spawned;
            options.onSpawn?.(spawned);
          },
        });
        // A failed spawn emits no "exit"; `closed` carries its rejection.
        const exited = Promise.race([
          closed,
          new Promise<number>((resolve) =>
            child.once("exit", (code, signal) =>
              resolve(code ?? signalStatus(signal)),
            ),
          ),
        ]);
        return { pid: child.pid, exited, closed };
      }),
      ({ pid }) =>
        Effect.promise(async () => {
          if (!pid) return;
          signalGroup(pid, "SIGTERM");
          await untilGone(() => groupIsAlive(pid), 3_000);
          signalGroup(pid, "SIGKILL");
        }),
    );
  const phase = <R>(
    name: string,
    operation: EffectNamespace.Effect<unknown, never, R>,
  ) =>
    Effect.gen(function* () {
      const started = performance.now();
      yield* operation;
      session.phases[name] = Math.round(performance.now() - started);
      writeSession(profile, session);
    });
  const step = (
    command: string,
    args: string[],
    env = devProcessEnvironment(profile),
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { exited } = yield* ownedChild(command, args, {
          cwd: profile.repoRoot,
          env,
          stdio: "inherit",
        });
        const status = yield* Effect.promise(() => exited);
        if (status !== 0)
          throw new Error(`${command} ${args[0]} exited ${status}`);
      }),
    );
  /** One runtime launch through its exit; true when a startup port collision needs another. */
  const launch = (attempt: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        let logs = "";
        const runtime = yield* ownedChild(
          "vp",
          [
            preview ? "preview" : "dev",
            "--port",
            String(profile.port),
            "--strictPort",
          ],
          {
            cwd: profile.webRoot,
            // The runtime's lifecycle plugin exits if this supervisor dies.
            env: {
              ...devProcessEnvironment(profile),
              CUBBY_DEV_SUPERVISOR_PID: String(process.pid),
              CUBBY_VITE_ENSURED: "1",
              // Uncapped, Vite's heap grows past 2.4 GB. About 1.4 GB still
              // serves the main pages, and 768 MB crashes.
              ...(preview
                ? {}
                : {
                    NODE_OPTIONS:
                      `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=1800 --max-semi-space-size=8`.trim(),
                  }),
            },
            stdio: ["ignore", "pipe", "pipe"],
            onSpawn: (child) => {
              for (const stream of [child.stdout, child.stderr])
                stream?.on("data", (chunk) => {
                  const text = String(chunk);
                  logs = (logs + text).slice(-64_000);
                  process.stdout.write(text);
                  writeFileSync(
                    path.join(profile.stateDir, "runtime.log"),
                    logs,
                    { mode: 0o600 },
                  );
                });
            },
          },
        );
        const { pid } = runtime;
        session.runtimePid = pid;
        session.runtimeIdentity = pid ? processIdentity(pid) : undefined;
        writeSession(profile, session);
        const exited = Effect.promise(() => runtime.exited);
        const ready = yield* Effect.raceFirst(
          Effect.gen(function* () {
            yield* phase(
              "runtime",
              Effect.promise((signal) =>
                pollUntil(() => workerHealthy(profile), {
                  label: "Worker health",
                  timeoutMs: 180_000,
                  intervalMs: 25,
                  retryOnError: true,
                  signal,
                }),
              ),
            );
            yield* phase(
              "fixtures",
              Effect.promise((signal) => seedCore(profile.origin, signal)),
            );
            yield* phase(
              "readiness",
              Effect.promise((signal) =>
                retryWithBackoff(() => readiness(session), {
                  delayFor: ({ ok }, attempt) => {
                    if (ok || attempt >= 13) return null;
                    if (attempt === 0) return 50;
                    if (attempt < 5) return 100;
                    return 500;
                  },
                  signal,
                }),
              ),
            );
            return true;
          }),
          exited.pipe(Effect.as(false)),
        );
        if (!ready) {
          // A failed Vite can leave children holding ports and its output
          // pipes; reap this launch so the log below is complete.
          signalGroup(pid, "SIGKILL");
          yield* Effect.promise(() => runtime.closed);
          // Port probes cannot reserve a later bind. Retry only startup address collisions.
          if (
            attempt >= 3 ||
            !/EADDRINUSE|Port \d+ is already in use/u.test(logs)
          )
            throw new Error("Worker exited before readiness");
          return true;
        }
        session.readiness = "ready";
        writeSession(profile, session);
        printLinks(session, profile);
        console.log(
          `[dev] Startup phases (ms): ${JSON.stringify(session.phases)}`,
        );
        const status = yield* exited;
        if (status !== 0)
          throw new Error(
            `Worker exited ${status}; see ${profile.stateDir}/runtime.log`,
          );
        return false;
      }),
    );
  const supervise = Effect.gen(function* () {
    const database = Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startPostgres(
            path.join(profile.stateDir, ".postgres"),
            Number(new URL(profile.databaseUrl).port),
          ),
        ),
        (server) => Effect.promise(() => server.stop()),
      );
      const { migrateDev } = yield* Effect.promise(
        () => import("../db/local-database.ts"),
      );
      yield* Effect.promise(() => migrateDev(server.url, profile));
    });
    // build-cf depends on the generated web artifacts, so a preview builds in
    // place of the HMR preparation step. Neither reads the database.
    //
    // The build-cf task restores an unchanged build from this checkout's task
    // cache, keyed on the checkout identity. Vars resolve from the runtime
    // environment; the output holds only the fixed local Hyperdrive fallback
    // (the checkout's database URL and its fixed development password), so it
    // stays local. The runtime origin is per port: leave it out of the build's
    // environment and key so one build serves any port, collision retries
    // included. A build clears the shared output first, so previews in one
    // checkout take turns.
    const { R2_PUBLIC_URL: _runtimeOrigin, ...buildEnvironment } =
      devProcessEnvironment(profile);
    const prepare = preview
      ? phase(
          "build",
          Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.promise(lockCheckout),
                (release) => Effect.promise(() => release()),
              );
              yield* step("vp", ["run", "--remote-cache", "off", "build-cf"], {
                ...buildEnvironment,
                CUBBY_DEV_PREVIEW_BUILD: "true",
              });
            }),
          ),
        )
      : phase("prepare", step(process.execPath, ["tools/ensure.ts", "web"]));
    yield* Effect.all([phase("database", database), prepare], {
      concurrency: "unbounded",
    });
    for (let attempt = 0; yield* launch(attempt); attempt++) {
      const port = yield* Effect.promise(() =>
        freePort(profile.port + 1, false),
      );
      const inspectorPort = yield* Effect.promise(() =>
        freePort(Math.max(profile.inspectorPort + 1, port + 1), false),
      );
      profile = profileForPorts(port, inspectorPort);
      Object.assign(session, links(profile), {
        runtimePid: undefined,
        runtimeIdentity: undefined,
      });
      writeSession(profile, session);
      console.log(
        `[dev] Runtime port collision; relaunch ${attempt + 1}/3 on ${profile.origin}, inspector ${profile.inspectorPort}`,
      );
    }
  });
  // Interrupting the run closes every scope, which stops each owned child.
  const interrupt = new AbortController();
  const onSignal = () => interrupt.abort();
  // The launcher can repeat a signal; a second one must not cut cleanup short.
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const exit = await Effect.runPromiseExit(Effect.scoped(supervise), {
    signal: interrupt.signal,
  });
  process.removeListener("SIGINT", onSignal);
  process.removeListener("SIGTERM", onSignal);
  const failure =
    Exit.isFailure(exit) && !Exit.hasInterrupts(exit) ? exit.cause : undefined;
  session.readiness = failure ? "failed" : "stopped";
  writeSession(profile, session);
  if (failure) throw Cause.squash(failure);
}

async function diagnostics(
  profile: DevProfile,
  session: Session | undefined,
  command: string,
  json: boolean,
): Promise<void> {
  const checks: DiagnosticChecks = {
    session: !!session,
    process: false,
    ready: false,
    tools: {},
  };
  try {
    checks.process = !!session && alive(session);
    if (!session || !alive(session))
      throw new Error("No live development session");
    await readiness(session);
    checks.ready = true;
  } catch (error) {
    checks.ready = false;
    checks.diagnostic = String(error);
  }
  if (command === "doctor") {
    for (const tool of ["node", "pnpm"]) {
      try {
        execFileSync(tool, ["--version"], { stdio: "ignore" });
        checks.tools[tool] = true;
      } catch {
        checks.tools[tool] = false;
      }
    }
    const { createPostgresPool } = await import("../db/postgres-pool");
    const pool = createPostgresPool({
      connectionString: profile.databaseUrl,
      connectionTimeoutMillis: 3_000,
    });
    try {
      await pool.query("SELECT 1");
      checks.database = true;
    } catch (error) {
      checks.database = String(error);
    } finally {
      await pool.end();
    }
  }
  console.log(
    JSON.stringify(
      { schemaVersion: 1, checks, session: session ?? null },
      null,
      json ? undefined : 2,
    ),
  );
  if (
    !checks.ready ||
    Object.values(checks.tools).some((value) => !value) ||
    (checks.database !== undefined && checks.database !== true)
  )
    process.exitCode = 1;
  return;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const command = args[0] ?? "start";
  const json = args.includes("--json");
  // `integrations` is `start` with live AI/provider peers.
  if (command === "integrations")
    process.env.CUBBY_DEV_PROFILE = "integrations";
  const profile = resolveDevProfile(root);
  if (
    command === "start" ||
    command === "integrations" ||
    command === "preview"
  )
    return start(profile, command === "preview");
  if (command === "down") return stop(profile);
  if (command === "reset") {
    await stop(profile);
    const postgres = path.join(profile.stateDir, ".postgres");
    if (existsSync(path.join(postgres, "data", "postmaster.pid")))
      throw new Error("PostgreSQL has not stopped. Database retained.");
    rmSync(postgres, { recursive: true, force: true });
    rmSync(path.join(profile.stateDir, "cloudflare"), {
      recursive: true,
      force: true,
    });
    console.log(
      "[dev] This checkout's database and Worker state reset. Start pnpm dev to seed.",
    );
    return;
  }
  const session = readSession(profile);
  if (command === "status" || command === "doctor")
    return diagnostics(profile, session, command, json);
  if (!session || !alive(session)) throw new Error("Start pnpm dev first");
  await readiness(session);
  if (command === "sim") {
    return launchLocalDevSimulator(session.origin, args.slice(1));
  }
  if (command === "seed") {
    const { devFixturePackSchema, seedDevDatabase } =
      await import("./fixtures.ts");
    const pack = devFixturePackSchema.parse(args[1] ?? "core");
    if (pack === "core") return seedCore(session.origin);
    installEnvironment({
      ...profile,
      origin: session.origin,
      vars: {
        ...profile.vars,
        APP_ORIGIN: session.origin,
        BETTER_AUTH_URL: session.origin,
        R2_PUBLIC_URL: session.origin,
      },
    });
    return seedDevDatabase({
      databaseUrl: profile.databaseUrl,
      baseURL: session.origin,
      pack,
    });
  }
  throw new Error(`Unknown dev command: ${command}`);
}

if (process.argv[1] === import.meta.filename)
  main().catch((error) => {
    if (process.argv.includes("--json"))
      console.log(
        JSON.stringify({
          schemaVersion: 1,
          checks: { ready: false, diagnostic: String(error) },
          session: null,
        }),
      );
    else
      console.error(
        `[dev] ${String(error)}${error instanceof Error && error.cause ? `: ${String(error.cause)}` : ""}`,
      );
    process.exitCode = 1;
  });

async function launchLocalDevSimulator(
  origin: string,
  args: readonly string[] = [],
): Promise<void> {
  const { localSimulatorServer } =
    await import("cubby/tooling/simulator-server");
  const server = localSimulatorServer(origin);
  if (args.includes("--server"))
    throw new Error(
      "The development session selects the simulator server; omit --server.",
    );
  await runOrThrow(
    "pnpm",
    ["apple", "sim", "--server", server, ...args.filter((arg) => arg !== "--")],
    {
      cwd: root,
      stdio: "inherit",
      describe: (status) => `Local simulator launch failed (${status}).`,
    },
  );
}
