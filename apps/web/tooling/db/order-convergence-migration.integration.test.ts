import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

it("preserves nonempty cursors, Vendor Account choices and retired order observations", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261204221848_drop_mail_discovery_triggers",
    });
    const cursor = {
      newestOrderAt: "2025-01-01T00:00:00Z",
      orderIdsOnNewestDate: ["synthetic-42"],
      backfillBeforeOrderAt: null,
      earliestAvailableOrderAt: null,
    };
    await client.query(`INSERT INTO "Entity" (id,kind,shortcode) VALUES
      (gen_random_uuid(),'vendor','VEN-ABCDE'),(gen_random_uuid(),'ledgerParty','LPY-ABCDE'),
      (gen_random_uuid(),'vendorAccount','VACCT-ABCDE'),(gen_random_uuid(),'run','RUN-ABCDE')`);
    const {
      rows: [account],
    } = await client.query(
      `
      WITH seller AS (INSERT INTO "Vendor" (id,shortcode, name) SELECT id,shortcode,'Synthetic seller' FROM "Entity" WHERE shortcode='VEN-ABCDE' RETURNING id),
      party AS (INSERT INTO "LedgerParty" (id,shortcode,name,kind) SELECT id,shortcode,'Synthetic member','member' FROM "Entity" WHERE shortcode='LPY-ABCDE' RETURNING id)
      INSERT INTO "VendorAccount" (id,shortcode, "vendorId", "ledgerPartyId", cursor, "standingMailPurchaser")
      SELECT e.id,e.shortcode,seller.id,party.id,$1,true FROM seller,party,"Entity" e WHERE e.shortcode='VACCT-ABCDE' RETURNING id, "vendorId"`,
      [cursor],
    );
    await client.query(
      `INSERT INTO "SourceOrderObservation" ("vendorId","orderKey",checksum,extraction,"productBindings","contentFingerprint")
      VALUES ($1,'synthetic-order',repeat('a',64),'{}','[]','synthetic')`,
      [account.vendorId],
    );
    const mail = {
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-message",
      checksum: "a".repeat(64),
    };
    const result = {
      pending: true,
      identity: "synthetic-digest",
      proposal: { mail, products: [] },
    };
    await client.query(`INSERT INTO "Run" (id, shortcode, purpose, trigger, "actorName","actorEmail","actorUserId")
      SELECT id,shortcode,'file_import','manual','Synthetic user','synthetic@example.invalid','cubby-system' FROM "Entity" WHERE shortcode='RUN-ABCDE'`);
    await client.query(
      `INSERT INTO "RunOperation" ("runId","operationId",kind,"inputFingerprint",result)
      SELECT id,'synthetic-attempt','mail_extraction_attempt','synthetic',$1 FROM "Run"`,
      [result],
    );
    await migrateDatabase(db, { through: "20261205004052_order_convergence" });
    await migrateDatabase(db, { through: "20261205013557_shop_order_sync" });
    expect(
      (await client.query('SELECT count(*)::int AS n FROM "ShopOrder"')).rows,
    ).toEqual([{ n: 0 }]);
    expect(
      (await client.query('SELECT result FROM "RunOperation"')).rows,
    ).toEqual([
      {
        result: {
          ...result,
          proposal: { source: { ...mail, kind: "mail" }, products: [] },
        },
      },
    ]);
    expect(
      (await client.query('SELECT * FROM archive."VendorAccountOrderCursor"'))
        .rows,
    ).toEqual([{ id: account.id, cursor }]);
    expect(
      (
        await client.query(
          'SELECT "standingMailPurchaser" FROM "VendorAccount" WHERE id=$1',
          [account.id],
        )
      ).rows,
    ).toEqual([{ standingMailPurchaser: true }]);
    expect(
      (
        await client.query(
          'SELECT "sourceKind","orderScopeKey" FROM "SourceOrderObservation"',
        )
      ).rows,
    ).toEqual([{ sourceKind: "browser_order", orderScopeKey: null }]);
  });
});
