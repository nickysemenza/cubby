import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { digestFiles, digestTree } from "cubby/tooling/tree-digest";

export const PREMIGRATED_TEMPLATE_DB = "cubby_pre_migrated";
const MAX_PG_TEMPLATE_CACHE_ENTRIES = 6;

const webRoot = path.resolve(import.meta.dirname, "../..");
const repoRoot = path.resolve(webRoot, "../..");

async function ephemeralPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  socket.close();
  if (!address || typeof address === "string") throw new Error("No TCP port");
  return address.port;
}

function readPackageVersion(specifier: string, root = webRoot): string {
  for (const base of [root, repoRoot]) {
    const pkgPath = path.join(base, "node_modules", specifier, "package.json");
    if (!existsSync(pkgPath)) continue;
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string") return parsed.version;
  }
  return "unknown";
}

/**
 * Content hash covering everything that affects a pre-migrated test cluster:
 * embedded PostgreSQL binary version, drizzle-orm version, committed Drizzle
 * migrations, and cluster/migration scripts.
 */
function postgresTemplateCacheKey(root = webRoot): string {
  const pgPkg = `@embedded-postgres/${process.platform}-${process.arch}`;
  const migrationsDigest = digestTree(path.join(root, "drizzle"));
  const toolingDigest = digestFiles(root, [
    path.join(root, "tooling/db/db-migrate.ts"),
    path.join(root, "tooling/db/db-extensions.ts"),
    path.join(root, "tooling/db/schema-template.ts"),
    path.join(root, "tooling/dev-services/postgres.ts"),
  ]);
  return createHash("sha256")
    .update(
      [
        `platform=${process.platform}-${process.arch}`,
        `pg=${readPackageVersion(pgPkg)}`,
        `drizzle=${readPackageVersion("drizzle-orm")}`,
        `drizzleTree=${migrationsDigest}`,
        `tooling=${toolingDigest}`,
      ].join("\0"),
    )
    .digest("hex");
}

function cloneDataDirectory(sourceData: string, targetData: string): void {
  mkdirSync(path.dirname(targetData), { recursive: true, mode: 0o700 });
  rmSync(targetData, { recursive: true, force: true });
  if (process.platform === "darwin") {
    execFileSync("cp", ["-cR", sourceData, targetData], { stdio: "pipe" });
  } else {
    execFileSync("cp", ["-a", "--reflink=auto", sourceData, targetData], {
      stdio: "pipe",
    });
  }
}

function isValidTemplateCacheEntry(entryDir: string): boolean {
  return (
    existsSync(path.join(entryDir, ".ready")) &&
    existsSync(path.join(entryDir, "data/PG_VERSION")) &&
    !existsSync(path.join(entryDir, "data/postmaster.pid"))
  );
}

