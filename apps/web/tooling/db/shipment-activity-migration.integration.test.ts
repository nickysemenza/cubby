import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { sweepDerivedTargetPage } from "~/server/generic/derived/service/refresh";
import { derivedComputes } from "~/server/workflows/derived-computes";

const ctx = withTestDb();
it("refreshes an old shipment summary without a new carrier event", async () => {
  const db = getDb(ctx.db);
  const parcel = await insertFieldsFixture(ctx.db, "shipment", {
    name: "Example parcel",
    purpose: "incoming",
  });
  await db.execute(
    sql`insert into "ShipmentReadSnapshot" ("entityId","eventSummary") values (${parcel.id},'{"eventCount":0}') on conflict ("entityId") do update set "eventSummary"=excluded."eventSummary"`,
  );
  const migration = readFileSync(
    join(
      import.meta.dirname,
      "../../drizzle/20261218003720_shipment_activity_refresh/migration.sql",
    ),
    "utf8",
  );
  await db.execute(sql.raw(migration));
  const queued = await db.execute<{ compute: string; op: string }>(
    sql`select compute,op from "DerivedDirtyTarget" where compute='sweep:shipment.eventSummary'`,
  );
  expect(queued.rows).toEqual([
    { compute: "sweep:shipment.eventSummary", op: "sweep" },
  ]);
  await sweepDerivedTargetPage(
    ctx.db,
    derivedComputes,
    "shipment.eventSummary",
    null,
  );
  const { rows } = await db.execute<{ eventSummary: unknown }>(
    sql`select "eventSummary" from "ShipmentReadSnapshot" where "entityId"=${parcel.id}`,
  );
  expect(rows[0]?.eventSummary).toMatchObject({
    eventCount: 0,
    shipmentStatus: "created",
    activityDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
  });
});
