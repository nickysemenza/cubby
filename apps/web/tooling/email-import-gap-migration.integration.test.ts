import { parseEntityId } from "@cubby/schemas/identifiers";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { db, withInvocationDb } from "~/server/db";
import { householdDaySqlText } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { emailState } from "~/server/domains/email/repo/email-state";
import { readWorkCauses } from "~/server/domains/work/service/work-queue-read";
import { needsYou, runProductionKernel } from "~/server/kernel/api";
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

it("hands off financial gaps without rewriting the ledger", async () => {
  await withMigrationDatabase(async (client, databaseUrl) => {
    const householdDay = householdDaySqlText("timezone('UTC', now())");
    const migrationLocks: string[] = [];
    let firstLock: number | undefined;
    const migrationDb = drizzle({
      client,
      logger: {
        logQuery(query) {
          if (!query.startsWith("LOCK TABLE public.")) return;
          firstLock ??= performance.now();
          migrationLocks.push(query);
        },
      },
    });
    await migrateDatabase(migrationDb, {
      through: "20261202110620_agent_work_run",
    });
    await client.query(`
      INSERT INTO "Entity" (id,kind,shortcode) SELECT gen_random_uuid(), fixture.kind, fixture.code FROM (VALUES
        ('ledgerParty','LPY-MG01'), ('ledgerParty','LPY-MG02'), ('vendor','VEN-MG01'), ('vendorAccount','VACCT-MG01'),
        ('financialAccount','FAC-MG01'), ('financialTransaction','FTX-MG01'), ('financialTransaction','FTX-MG02'),
        ('purchase','PUR-MG01'), ('purchase','PUR-MG02'),
        ('expense','EXP-MG01'), ('expense','EXP-MG02'), ('expense','EXP-MG03')
      ) fixture(kind,code);
      INSERT INTO "LedgerParty" (id,shortcode,name,kind)
        SELECT id,shortcode,'Synthetic member '||shortcode,'member' FROM "Entity" WHERE shortcode LIKE 'LPY-MG%';
      INSERT INTO "Vendor" (id,shortcode,name)
        SELECT id,shortcode,'Synthetic hardware' FROM "Entity" WHERE shortcode='VEN-MG01';
      INSERT INTO "VendorAccount" (id,shortcode,"vendorId","ledgerPartyId")
        SELECT e.id,e.shortcode,v.id,m.id FROM "Entity" e, "Vendor" v, "LedgerParty" m
        WHERE e.shortcode='VACCT-MG01' AND v.shortcode='VEN-MG01' AND m.shortcode='LPY-MG01';
      INSERT INTO "FinancialAccount" (id,shortcode,name,identity,"ledgerPartyId")
        SELECT e.id,e.shortcode,'Synthetic cash','{"kind":"cash"}',m.id FROM "Entity" e, "LedgerParty" m
        WHERE e.shortcode='FAC-MG01' AND m.shortcode='LPY-MG01';
      INSERT INTO "FinancialTransaction" (id,shortcode,"accountId",kind,status,"amountMinor","transactionDate","postedDate")
        SELECT e.id,e.shortcode,a.id,'purchase','posted',900,${householdDay},${householdDay} FROM "Entity" e, "FinancialAccount" a
        WHERE e.shortcode LIKE 'FTX-MG%' AND a.shortcode='FAC-MG01';
      INSERT INTO "ExternalSource" (slug,label) VALUES ('synthetic','Synthetic');
      INSERT INTO "FinancialEvidenceAlias" (source,value,kind,"historicalTransactionId","provenanceKey",provenance,"scopeEvidence")
        SELECT 'synthetic','legacy-shared-reference','transaction_ref',id,'legacy:'||shortcode,'{"kind":"legacy_reference"}','{}'
        FROM "FinancialTransaction" WHERE shortcode LIKE 'FTX-MG%';
      INSERT INTO "Purchase" (id,shortcode,"vendorId","vendorAccountId",date,"statedTotalMinor")
        SELECT e.id,e.shortcode,a."vendorId",a.id,${householdDay},CASE WHEN e.shortcode='PUR-MG01' THEN 1500 ELSE 2000 END
        FROM "Entity" e, "VendorAccount" a WHERE e.shortcode LIKE 'PUR-MG%' AND a.shortcode='VACCT-MG01';
      INSERT INTO "Expense" (id,shortcode,name,"costType","economicRole","costMinor",date,"purchaseId","bookingTransactionCode")
        SELECT e.id,e.shortcode,CASE WHEN e.shortcode='EXP-MG01' THEN 'Synthetic sealant' ELSE 'Synthetic paint' END,
          'materials','vendor',CASE WHEN e.shortcode='EXP-MG01' THEN 1000 ELSE 2000 END,${householdDay},
          p.id,CASE WHEN e.shortcode='EXP-MG03' THEN 'FTX-MG02' END
        FROM "Entity" e LEFT JOIN "Purchase" p ON p.shortcode=CASE e.shortcode WHEN 'EXP-MG01' THEN 'PUR-MG01' WHEN 'EXP-MG02' THEN 'PUR-MG02' END
        WHERE e.shortcode LIKE 'EXP-MG%';
      INSERT INTO "FinancialTransactionAllocation" ("transactionId","purchaseId","amountMinor")
        SELECT f.id,p.id,800 FROM "FinancialTransaction" f, "Purchase" p
        WHERE f.shortcode='FTX-MG01' AND p.shortcode='PUR-MG01';
      INSERT INTO "QualitySnapshot" ("entityId",kind,"rulesVersion",checks,"computedAt")
        SELECT id,'purchase',1,'{"paperwork_mismatch":"gap","settlement_mismatch":"gap"}','2026-09-02 03:04:05.006'
        FROM "Purchase" WHERE shortcode='PUR-MG01';
    `);
    const ledger = async () =>
      (
        await client.query(`
      SELECT * FROM (
        SELECT 'account' AS entity,to_jsonb(t) AS row FROM "FinancialAccount" t UNION ALL
        SELECT 'transaction',to_jsonb(t) FROM "FinancialTransaction" t UNION ALL
        SELECT 'allocation',to_jsonb(t) FROM "FinancialTransactionAllocation" t UNION ALL
        SELECT 'alias',to_jsonb(t) FROM "FinancialEvidenceAlias" t UNION ALL
        SELECT 'purchase',to_jsonb(t) FROM "Purchase" t UNION ALL
        SELECT 'expense',to_jsonb(t) FROM "Expense" t
      ) ledger ORDER BY entity,row::text
    `)
      ).rows;
    const before = await ledger();
    firstLock = undefined;
    migrationLocks.length = 0;
    await migrateDatabase(migrationDb, {
      through: "20261202114500_publish_money_work_gaps",
    });
    expect(firstLock).toBeDefined();
    expect(
      migrationLocks.filter((query) => query.endsWith("ACCESS EXCLUSIVE MODE")),
    ).toEqual([
      'LOCK TABLE public."ScopeDirty", public."ScopeState" IN ACCESS EXCLUSIVE MODE',
    ]);
    expect(
      migrationLocks.filter((query) => query.endsWith("SHARE MODE")).join(" "),
    ).toContain('public."FinancialTransaction"');
    console.log(
      "synthetic-money-lock-through-commit-ms",
      Math.round((performance.now() - firstLock!) * 10) / 10,
    );
    const scopes = () =>
      client.query<{
        kind: string;
        key: string;
        reason: string;
        delayed: boolean;
        oldEligible: boolean;
      }>(`
      SELECT "scopeKind" AS kind, "scopeKey" AS key, reason, "availableAt" > now() AS delayed,
        ("claimToken" IS NULL OR "claimDeadline" <= now()) IS TRUE AS "oldEligible"
      FROM "ScopeDirty" WHERE starts_with("scopeKey", 'work:') ORDER BY 1,2
    `);
    const pending = (await scopes()).rows;
    expect(pending).toHaveLength(4);
    expect(pending.every((scope) => scope.delayed && !scope.oldEligible)).toBe(
      true,
    );
    expect(await ledger()).toEqual(before);
    const gaps = () =>
      client.query<{
        cohort: string;
        kind: string;
        since: string;
        until: string;
        input: string;
      }>(`
      SELECT gap->>'cohort' AS cohort, gap->>'kind' AS kind, gap->>'since' AS since,
        gap->>'until' AS until, gap->>'input' AS input
      FROM "ScopeState" CROSS JOIN LATERAL jsonb_array_elements(gaps) gap
      WHERE starts_with("scopeKey", 'work:') ORDER BY 1
    `);
    const seeded = (await gaps()).rows;
    expect(seeded).toHaveLength(4);
    await migrateDatabase(drizzle({ client }), {
      through: "20261202172541_consolidate_coordinator_run_pass",
    });
    const visit = () =>
      withInvocationDb(databaseUrl, () =>
        runProductionKernel(db, { budgetMs: 5000 }),
      );
    await client.query(
      `UPDATE "ScopeDirty" SET "availableAt" = now() WHERE starts_with("scopeKey", 'work:')`,
    );
    await visit();
    const published = (await gaps()).rows;
    expect(published).toHaveLength(5);
    expect(published).toEqual(expect.arrayContaining(seeded));
    expect(await ledger()).toEqual(before);
    const wait = published.find(
      ({ cohort }) => cohort === "purchaseFinancialSettlementMismatches",
    );
    expect(wait).toMatchObject({
      kind: "time",
      until: expect.any(String),
      input: expect.stringMatching(/posted statement.*by \d{4}-\d{2}-\d{2}/),
    });
    expect((await scopes()).rows).toMatchObject([
      { reason: "time-gap", delayed: true },
    ]);

    const {
      rows: [member],
    } = await client.query<{ id: string }>(
      `SELECT id FROM "LedgerParty" WHERE shortcode='LPY-MG01'`,
    );
    const owner = parseEntityId("ledgerParty", member!.id);
    const {
      rows: [other],
    } = await client.query<{ id: string }>(
      `SELECT id FROM "LedgerParty" WHERE shortcode='LPY-MG02'`,
    );
    const outsider = parseEntityId("ledgerParty", other!.id);
    const holds = (memberPartyId: typeof owner) =>
      withInvocationDb(databaseUrl, () =>
        needsYou(db, { memberPartyId, entities: ["financialTransaction"] }),
      );
    const reference = (result: Awaited<ReturnType<typeof holds>>) =>
      result.items.filter(({ actions }) =>
        actions.some(({ field }) => field === "transactionReferenceKeeper"),
      );
    expect(reference(await holds(owner))).toHaveLength(1);
    expect(reference(await holds(outsider))).toEqual([]);
    const read = (
      memberPartyId: typeof owner,
      reason: string,
      view: "agent" | "external",
    ) =>
      withInvocationDb(databaseUrl, () =>
        readWorkCauses(db, {
          input: { view, reason: [reason] },
          memberPartyId,
          memberOnly: true,
          recordsOnly: true,
        }),
      );
    for (const cause of [
      "duplicateSpendCandidates",
      "purchasesNotReconciling",
      "financialTransactionAllocationDefects",
    ]) {
      expect((await read(owner, cause, "agent")).causes).toMatchObject([
        { source: cause, count: 1 },
      ]);
      expect((await read(outsider, cause, "agent")).causes).toEqual([]);
    }
    expect(
      (await read(owner, "purchaseFinancialSettlementMismatches", "external"))
        .causes,
    ).toMatchObject([
      { gapKind: "time", workClass: "evidence_wait", count: 1 },
    ]);
    await client.query(`
      UPDATE "FinancialTransaction" SET "transactionDate"=${householdDay}-14 WHERE shortcode='FTX-MG01';
      UPDATE "ScopeDirty" SET "availableAt"=now() WHERE reason='time-gap';
    `);
    await visit();
    expect(
      (await gaps()).rows.find(({ cohort }) => cohort === wait?.cohort),
    ).toMatchObject({
      kind: "decision",
      until: null,
      input: expect.stringContaining("allocations"),
    });
    expect((await scopes()).rows).toEqual([]);
    expect(
      (await read(owner, "purchaseFinancialSettlementMismatches", "agent"))
        .causes,
    ).toMatchObject([
      { gapKind: "decision", workClass: "agent_work", count: 1 },
    ]);
    await client.query(`
      INSERT INTO "Entity" (id,kind,shortcode)
      VALUES (gen_random_uuid(),'financialAccount','FAC-KEEP1');
      INSERT INTO "FinancialAccount" (id,shortcode,name,identity,"sourceAliases")
      SELECT id,shortcode,shortcode,'{"kind":"other"}',
        '[{"source":"synthetic","externalAccountId":"shared","alias":"Synthetic account"}]'
      FROM "Entity" WHERE shortcode = 'FAC-KEEP1';
      UPDATE "FinancialAccount" a SET "sourceAliases" = keeper."sourceAliases"
      FROM "FinancialAccount" keeper WHERE a.shortcode = 'FAC-MG01' AND keeper.shortcode = 'FAC-KEEP1';
      INSERT INTO "RecordKey" ("scopeKind","scopeKey",entity,"naturalKey","entityId")
      SELECT 'bankEvent','synthetic-accepted','financialTransaction','transaction',id
      FROM "FinancialTransaction" WHERE shortcode = 'FTX-MG01';
      INSERT INTO "ScopeDep" ("scopeKind","scopeKey",key) VALUES
        ('bankEvent','synthetic-accepted','index:financialAccount.statementAlias:["external","synthetic","shared"]'),
        ('bankEvent','synthetic-unaccepted','index:financialAccount.statementAlias:["external","synthetic","shared"]');
    `);
    const beforeAliasHandoff = await ledger();
    const through = "20261202200311_publish_account_alias_claims";
    await migrateDatabase(migrationDb, { through });
    const scope = async () =>
      (
        await client.query(`
      SELECT state."scopeKey", state.gaps, dirty."claimToken"
      FROM "ScopeState" state JOIN "ScopeDirty" dirty USING ("scopeKind","scopeKey")
      WHERE state."scopeKind" = 'bankEvent' AND starts_with(state."scopeKey", 'work:account-alias:')
    `)
      ).rows;
    const aliasSeed = await scope();
    expect(aliasSeed).toMatchObject([
      {
        scopeKey: 'work:account-alias:["external","synthetic","shared"]',
        claimToken: "ffffffff-ffff-4fff-bfff-ffffffffffff",
        gaps: [
          {
            holdKind: "identity_ambiguity",
            actions: [
              {
                label: expect.stringMatching(
                  /^Keep on FAC-.* \(\d accepted\)$/,
                ),
              },
              {
                label: expect.stringMatching(
                  /^Keep on FAC-.* \(\d accepted\)$/,
                ),
              },
            ],
          },
        ],
      },
    ]);
    expect(await ledger()).toEqual(beforeAliasHandoff);
    expect(
      (
        await client.query(`
      SELECT "scopeKey" FROM "ScopeDep" WHERE "scopeKey" IN ('synthetic-accepted','synthetic-unaccepted')
    `)
      ).rows,
    ).toEqual([{ scopeKey: "synthetic-unaccepted" }]);
    await migrateDatabase(migrationDb, { through });
    expect(await scope()).toEqual(aliasSeed);
  });
});