function pruneTemplateCache(
  cacheRoot: string,
  keepEntryName: string,
  maxEntries = MAX_PG_TEMPLATE_CACHE_ENTRIES,
): void {
  try {
    const entries = readdirSync(cacheRoot, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          !entry.name.endsWith(".lock"),
      )
      .map((entry) => {
        const fullPath = path.join(cacheRoot, entry.name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(fullPath).mtimeMs;
        } catch {
          // Ignore concurrent pruners.
        }
        return { name: entry.name, fullPath, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(maxEntries)) {
      if (stale.name === keepEntryName) continue;
      rmSync(stale.fullPath, { recursive: true, force: true });
    }
  } catch {
    // Cache pruning is best-effort.
  }
}

async function seedPreMigratedCluster(adminUrl: string): Promise<void> {
  const vpxBin = path.join(repoRoot, "node_modules/.bin/vpx");
  execFileSync(
    vpxBin,
    [
      "--tsconfig",
      path.join(webRoot, "tsconfig.json"),
      path.join(webRoot, "tooling/test/test-database-lease.ts"),
      "--seal-template",
      PREMIGRATED_TEMPLATE_DB,
    ],
    {
      cwd: webRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        CUBBY_TEST_DATABASE_URL: adminUrl,
      },
    },
  );
}

export interface TemporaryPostgresOptions {
  cacheRoot?: string;
  env?: NodeJS.ProcessEnv;
  key?: string;
  maxEntries?: number;
  seedTemplate?: (adminUrl: string) => Promise<void>;
}

/**
 * Start a disposable temporary PostgreSQL cluster for test runs. Locally,
 * clones a durable pre-migrated cluster from `~/.cache/cubby/pg-template` via
 * APFS copy-on-write so `test-services.ts` skips `initdb` and Drizzle
 * migration replay. Bypassed in CI, under `CUBBY_FRESH`, or when disabled.
 */
export async function startTemporaryPostgres(
  directory: string,
  options: TemporaryPostgresOptions = {},
): Promise<{
  url: string;
  preMigratedTemplate?: string;
  stop(): Promise<void>;
}> {
  const env = options.env ?? process.env;
  if (
    env.CI ||
    env.CUBBY_FRESH ||
    env.CUBBY_PG_TEMPLATE_CACHE === "off" ||
    process.platform === "win32"
  ) {
    return startPostgres(directory, "temporary");
  }

  const key = options.key ?? postgresTemplateCacheKey();
  const entryName = key.slice(0, 32);
  const cacheRoot =
    options.cacheRoot ??
    env.CUBBY_PG_TEMPLATE_CACHE_DIR ??
    path.join(homedir(), ".cache/cubby/pg-template");
  const entryDir = path.join(cacheRoot, entryName);

  async function bootFromEntry(options: {
    allowSharedEvict: boolean;
  }): Promise<{
    url: string;
    preMigratedTemplate: string;
    stop(): Promise<void>;
  } | null> {
    if (!isValidTemplateCacheEntry(entryDir)) return null;
    const dataDir = path.join(directory, "data");
    let cloned = false;
    try {
      cloneDataDirectory(path.join(entryDir, "data"), dataDir);
      cloned = true;
      const db = await startPostgres(directory, "temporary");
      const now = new Date();
      try {
        utimesSync(entryDir, now, now);
      } catch {
        // Best-effort LRU touch.
      }
      return { ...db, preMigratedTemplate: PREMIGRATED_TEMPLATE_DB };
    } catch {
      rmSync(dataDir, { recursive: true, force: true });
      if (!options.allowSharedEvict) return null;
      // Under the entry lock, retry once on a fresh ephemeral port if the clone
      // succeeded so a transient local port bind failure does not evict a valid cache.
      if (cloned && isValidTemplateCacheEntry(entryDir)) {
        try {
          cloneDataDirectory(path.join(entryDir, "data"), dataDir);
          const db = await startPostgres(directory, "temporary");
          return { ...db, preMigratedTemplate: PREMIGRATED_TEMPLATE_DB };
        } catch {
          rmSync(dataDir, { recursive: true, force: true });
        }
      }
      rmSync(entryDir, { recursive: true, force: true });
      return null;
    }
  }

  const fastHit = await bootFromEntry({ allowSharedEvict: false });
  if (fastHit) return fastHit;

  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const { default: lockfile } = await import("proper-lockfile");
  const release = await lockfile.lock(cacheRoot, {
    lockfilePath: path.join(cacheRoot, `${entryName}.lock`),
    stale: 180_000,
    retries: { forever: true, minTimeout: 100, maxTimeout: 1000 },
  });
  try {
    const racedHit = await bootFromEntry({ allowSharedEvict: true });
    if (racedHit) return racedHit;

    const stageDir = path.join(
      cacheRoot,
      `.tmp-${entryName}-${process.pid}-${Date.now()}`,
    );
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    try {
      // Build the cached template with durable settings (`fsync=on`), then stop
      // cleanly so the cloned data directory starts without crash recovery.
      const templateDb = await startPostgres(stageDir, 0);
      try {
        await (options.seedTemplate ?? seedPreMigratedCluster)(templateDb.url);
      } finally {
        await templateDb.stop();
      }
      writeFileSync(path.join(stageDir, ".ready"), `${key}\n`);
      rmSync(entryDir, { recursive: true, force: true });
      renameSync(stageDir, entryDir);
      pruneTemplateCache(cacheRoot, entryName, options.maxEntries);
    } catch (error) {
      console.warn(
        `[postgres] Failed to build or publish template cache ${entryName}; falling back to uncached cluster:`,
        error,
      );
      rmSync(stageDir, { recursive: true, force: true });
      return await startPostgres(directory, "temporary");
    }
  } finally {
    await release();
  }

  const populatedHit = await bootFromEntry({ allowSharedEvict: false });
  if (populatedHit) return populatedHit;
  return startPostgres(directory, "temporary");
}

// The IPC channel closes even if the supervisor is killed. Keep the owner
// separate from Vite so a hot reload cannot restart the database.
export async function startPostgres(
  directory: string,
  requested: number | "temporary" = 0,
) {
  const port =
    requested === "temporary" || !requested ? await ephemeralPort() : requested;
  const child = fork(
    fileURLToPath(import.meta.url),
    [
      directory,
      String(port),
      requested === "temporary" ? "temporary" : "persistent",
    ],
    {
      execArgv: [],
      detached: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  const closed = once(child, "exit");
  const ready = await Promise.race([once(child, "message"), closed]);
  if (ready[0] !== "ready") throw new Error("Local PostgreSQL failed to start");
  return {
    url: `postgresql://postgres:password@127.0.0.1:${port}/postgres`,
    async stop() {
      if (child.connected) child.disconnect();
      const [code] = await closed;
      if (code !== 0) throw new Error("Local PostgreSQL failed to stop");
    },
  };
}

if (import.meta.main && process.send) {
  const directory = path.resolve(process.argv[2]!);
  const port = Number(process.argv[3]);
  const disconnected = once(process, "disconnect");
  const { initdb, pg_ctl } = await import(
    `@embedded-postgres/${process.platform}-${process.arch}`
  );
  // Only test clusters deleted on exit can skip durable writes, WAL senders,
  // and background autovacuum. Applied identically locally and in CI.
  const settings =
    process.argv[4] === "temporary"
      ? " -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c wal_level=minimal -c max_wal_senders=0 -c autovacuum=off"
      : "";
  const data = path.join(directory, "data");
  const log = path.join(directory, "postgres.log");
  const env = { ...process.env, LC_ALL: "C" };
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!existsSync(path.join(data, "PG_VERSION"))) {
    const password = path.join(directory, "init-password");
    writeFileSync(password, "password\n", { mode: 0o600, flag: "wx" });
    try {
      execFileSync(
        initdb,
        [
          "-D",
          data,
          "-U",
          "postgres",
          "--encoding=UTF8",
          // Keep Unicode case folding independent of the host's installed locales.
          "--locale-provider=builtin",
          "--builtin-locale=C.UTF-8",
          "--auth=scram-sha-256",
          `--pwfile=${password}`,
          "--no-sync",
        ],
        { env },
      );
    } finally {
      rmSync(password, { force: true });
    }
  }
  const pg = (...args: string[]) =>
    execFileSync(pg_ctl, ["-D", data, "-w", ...args], { env });
  try {
    pg(
      "start",
      "-l",
      log,
      "-o",
      `-h 127.0.0.1 -p ${port} -c unix_socket_directories= -c timezone=UTC -c jit=off -c max_connections=300 -c shared_preload_libraries=pg_stat_statements${settings}`,
    );
  } catch (error) {
    if (existsSync(log)) console.error(readFileSync(log, "utf8").slice(-1000));
    throw error;
  }
  try {
    if (process.connected) process.send("ready");
    await disconnected;
  } finally {
    pg("stop", "-m", "fast");
  }
}
