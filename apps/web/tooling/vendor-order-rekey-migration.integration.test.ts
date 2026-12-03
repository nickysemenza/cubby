import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { createDatabase } from "~/server/db/database-runtime";
import { relationalSchema } from "~/server/db/schema";
import { reconcileNow } from "~/server/kernel/api";
import { KeyLedger } from "~/server/kernel/reads";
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
        ('8','20000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000005','00102-Z'),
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
      "order:20000000-0000-4000-8000-000000000003:20000000-0000-4000-8000-000000000001/order/00102-Z";
    const canonical =
      "order:vendor:20000000-0000-4000-8000-000000000001:00102-Z";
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
      INSERT INTO "FinancialTransactionAllocation" (id,"transactionId","purchaseId","amountMinor","createdAt","updatedAt")
      VALUES ('20000000-0000-4000-8000-000000000016','${chargeId}','${purchaseId}',4500,'2026-06-15','2026-06-15');
      INSERT INTO "ExpenseAttribution" (id,"expenseId",role,"ledgerPartyId",weight,"createdAt","updatedAt")
      VALUES ('20000000-0000-4000-8000-000000000017','${expenseId}','beneficiary',
        '20000000-0000-4000-8000-000000000003',1,'2026-06-15','2026-06-15');
      INSERT INTO "Ask" (id,"inputHash",feature,producer,"promptVersion",input,state,"sentAt","createdAt","updatedAt")
      VALUES ('${askId}',repeat('a',64),'synthetic-order','model','fixed',
        '{"selection":"synthetic","outputRevision":"v1"}','unknown','2026-06-15','2026-06-15','2026-06-15');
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
      VALUES ('${legacy}','orderObservation','20000000-0000-4000-8000-000000000008');
      INSERT INTO "Decision" (id,channel,subject,slot,field,kind,value,"actorKind","actorId",at)
      VALUES ('20000000-0000-4000-8000-000000000013','assignment','purchaseEvent:${legacy}',
        'line-record:one','line-record:one','set','"${expenseId}"','member','synthetic','2026-06-15');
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
    const before = await readMoney();
    const db = drizzle({ client });
    const predecessor = { kind: "purchaseEvent", key: legacy };
    const prior = (await readScopeHistory(db, [predecessor])).get(legacy)!;
    expect(changesAcceptedInput(prior, new KeyLedger(), predecessor)).toBe(
      false,
    );
    await migrateDatabase(drizzle({ client }), migration);
    expect(await readMoney()).toEqual(before);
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
    const pool = createPostgresPool({ connectionString: databaseUrl });
    const query = drizzle({ client: pool, relations: relationalSchema });
    const runtime = createDatabase(() => ({
      client: query,
      withConnection: (operation) => operation(query),
    }));
    try {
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
    } finally {
      await pool.end();
    }
  });
});
