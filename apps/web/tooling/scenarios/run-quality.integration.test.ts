import { dataQuality } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import { costTypeSchema } from "@cubby/schemas/expense-fields";
import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import { importSourceKind } from "@cubby/schemas/purchase-import";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { SHORTCODE_PREFIX } from "@cubby/shared";
import { sql, type SQL } from "drizzle-orm";
import { expect, it } from "vitest";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { runScaffold } from "~/server/domains/run/repo/run";
import { expectStatementBudget } from "../test/statement-budget";
import { withTestDb } from "../test/test-setup";

const ctx = withTestDb();
it("bounds a Runs quality page independently of unrelated Expense history", async () => {
  const db = getDb(ctx.db);
  const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
    kind: "member",
    name: "Synthetic member",
    userId: ctx.actor.userId,
  });
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic supplier",
  });
  const code = (i: SQL) =>
    sql`translate(lpad(to_hex(${i}), 5, '0'), '01abcdef', 'GHABCDEF')`;
  const identities = (
    kind: "run" | "purchase" | "expense",
    count: number,
  ) => sql`
    INSERT INTO "Entity" (id, kind, shortcode)
    SELECT gen_random_uuid(), ${kind}::text, ${SHORTCODE_PREFIX[kind]}::text || ${code(sql`i`)}
    FROM generate_series(1,${count}::int) i RETURNING id, shortcode`;
  await db.execute(sql`WITH ids AS (${identities("run", 320)})
    INSERT INTO "Run" (id, shortcode, "actorUserId", "actorName", "actorEmail", "actorLedgerPartyShortcode", "ledgerPartyId", "endedAt", trigger, purpose, status)
    SELECT id, shortcode, ${ctx.actor.userId}, ${party.name}, 'member@example.test', ${party.shortcode}, ${party.id}, now(),
      ${runTrigger.enum.manual}, ${runPurpose.enum.account_sync}, ${runStatus.enum.completed} FROM ids`);
  // Materialize historical records in the isolated lease. Each Purchase has four
  // lines; each Run has one accepted observation for a specific line.
  await withKernelApply(null, async () => {
    await db.execute(sql`WITH ids AS (${identities("purchase", 5000)}), orders AS (
      INSERT INTO "Purchase" (id, shortcode, "vendorId") SELECT id, shortcode, ${vendor.id} FROM ids RETURNING id, shortcode
    ) INSERT INTO "RecordKey" ("scopeKind","scopeKey",entity,"naturalKey","entityId")
      SELECT 'purchaseEvent', shortcode, ${entitySchema.enum.purchase}, shortcode, id FROM orders`);
    await db.execute(sql`WITH ids AS (${identities("expense", 20000)})
      INSERT INTO "Expense" (id, shortcode, name, "costType", "purchaseId")
      SELECT ids.id, ids.shortcode, 'Synthetic line', ${costTypeSchema.enum.tools}, p.id
      FROM generate_series(1,20000) i JOIN ids ON ids.shortcode='EXP-' || ${code(sql`i`)}
      JOIN "Purchase" p ON p.shortcode='PUR-' || ${code(sql`(i-1)/4+1`)}`);
    await db.execute(sql`WITH observations AS (
      INSERT INTO "SourceOrderObservation" ("orderKey", "sourceKind", "runId", "vendorId", "ledgerPartyId", checksum, extraction, "productBindings", "contentFingerprint")
      SELECT p.shortcode, ${importSourceKind.enum.mail_message}, r.id, ${vendor.id}, ${party.id}, repeat(md5(r.shortcode), 2), '{}'::jsonb,
        jsonb_build_array(jsonb_build_object('lineIndex', 0, 'legacyExpenseId', e.id)), r.shortcode
      FROM "Run" r JOIN "Expense" e ON e.shortcode=replace(r.shortcode,'RUN-','EXP-')
      JOIN "Purchase" p ON p.id=e."purchaseId" RETURNING id, "orderKey"
    ) INSERT INTO "EvidenceBinding" ("factKind","factId",basis,"eventKey","scopeKind","scopeKey")
      SELECT 'orderObservation', id::text, ${bindingBasis.enum.baseline}, "orderKey", 'purchaseEvent', "orderKey" FROM observations`);
  });
  await db.execute(sql`INSERT INTO "QualitySnapshot" ("entityId",kind,"rulesVersion",checks)
    SELECT id, kind, 1, CASE WHEN kind=${entitySchema.enum.run} THEN '{"run_attribution":"pass"}'::jsonb
      ELSE '{"expense_product_resolution":"gap"}'::jsonb END
    FROM "Entity" WHERE kind IN (${entitySchema.enum.run}, ${entitySchema.enum.expense})`);
  await db.execute(
    sql`ANALYZE "Run", "Expense", "Purchase", "SourceOrderObservation", "QualitySnapshot", "RecordKey", "EvidenceBinding"`,
  );
  const population = await db.execute(
    sql`SELECT
    (SELECT count(*)::int FROM "Run") AS runs,
    (SELECT count(*)::int FROM "Purchase") AS purchases,
    (SELECT count(*)::int FROM "Expense") AS expenses,
    (SELECT count(*)::int FROM "SourceOrderObservation") AS observations`,
    "objects",
  );
  expect(population).toEqual([
    { runs: 320, purchases: 5000, expenses: 20000, observations: 320 },
  ]);
  const start = performance.now();
  const page = await expectStatementBudget(
    () =>
      runScaffold.read(ctx.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 25 },
        projection: ["id", "dataQuality"],
        includeCount: false,
      }),
    { statements: 8, parameters: 64 },
  );
  const elapsed = performance.now() - start;
  expect(page.data).toHaveLength(25);
  expect(page.hasNextPage).toBe(true);
  for (const row of page.data)
    expect(dataQuality.parse(row.dataQuality).relatedGaps).toEqual([]);
  expect(elapsed).toBeLessThan(5000);
}, 120_000);
