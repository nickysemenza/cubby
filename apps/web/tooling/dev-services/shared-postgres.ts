import { resolveDevProfile, DEV_DATABASE_ENV_KEYS } from "./dev-profile.ts";
import { createHash } from "node:crypto";

import { containerAddress, tcpReady, waitFor } from "./apple-container.ts";
import {
  devContainerBackend,
  devContainerCli as containerCli,
  findDevContainer as findContainer,
  stopDevContainer as stopAndRemove,
} from "./dev-container.ts";

/**
 * The one local PostgreSQL server. Every checkout's `cubby_dev_<id>` database
 * and every test run's IntegreSQL templates live here: Virtualization.framework
 * guests never return freed pages to macOS, so a second server's footprint only
 * grew (a 4 GB test guest held ~9 GB on the host). Its data does not outlive
 * the container: all of it is synthetic, and `pnpm dev` re-creates, migrates
 * and seeds a missing checkout database.
 */
export const SHARED_POSTGRES = "cubby-dev-pg";
const SHARED_POSTGRES_HOST = "localhost";
const SHARED_POSTGRES_PORT = 55432;
const SHARED_POSTGRES_USER = "postgres";
// Synthetic, local-only credential — never used outside this container.
const SHARED_POSTGRES_PASSWORD = "password";
const DEFAULT_DATABASE = "cubby_dev";
const IMAGE = "docker.io/library/postgres:17";
const RETIRED_IMAGES = new Set(["docker.io/pgvector/pgvector:pg17"]);

const resources = ["--cpus", "4", "--memory", "1536M"];
// Checkouts before the shared server refuse a container without this mount,
// so it stays attached while PostgreSQL keeps its data (PGDATA's default) in
// the container. Remove once no active checkout predates this file.
const legacyIdentity = ["--volume", "cubby-dev-pg-data:/cubby-devdata"];
const settings = [
  "shared_preload_libraries=pg_stat_statements",
  // Test speed over durability; nothing here outlives the container.
  "fsync=off",
  "synchronous_commit=off",
  "full_page_writes=off",
  "shared_buffers=128MB",
  "max_connections=300",
  // Production (Neon) has no JIT provider (`pg_jit_available()` is false),
  // but this image ships LLVM. The data-quality status/coverage SQL costs
  // far above `jit_above_cost`, so JIT compiled thousands of expressions:
  // one `dataStatus: "complete"` FinancialTransaction list took ~25 s and
  // >1.5 GB, OOM-killing PostgreSQL and stalling other files' hooks.
  "jit=off",
  "default_toast_compression=lz4",
  "log_destination=stderr",
];
// A running container with other settings is recreated, empty.
const configuration = createHash("sha256")
  .update(JSON.stringify([IMAGE, resources, legacyIdentity, settings]))
  .digest("hex")
  .slice(0, 8);
const CONFIGURATION_ENV = `CUBBY_POSTGRES_CONFIG=${configuration}`;

async function inspectOwned() {
  if (!(await findContainer(SHARED_POSTGRES))) return undefined;
  const [info] = JSON.parse(await containerCli(["inspect", SHARED_POSTGRES]));
  const config = info?.configuration;
  const environment: string[] = config?.initProcess?.environment ?? [];
  const port = config?.publishedPorts?.some(
    (mapping: {
      hostAddress?: string;
      hostPort?: number;
      containerPort?: number;
    }) =>
      mapping.hostAddress === "127.0.0.1" &&
      mapping.hostPort === SHARED_POSTGRES_PORT &&
      mapping.containerPort === 5432,
  );
  const imageReference = config?.image?.reference;
  const recognizedImage =
    imageReference === IMAGE ||
    (typeof imageReference === "string" && RETIRED_IMAGES.has(imageReference));
  if (
    !recognizedImage ||
    !port ||
    !environment.includes(`POSTGRES_USER=${SHARED_POSTGRES_USER}`) ||
    !environment.includes(`POSTGRES_PASSWORD=${SHARED_POSTGRES_PASSWORD}`) ||
    !environment.includes(`POSTGRES_DB=${DEFAULT_DATABASE}`)
  ) {
    throw new Error(
      `Refusing to operate on ${SHARED_POSTGRES}: container identity differs from Cubby's local PostgreSQL`,
    );
  }
  return {
    current:
      imageReference === IMAGE && environment.includes(CONFIGURATION_ENV),
  };
}

/** Whether the owned container runs; throws for a foreign one. */
export async function sharedPostgresRunning(): Promise<boolean> {
  return (
    (await inspectOwned()) !== undefined &&
    (await findContainer(SHARED_POSTGRES))?.status.state === "running"
  );
}

