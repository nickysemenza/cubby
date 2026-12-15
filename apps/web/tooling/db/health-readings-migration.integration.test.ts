import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const predecessor = "20261215030046_sub_recipe_id_columns";
const migration = "20261215044458_health_readings";
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [member, device, install] = [id(1), id(2), id(3)];
const mass = "HKQuantityTypeIdentifierBodyMass";
const steps = "HKQuantityTypeIdentifierStepCount";

it("drops the previous archive, keeps permissions and asks the phone to connect again", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, { through: predecessor });
    await client.query(`
      INSERT INTO "Entity" (id, kind, shortcode) VALUES ('${member}', 'ledgerParty', 'LPY-SYNTH');
      INSERT INTO "LedgerParty" (id, shortcode, kind, name) VALUES
        ('${member}', 'LPY-SYNTH', 'member', 'Synthetic member');
      SET session_replication_role = replica;
      INSERT INTO "HealthConnection" ("memberId", "installId", "userId", generation, types, checks) VALUES
        ('${member}', '${install}', 'synthetic', '${device}', '{${mass},${steps}}', '[]');
      SET session_replication_role = origin;
      INSERT INTO "HealthClientGrant" VALUES ('${member}', 'example', true, false);
      INSERT INTO "HealthCoverage" ("memberId", type, count, "checkedAt", complete) VALUES
        ('${member}', '${mass}', 3, now(), true), ('${member}', '${steps}', 1, now(), true);
      INSERT INTO "HealthSample" ("memberId", type, uuid, start, "end", source, unit, value, detail) VALUES
        ('${member}', '${mass}', '${id(11)}', '2026-01-01', '2026-01-01', 'Scale', 'kg', 70, '{}');
    `);
    await migrateDatabase(db, { through: migration });
    const rows = async (query: string) => (await client.query(query)).rows;

    expect(await rows(`SELECT type FROM "HealthCoverage"`)).toEqual([]);
    expect(
      await rows(
        `SELECT types, checks, "revokedAt" IS NOT NULL AS revoked FROM "HealthConnection"`,
      ),
    ).toEqual([{ types: [], checks: null, revoked: true }]);
    expect(await rows(`SELECT client, read FROM "HealthClientGrant"`)).toEqual([
      { client: "example", read: true },
    ]);
    expect(
      await rows(
        `SELECT to_regclass('"HealthSample"') AS sample, to_regclass('"HealthSamplePart"') AS part`,
      ),
    ).toEqual([{ sample: null, part: null }]);
  });
});
