import { appendFileSync } from "node:fs";
import pg from "pg";

const [adminURL, databaseName, ownerText, logPath] = process.argv.slice(2);
const ownerPID = Number(ownerText);
if (
  adminURL !== "postgresql://postgres:password@localhost:55432/postgres" ||
  !/^cubby_sim_[0-9a-f]{16}$/u.test(databaseName ?? "") ||
  !Number.isSafeInteger(ownerPID) ||
  ownerPID <= 0 ||
  !logPath
) {
  process.exit(2);
}

const log = (message: string) =>
  appendFileSync(logPath, `[watchdog] ${message}\n`);
let checking = false;
const timer = setInterval(() => {
  void (async () => {
    if (checking) return;
    checking = true;
    try {
      try {
        process.kill(ownerPID, 0);
        return;
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "ESRCH"
        )
          return;
      }

      const client = new pg.Client({ connectionString: adminURL });
      await client.connect();
      try {
        const result = await client.query<{ present: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS present",
          [databaseName],
        );
        if (result.rows[0]?.present) {
          await client.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
          log(`Dropped ${databaseName} after owner ${ownerPID} exited`);
        }
        process.exitCode = 0;
        clearInterval(timer);
      } finally {
        await client.end();
      }
    } catch (error) {
      log(`Cleanup retry for ${databaseName}: ${String(error)}`);
    } finally {
      checking = false;
    }
  })();
}, 2000);
