import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { db, withInvocationDb } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { emailState } from "~/server/domains/email/repo/email-state";
import { claimScopeBatch } from "~/server/kernel/claim";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("preserves research age and fences unfinished Email identity questions from old workers", async () => {
  await withMigrationDatabase(async (client, databaseUrl) => {
    const migrationDb = drizzle({ client });
    await migrateDatabase(migrationDb, {
      through: "20261202072926_index_open_work",
    });
    await client.query(`
      INSERT INTO "Entity" (id,kind,shortcode) VALUES
        (gen_random_uuid(),'ledgerParty','LPY-GAP1'), (gen_random_uuid(),'email','EML-GAP1'),
        (gen_random_uuid(),'email','EML-GAP2');
      INSERT INTO "LedgerParty" (id,shortcode,name,kind)
        SELECT id,shortcode,'Synthetic member','member' FROM "Entity" WHERE shortcode='LPY-GAP1';
      INSERT INTO "Email" (id,shortcode,"ledgerPartyId","mailboxId","messageId",checksum,status)
        SELECT e.id,e.shortcode,p.id,'synthetic',e.shortcode,repeat('a',64),'unsettled'
        FROM "Entity" e CROSS JOIN "LedgerParty" p WHERE e.kind='email' AND p.shortcode='LPY-GAP1';
      INSERT INTO "EmailReadSnapshot" ("entityId","relationshipFacts","relationshipFactsComputedAt")
        SELECT id,'{"outcome":{"outcome":"needs_member"}}','2026-09-02 03:04:05.006' FROM "Email";
      INSERT INTO "ScopeState" ("scopeKind","scopeKey",version,rules,gaps,stage,"reconciliationBasis")
        SELECT 'emailState',id::text,6,'synthetic','[]','waiting',
          CASE WHEN shortcode='EML-GAP2' THEN '{"revisions":[]}'::jsonb END FROM "Email";
      INSERT INTO "Decision" (channel,subject,slot,field,kind,value,"actorKind","actorId")
        SELECT 'assignment','email:'||id,'outcome:'||checksum,'outcome','set','{"question":"purchase_link"}',
          'member','synthetic' FROM "Email" WHERE shortcode='EML-GAP2';
    `);
    await migrateDatabase(migrationDb, {
      through: "20261202082941_email_import_work_gaps",
    });
    const { rows } = await client.query(`
      SELECT e.shortcode, s.gaps, s.stage, s."nextActor", s."firstGap", s."reconciliationBasis" AS basis,
        d."admittedAt" IS NOT NULL AS immediate, d."availableAt" > now() AS delayed
      FROM "ScopeState" s JOIN "Email" e ON s."scopeKey"=e.id::text
      LEFT JOIN "ScopeDirty" d USING ("scopeKind","scopeKey") ORDER BY e.shortcode
    `);
    expect(rows).toMatchObject([
      {
        shortcode: "EML-GAP1",
        stage: "waiting",
        nextActor: "agent",
        firstGap: "Unresolved mail import",
        basis: null,
        immediate: false,
        gaps: [
          {
            input: "Unresolved mail import",
            actor: "agent",
            since: "2026-09-02T03:04:05.006Z",
            actions: [],
          },
        ],
      },
      {
        shortcode: "EML-GAP2",
        basis: { revisions: [] },
        immediate: true,
        delayed: true,
        gaps: [],
      },
    ]);
    const claim = () =>
      withInvocationDb(databaseUrl, () =>
        claimScopeBatch(repositoryQueries(db), [emailState], 5),
      );
    expect(await claim()).toEqual([]);
    const { rows: elapsed } = await client.query(`
      UPDATE "ScopeDirty" SET "availableAt" = now() - interval '1 second'
      WHERE "scopeKind"='emailState'
      RETURNING "scopeKey" AS key, ("claimToken" IS NULL OR "claimDeadline" <= now()) IS TRUE AS old_eligible
    `);
    expect(elapsed).toHaveLength(1);
    expect(elapsed[0]?.old_eligible).toBe(false);
    expect(await claim()).toMatchObject([
      { kind: "emailState", key: elapsed[0]?.key, routine: false },
    ]);
    await client.query(`
      UPDATE "ScopeState" s SET gaps = '[]', stage = 'done', "nextActor" = NULL, "firstGap" = NULL
      FROM "Email" e WHERE e.shortcode = 'EML-GAP1' AND s."scopeKind" = 'emailState' AND s."scopeKey" = e.id::text;
      INSERT INTO "Entity" (id, kind, shortcode) VALUES (gen_random_uuid(), 'product', 'PRD-GAP1');
      INSERT INTO "Product" (id, shortcode, name)
        SELECT id, shortcode, 'Synthetic Product' FROM "Entity" WHERE shortcode = 'PRD-GAP1';
      INSERT INTO "QualitySnapshot" ("entityId", kind, "rulesVersion", checks, "computedAt")
        SELECT id, 'product', 1, '{"product_category":"gap","product_brand":"waived"}', '2026-09-02 03:04:05.006'
        FROM "Product" WHERE shortcode = 'PRD-GAP1';
      INSERT INTO "ProductConversionCoverage" ("productId", "coverageTier", "islandCount", "engineVersion", "computedAt")
        SELECT id, 'partial', 2, 'conversion-coverage-v1', now()
        FROM "Product" WHERE shortcode = 'PRD-GAP1';
    `);
    await migrateDatabase(migrationDb, {
      through: "20261202084736_publish_agent_work_gaps",
    });
    await client.query(`
      UPDATE "ScopeState" s SET gaps = '[]', stage = 'done', "nextActor" = NULL, "firstGap" = NULL
      FROM "Email" e WHERE e.shortcode = 'EML-GAP1' AND s."scopeKind" = 'emailState' AND s."scopeKey" = e.id::text;
      INSERT INTO "Entity" (id, kind, shortcode) VALUES (gen_random_uuid(), 'expense', 'EXP-GAP1');
      INSERT INTO "Expense" (id, shortcode, name, "costType")
        SELECT id, shortcode, 'Synthetic Expense', 'materials' FROM "Entity" WHERE shortcode = 'EXP-GAP1';
      INSERT INTO "QualitySnapshot" ("entityId", kind, "rulesVersion", checks, "computedAt")
        SELECT id, 'expense', 1, '{"expense_product_resolution":"waived","expense_spending_category":"gap"}', '2026-09-02 03:04:05.006'
        FROM "Expense" WHERE shortcode = 'EXP-GAP1';
    `);
    await migrateDatabase(migrationDb);
    const { rows: published } = await client.query(`
      SELECT s."scopeKind" AS kind, gap->>'cohort' AS cause, gap->>'since' AS since
      FROM "ScopeState" s CROSS JOIN LATERAL jsonb_array_elements(s.gaps) gap
      WHERE s."scopeKind" IN ('quality', 'productConversion', 'emailState')
      ORDER BY kind, cause
    `);
    expect(published).toMatchObject([
      {
        kind: "emailState",
        cause: "email:import-gap",
        since: "2026-09-02T03:04:05.006Z",
      },
      { kind: "productConversion", cause: "ingredientsWithPartialCoverage" },
      { kind: "productConversion", cause: "productsWithIslandedMappings" },
      {
        kind: "quality",
        cause: "expense_spending_category",
        since: "2026-09-02T03:04:05.006Z",
      },
      {
        kind: "quality",
        cause: "product_category",
        since: "2026-09-02T03:04:05.006Z",
      },
    ]);
  });
});
