import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { createDatabase } from "~/server/db/database-runtime";
import { relationalSchema } from "~/server/db/schema";
import { inspectScopes, reconcileNow } from "~/server/kernel/api";
import { KeyLedger } from "~/server/kernel/reads";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";
import {
  changesAcceptedInput,
  readScopeHistory,
} from "~/server/kernel/scope-history";

import { migrateDatabase } from "./db-migrate";
import { createPostgresPool } from "./postgres-pool";
import { withMigrationDatabase } from "./test-database-lease";

it("preserves accepted order ownership when changing keys", async () => {
  await withMigrationDatabase(async (client, databaseUrl) => {
    await migrateDatabase(drizzle({ client }), {
      through: "20261203032104_enqueue_held_order_payment_groups",
    });
    await client.query(`
      INSERT INTO "Entity" (id,kind,shortcode)
      VALUES ('20000000-0000-4000-8000-000000000001','vendor','VEN-SYN1'),
        ('20000000-0000-4000-8000-000000000002','vendor','VEN-SYN2'),
        ('20000000-0000-4000-8000-000000000003','ledgerParty','LPY-SYN1'),
        ('20000000-0000-4000-8000-000000000004','ledgerParty','LPY-SYN2'),
        ('20000000-0000-4000-8000-000000000005','email','EML-SYN1');
      INSERT INTO "Vendor" (id,shortcode,name)
      SELECT id,shortcode,'Synthetic Vendor '||shortcode FROM "Entity" WHERE shortcode IN ('VEN-SYN1','VEN-SYN2');
      UPDATE "Entity" SET "deletedAt"='2026-06-15', "mergedIntoId"='20000000-0000-4000-8000-000000000001' WHERE shortcode='VEN-SYN2';
      INSERT INTO "LedgerParty" (id,shortcode,name,kind)
      SELECT id,shortcode,'Synthetic party '||shortcode,'member' FROM "Entity" WHERE shortcode IN ('LPY-SYN1','LPY-SYN2');
      INSERT INTO "Email" (id,shortcode,"ledgerPartyId","mailboxId","messageId",checksum,status)
      VALUES ('20000000-0000-4000-8000-000000000005','EML-SYN1','20000000-0000-4000-8000-000000000003','synthetic','synthetic-1','abc','unsettled');
      INSERT INTO "SourceOrderObservation" (id,"ledgerPartyId","vendorId","emailId","orderKey","sourceKind","sourceExternalKey",
        checksum,"contentFingerprint",extraction,"productBindings","createdAt")
      SELECT ('20000000-0000-4000-8000-00000000000'||capture.n)::uuid,capture.party::uuid,capture.vendor::uuid,
        capture.email::uuid,capture.vendor||'/receipt/'||capture.n,'browser_order','synthetic-'||capture.n,
        repeat(capture.n,64),'synthetic-'||capture.n,
        jsonb_build_object('status','ready','candidate',jsonb_build_object(
          'orderId',capture.printed,'merchant','Synthetic vendor','currency','USD',
          'orderedAt','2026-06-15','printedGrandTotal',45,'lines','[]'::jsonb,'payments','[]'::jsonb
        )), '[]','2026-06-15'
      FROM (VALUES
        ('6','20000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000005','Order #00042-A'),
        ('7','20000000-0000-4000-8000-000000000004','20000000-0000-4000-8000-000000000002',NULL,'00042-a'),
        ('8','20000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000005','00102-Z'),
        ('9','20000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000001',NULL,NULL)
      ) capture(n,party,vendor,email,printed);
      INSERT INTO "ScopeState" ("scopeKind","scopeKey",version,rules,stage)
      VALUES ('purchaseEvent','order:synthetic-unmapped',0,'synthetic','waiting'),
        ('purchaseEvent','20000000-0000-4000-8000-000000000010',0,'synthetic','done');
    `);
    const migration = { through: "20261203035837_vendor_order_identity" };
    await expect(
      migrateDatabase(drizzle({ client }), migration),
    ).rejects.toMatchObject({
      cause: { message: "Order identity: an existing scope cannot be mapped" },
    });
    const legacy =
      "order:20000000-0000-4000-8000-000000000003:20000000-0000-4000-8000-000000000002/order/00102-Z";
    const canonical =
      "order:vendor:20000000-0000-4000-8000-000000000001:00102-Z";
    const locator = "order:20000000-0000-4000-8000-000000000002/receipt/8";
    const retiredPayment =
      "payment:order:20000000-0000-4000-8000-000000000002:00102-Z";
    const survivingPayment =
      "payment:order:20000000-0000-4000-8000-000000000001:00102-Z";
    const token = "scope-decision:purchaseEvent:";
    const purchaseId = "20000000-0000-4000-8000-000000000011";
    const expenseId = "20000000-0000-4000-8000-000000000012";
    const accountId = "20000000-0000-4000-8000-000000000014";
    const chargeId = "20000000-0000-4000-8000-000000000015";
    const askId = "20000000-0000-4000-8000-000000000018";
    await client.query('DELETE FROM "ScopeState" WHERE "scopeKey" = $1', [
      "order:synthetic-unmapped",
    ]);
    await client.query(`
      INSERT INTO "Entity" (id,kind,shortcode)
      VALUES ('${purchaseId}','purchase','PUR-SYN1'), ('${expenseId}','expense','EXP-SYN1');
      INSERT INTO "Entity" (id,kind,shortcode) VALUES
        ('${accountId}','financialAccount','FAC-SYN1'), ('${chargeId}','financialTransaction','FTX-SYN1');
      INSERT INTO "FinancialAccount" (id,shortcode,name,identity,"ledgerPartyId","createdAt","updatedAt")
      VALUES ('${accountId}','FAC-SYN1','Synthetic account','{"kind":"cash"}',
        '20000000-0000-4000-8000-000000000003','2026-06-15','2026-06-15');
      INSERT INTO "FinancialTransaction" (id,shortcode,"accountId",kind,status,"amountMinor",
        "transactionDate","postedDate","createdAt","updatedAt")
      VALUES ('${chargeId}','FTX-SYN1','${accountId}','purchase','posted',4500,
        '2026-06-15','2026-06-15','2026-06-15','2026-06-15');
      INSERT INTO "Purchase" (id,shortcode,"vendorId","orderId",date,"statedTotalMinor","createdAt","updatedAt")
      VALUES ('${purchaseId}','PUR-SYN1','20000000-0000-4000-8000-000000000001','00102-Z','2026-06-15',4500,'2026-06-15','2026-06-15');
      INSERT INTO "Expense" (id,shortcode,"purchaseId",name,date,"costMinor","costType","createdAt","updatedAt")
      VALUES ('${expenseId}','EXP-SYN1','${purchaseId}','Synthetic line','2026-06-15',4500,'materials','2026-06-15','2026-06-15');
      INSERT INTO "ScopeState" ("scopeKind","scopeKey",version,rules,stage)
      VALUES ('purchaseEvent','work:expense:${expenseId}',1,'synthetic','waiting');
      INSERT INTO "FinancialTransactionAllocation" (id,"transactionId","purchaseId","amountMinor","createdAt","updatedAt")
      VALUES ('20000000-0000-4000-8000-000000000016','${chargeId}','${purchaseId}',4500,'2026-06-15','2026-06-15');
      INSERT INTO "ExpenseAttribution" (id,"expenseId",role,"ledgerPartyId",weight,"createdAt","updatedAt")
      VALUES ('20000000-0000-4000-8000-000000000017','${expenseId}','beneficiary',
        '20000000-0000-4000-8000-000000000003',1,'2026-06-15','2026-06-15');
      INSERT INTO "Ask" (id,"inputHash",feature,producer,"promptVersion",input,state,"sentAt","createdAt","updatedAt","availableAt")
      VALUES ('${askId}',repeat('a',64),'synthetic-order','model','fixed',
        '{"selection":"synthetic","outputRevision":"v1"}','unknown','2026-06-15','2026-06-15','2026-06-15','2026-06-15');
      INSERT INTO "AskScope" ("askId","scopeKind","scopeKey","createdAt")
      VALUES ('${askId}','purchaseEvent','${legacy}','2026-06-15');
      INSERT INTO "ScopeState" (
        "scopeKind","scopeKey",version,rules,stage,"reconciliationBasis","reconciledAt"
      ) VALUES ('purchaseEvent','${legacy}',1,'synthetic','done',
        '{"facts":[],"revisions":[["${token}${legacy}",5]],"answers":[]}', '2026-06-16');
      INSERT INTO "KeyRev" (key,rev) VALUES ('${token}${legacy}',5);
      INSERT INTO "ScopeDep" ("scopeKind","scopeKey",key)
      VALUES ('purchaseEvent','${legacy}','${token}${legacy}');
      INSERT INTO "RecordKey" ("scopeKind","scopeKey",entity,"naturalKey","entityId",minted)
      VALUES ('purchaseEvent','${legacy}','purchase','purchase','${purchaseId}',true),
        ('purchaseEvent','${legacy}','expense','line:one','${expenseId}',true);
      INSERT INTO "EvidenceBinding" ("factKind","factId",basis,"eventKey","scopeKind","scopeKey")
      VALUES ('orderObservation','20000000-0000-4000-8000-000000000008','baseline','${legacy}','purchaseEvent','${legacy}');
      INSERT INTO "FactKey" (key,"factKind","factId")
      VALUES ('${legacy}','orderObservation','20000000-0000-4000-8000-000000000008'),
        ('${locator}','orderObservation','20000000-0000-4000-8000-000000000008'),
        ('${retiredPayment}','orderObservation','20000000-0000-4000-8000-000000000008');
      INSERT INTO "Decision" (id,channel,subject,slot,field,kind,value,"actorKind","actorId",at)
      VALUES ('20000000-0000-4000-8000-000000000013','assignment','purchaseEvent:${legacy}',
        'line-record:one','line-record:one','set','"${expenseId}"','member','synthetic','2026-06-15');
    `);
    const collision =
      "order:vendor:20000000-0000-4000-8000-000000000001:00042-A";
    await client.query(`
      CREATE TEMP TABLE collision_fixture AS
      SELECT o.id AS "observationId", p.id AS "purchaseId", p.code, p.printed,
        'order:' || o."ledgerPartyId" || ':' || o."vendorId" || '/order/00042-A' AS scope
      FROM "SourceOrderObservation" o JOIN (VALUES
        ('20000000-0000-4000-8000-000000000006','20000000-0000-4000-8000-000000000019','PUR-SYNA','00042-A'),
        ('20000000-0000-4000-8000-000000000007','20000000-0000-4000-8000-000000000020','PUR-SYNB','00042-a')
      ) p(observation,id,code,printed) ON o.id=p.observation::uuid;
      INSERT INTO "Entity" (id,kind,shortcode) SELECT "purchaseId"::uuid,'purchase',code FROM collision_fixture;
      INSERT INTO "Purchase" (id,shortcode,"vendorId","orderId",date,"createdAt","updatedAt")
      SELECT "purchaseId"::uuid,code,'20000000-0000-4000-8000-000000000001',printed,
        '2026-06-15','2026-06-15','2026-06-15' FROM collision_fixture;
      INSERT INTO "RecordKey" ("scopeKind","scopeKey",entity,"naturalKey","entityId",minted,"createdAt")
      SELECT 'purchaseEvent',scope,'purchase','purchase',"purchaseId"::uuid,true,'2026-06-15' FROM collision_fixture;
      INSERT INTO "EvidenceBinding" ("factKind","factId",basis,"eventKey","scopeKind","scopeKey","createdAt")
      SELECT 'orderObservation',"observationId"::text,'baseline',scope,'purchaseEvent',scope,'2026-06-15' FROM collision_fixture;
      INSERT INTO "FactKey" (key,"factKind","factId","createdAt")
      SELECT scope,'orderObservation',"observationId"::text,'2026-06-15' FROM collision_fixture;
      INSERT INTO "SourceOrderObservation" (id,"vendorId","ledgerPartyId","orderKey","sourceExternalKey",
        extraction,"productBindings",checksum,"contentFingerprint","createdAt")
      SELECT '20000000-0000-4000-8000-000000000021','20000000-0000-4000-8000-000000000001',
        "ledgerPartyId","orderKey",'synthetic-later',extraction,"productBindings",repeat('e',64),
        'synthetic-later','2026-06-17'
      FROM "SourceOrderObservation" WHERE id='20000000-0000-4000-8000-000000000007';
      INSERT INTO "FactKey" (key,"factKind","factId","createdAt")
      VALUES ('order:20000000-0000-4000-8000-000000000004:20000000-0000-4000-8000-000000000001/order/00042-A',
        'orderObservation','20000000-0000-4000-8000-000000000021','2026-06-17');
      INSERT INTO "ScopeDirty" ("scopeKind","scopeKey",lane,reason)
      VALUES ('purchaseEvent','order:20000000-0000-4000-8000-000000000004:20000000-0000-4000-8000-000000000001/order/00042-A',
        'money','follow-up');
    `);
    const readMoney = async () =>
      (
        await client.query(`
        SELECT to_jsonb(p) purchase,to_jsonb(e) expense,to_jsonb(t) charge,
          to_jsonb(a) allocation,to_jsonb(person) attribution,to_jsonb(ask) pending
        FROM "Purchase" p JOIN "Expense" e ON e."purchaseId"=p.id
        JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id
        JOIN "FinancialTransaction" t ON t.id=a."transactionId"
        JOIN "ExpenseAttribution" person ON person."expenseId"=e.id
        JOIN "Ask" ask ON ask.id='${askId}'
        WHERE p.id='${purchaseId}'
      `)
      ).rows;
    const difference = { emits: [{ kind: "purchaseEvent", key: legacy }] };
    await client.query(
      `
      INSERT INTO "Drift" ("scopeKind","scopeKey",version,rules,"proposalHash","inputsHash",difference,"askCount")
      VALUES ('purchaseEvent',$1,1,'synthetic',$2,'synthetic',$3,0)
    `,
      [
        legacy,
        await sha256CanonicalJson(
          jsonSnapshot.parse({ difference, askCount: 0 }),
        ),
        difference,
      ],
    );
    const before = await readMoney();
    const shares = () =>
      client
        .query(`
      SELECT p.* FROM "Purchase" p JOIN collision_fixture f ON f."purchaseId"::uuid=p.id ORDER BY p.id
    `)
        .then(({ rows }) => rows);
    const collidingPurchases = await shares();
    const db = drizzle({ client });
    const predecessor = { kind: "purchaseEvent", key: legacy };
    const prior = (await readScopeHistory(db, [predecessor])).get(legacy)!;
    expect(changesAcceptedInput(prior, new KeyLedger(), predecessor)).toBe(
      false,
    );
    await migrateDatabase(drizzle({ client }), migration);
    expect(await readMoney()).toEqual(before);
    await expect(
      client.query(`
      WITH entity AS (
        INSERT INTO "Entity" (id,kind,shortcode)
        VALUES ('20000000-0000-4000-8000-000000000024','purchase','PUR-DUP1') RETURNING id
      )
      INSERT INTO "Purchase" (id,shortcode,"vendorId","orderId")
      SELECT id,'PUR-DUP1','20000000-0000-4000-8000-000000000001','Order #00102-z' FROM entity
    `),
    ).rejects.toMatchObject({
      code: "23505",
      constraint: "Purchase_vendor_order_identity",
    });
    expect(
      (
        await client.query('SELECT key FROM "FactKey" WHERE key = $1', [
          locator,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await client.query(
          'SELECT 1 FROM archive."VendorOrderRekey" WHERE "tableName" = $1 AND preimage->>\'key\' = $2',
          ["FactKey", locator],
        )
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await client.query(
          'SELECT stage FROM "ScopeState" WHERE "scopeKind" = $1 AND "scopeKey" = $2',
          ["purchaseEvent", `work:expense:${expenseId}`],
        )
      ).rows,
    ).toEqual([{ stage: "waiting" }]);
    expect(await shares()).toEqual(collidingPurchases);
    expect(
      (
        await client.query(`
      SELECT kind FROM "Decision" WHERE channel='identity' AND subject='purchase:20000000-0000-4000-8000-000000000019'
        AND other='purchase:20000000-0000-4000-8000-000000000020'
    `)
      ).rows,
    ).toEqual([]);
    const successor = { kind: "purchaseEvent", key: canonical };
    const history = (await readScopeHistory(db, [successor])).get(canonical)!;
    expect(changesAcceptedInput(history, new KeyLedger(), successor)).toBe(
      false,
    );
    const { rows } = await client.query(
      `
      SELECT s."scopeKey" key, s."reconciliationBasis" basis, r.rev,
        owner."naturalKey" natural, owner."entityId" id, b."eventKey" event
      FROM "ScopeState" s
      JOIN "RecordKey" owner USING ("scopeKind","scopeKey")
      JOIN "ScopeDep" d USING ("scopeKind","scopeKey")
      JOIN "KeyRev" r ON r.key=d.key
      JOIN "EvidenceBinding" b USING ("scopeKind","scopeKey")
      WHERE owner.entity='purchase' AND owner."entityId"=$1
    `,
      [purchaseId],
    );
    expect(rows).toEqual([
      {
        key: canonical,
        basis: { answers: [], facts: [], revisions: [[token + canonical, 5]] },
        rev: "5",
        natural: canonical,
        id: purchaseId,
        event: canonical,
      },
    ]);
    expect(
      (
        await client.query(
          'SELECT "scopeKey" FROM "AskScope" WHERE "askId" = $1',
          [askId],
        )
      ).rows,
    ).toEqual([{ scopeKey: canonical }]);
    const drift = (
      await client.query(
        'SELECT "proposalHash", difference, "askCount" FROM "Drift" WHERE "scopeKey"=$1',
        [canonical],
      )
    ).rows[0];
    expect(drift.difference.emits).toEqual([successor]);
    expect(drift.proposalHash).toBe(
      await sha256CanonicalJson(
        jsonSnapshot.parse({
          difference: drift.difference,
          askCount: drift.askCount,
        }),
      ),
    );
    const pool = createPostgresPool({ connectionString: databaseUrl });
    const query = drizzle({ client: pool, relations: relationalSchema });
    const runtime = createDatabase(() => ({
      client: query,
      withConnection: (operation) => operation(query),
    }));
    try {
      expect(
        await inspectScopes(runtime, "purchaseEvent", [collision]),
      ).toMatchObject([
        {
          desired: {
            gaps: expect.arrayContaining([
              expect.objectContaining({
                holdKind: "duplicate",
                actions: expect.arrayContaining([
                  expect.objectContaining({
                    channel: "assignment",
                    kind: "none",
                  }),
                ]),
              }),
            ]),
          },
        },
      ]);
      for (const _visit of [1, 2]) {
        expect(await reconcileNow(runtime, [successor])).toMatchObject([
          { status: "applied", gaps: [] },
        ]);
        const current = (await readScopeHistory(db, [successor])).get(
          canonical,
        )!;
        expect(current.reconciledAt).toBe(history.reconciledAt);
        expect(current.basis).toEqual(history.basis);
        expect(await readMoney()).toEqual(before);
      }
      const laterCharge = "20000000-0000-4000-8000-000000000025";
      const provisional = "20000000-0000-4000-8000-000000000026";
      const payment = "20000000-0000-4000-8000-000000000027";
      await client.query(`
        INSERT INTO "Entity" (id,kind,shortcode)
        VALUES ('${laterCharge}','financialTransaction','FTX-SYN2'), ('${provisional}','purchase','PUR-SYN2');
        INSERT INTO "FinancialTransaction" (id,shortcode,"accountId",kind,status,"amountMinor","transactionDate","postedDate")
        VALUES ('${laterCharge}','FTX-SYN2','${accountId}','purchase','posted',4500,'2026-06-17','2026-06-17');
        INSERT INTO "Purchase" (id,shortcode,"vendorId",date,"createdAt","updatedAt")
        VALUES ('${provisional}','PUR-SYN2','20000000-0000-4000-8000-000000000001','2026-06-17','2026-06-17','2026-06-17');
        INSERT INTO "RecordKey" ("scopeKind","scopeKey",entity,"naturalKey","entityId",minted)
        VALUES ('purchaseEvent','${laterCharge}','purchase','purchase','${provisional}',true);
        INSERT INTO "PurchasePaymentEvidence" (id,"orderObservationId","amountMinor","evidenceIndex",tender)
        VALUES ('${payment}','20000000-0000-4000-8000-000000000008',4500,0,'unknown');
        INSERT INTO "EvidenceBinding" ("factKind","factId",basis,"eventKey","scopeKind","scopeKey")
        VALUES ('retainedPayment','${payment}','proven','bank:${laterCharge}','purchaseEvent','payment:amount:USD:4500');
      `);
      const charge = { kind: "purchaseEvent", key: laterCharge };
      await reconcileNow(runtime, [charge]);
      await reconcileNow(runtime, [charge]);
      expect(
        (
          await client.query(
            'SELECT "mergedIntoId" FROM "Entity" WHERE id=$1',
            [provisional],
          )
        ).rows,
      ).toEqual([{ mergedIntoId: purchaseId }]);
      const paidBindings = () =>
        client
          .query(
            'SELECT basis, "eventKey", "scopeKey" FROM "EvidenceBinding" WHERE "factId"=$1 ORDER BY basis',
            [payment],
          )
          .then(({ rows }) => rows);
      const settledPayment = await paidBindings();
      expect(settledPayment).toHaveLength(1);
      for (const key of [retiredPayment, survivingPayment])
        await reconcileNow(runtime, [{ kind: "purchaseEvent", key }]);
      expect(await paidBindings()).toEqual(settledPayment);
      const concurrent = await Promise.allSettled(
        ["Order #SYN-CONCURRENT", "syn-concurrent"].map((orderId, index) =>
          pool.query(
            `
            WITH entity AS (
              INSERT INTO "Entity" (id,kind,shortcode) VALUES ($1,'purchase',$2) RETURNING id
            )
            INSERT INTO "Purchase" (id,shortcode,"vendorId","orderId")
            SELECT id,$2,'20000000-0000-4000-8000-000000000001',$3 FROM entity
          `,
            [
              `20000000-0000-4000-8000-00000000003${index}`,
              `PUR-SYNC${index}`,
              orderId,
            ],
          ),
        ),
      );
      expect(
        concurrent.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(concurrent).toContainEqual(
        expect.objectContaining({
          status: "rejected",
          reason: expect.objectContaining({
            code: "23505",
            constraint: "Purchase_vendor_order_identity",
          }),
        }),
      );
    } finally {
      await pool.end();
    }
  });
});
