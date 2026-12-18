import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

async function ephemeralPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  socket.close();
  if (!address || typeof address === "string") throw new Error("No TCP port");
  return address.port;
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
  // Only test clusters deleted on exit can skip durable writes.
  const settings =
    process.argv[4] === "temporary"
      ? " -c fsync=off -c synchronous_commit=off -c full_page_writes=off"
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