export async function ensureSharedPostgres(): Promise<void> {
  const owned = await inspectOwned();
  const running =
    (await findContainer(SHARED_POSTGRES))?.status.state === "running";
  if (owned?.current && running) {
    console.log(`[postgres] ${SHARED_POSTGRES} is already running`);
  } else {
    if (owned) {
      if (!owned.current)
        console.log(
          `[postgres] Recreating ${SHARED_POSTGRES} with current settings; pnpm dev rebuilds each checkout's database`,
        );
      await stopAndRemove(SHARED_POSTGRES);
    }
    console.log(`[postgres] Starting ${SHARED_POSTGRES}`);
    await containerCli(
      [
        "run",
        "--detach",
        "--platform",
        "linux/arm64",
        "--name",
        SHARED_POSTGRES,
        "--publish",
        `127.0.0.1:${SHARED_POSTGRES_PORT}:5432`,
        ...resources,
        ...legacyIdentity,
        "--env",
        `POSTGRES_USER=${SHARED_POSTGRES_USER}`,
        "--env",
        `POSTGRES_PASSWORD=${SHARED_POSTGRES_PASSWORD}`,
        "--env",
        `POSTGRES_DB=${DEFAULT_DATABASE}`,
        "--env",
        CONFIGURATION_ENV,
        IMAGE,
        "postgres",
        ...settings.flatMap((setting) => ["-c", setting]),
      ],
      180_000,
    );
  }
  await waitFor(SHARED_POSTGRES, () =>
    tcpReady(SHARED_POSTGRES_HOST, SHARED_POSTGRES_PORT),
  );
  await waitFor("PostgreSQL query readiness", () => psql("SELECT 1"));
}

/**
 * The Apple container's own address. Its published-port proxy cost about
 * 5 ms at p90 per query (mean 1.5 ms) against 0.3 ms direct, and a seeded
 * write issues ~45 queries. Docker keeps the published loopback port.
 */
async function sharedPostgresAddress(): Promise<string> {
  if (!(await sharedPostgresRunning()))
    throw new Error(
      "Start the shared PostgreSQL container with `pnpm db:dev:up` first",
    );
  if (devContainerBackend() !== "apple") return "localhost:55432";
  return `${await containerAddress(SHARED_POSTGRES)}:5432`;
}

export async function stopSharedPostgres(): Promise<void> {
  if (!(await inspectOwned())) {
    console.log(`[postgres] ${SHARED_POSTGRES} is not running`);
    return;
  }
  await stopAndRemove(SHARED_POSTGRES);
  console.log(`[postgres] Stopped ${SHARED_POSTGRES}`);
}

/** Each statement is its own `-c`, so none shares a transaction. */
export function psql(
  statements: string | readonly string[],
  database = "postgres",
): Promise<string> {
  return containerCli([
    "exec",
    SHARED_POSTGRES,
    "psql",
    "-U",
    SHARED_POSTGRES_USER,
    "-d",
    database,
    "-tA",
    ...[statements].flat().flatMap((statement) => ["-c", statement]),
  ]);
}

/**
 * The server preloads `pg_stat_statements` (`settings`); each database still
 * needs the extension before its views answer.
 */
export async function enableStatementStatistics(
  database: string,
): Promise<void> {
  await psql("CREATE EXTENSION IF NOT EXISTS pg_stat_statements", database);
  await psql("SELECT 1 FROM pg_stat_statements LIMIT 1", database);
}

/** Verify the owned endpoint before any client-side database preparation. */
export async function resolveOwnedDevProfile(
  root: string,
  inherited: NodeJS.ProcessEnv = process.env,
) {
  const address = await sharedPostgresAddress();
  if (
    inherited.CUBBY_DEV_DB_ADDRESS &&
    inherited.CUBBY_DEV_DB_ADDRESS !== address
  )
    throw new Error(
      `Refusing inherited CUBBY_DEV_DB_ADDRESS: expected owned container address ${address}`,
    );
  // Validate inherited application overrides against the candidate profile
  // before rebinding supervisor-generated loopback URLs to the direct endpoint.
  const candidate = resolveDevProfile(root, inherited);
  const selected: NodeJS.ProcessEnv = {
    ...inherited,
    CUBBY_DEV_DB_ADDRESS: address,
  };
  const url = new URL(candidate.databaseUrl);
  url.host = address;
  for (const key of DEV_DATABASE_ENV_KEYS)
    if (selected[key]) selected[key] = url.href;
  return resolveDevProfile(root, selected);
}
