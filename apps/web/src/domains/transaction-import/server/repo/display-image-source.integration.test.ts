import { entitySchema } from "@cubby/schemas/entity";
import { purchaseSettlementKinds } from "@cubby/schemas/financial-transaction";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { eq, sql, type SQL } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { sourceTransactionDisplayImages } from "~/domains/transaction-import/server/repo/display-image-source";
import { merchantVendorInferences } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  transactionImport,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const voidTransaction = sqlEnumConstant(
  financialTransactionStatus,
  financialTransactionStatus.enum.void,
);

const settlementKindsSql = sql.join(
  purchaseSettlementKinds.map((kind) => sql`${kind}`),
  sql`, `,
);

/**
 * Exact pre-change SQL for `source_merchant_vendors` kept as a reference
 * oracle so row-for-row equality and buffer budgets stay mechanically proven.
 */
function legacySourceMerchantVendorsQuery(refsSql: SQL): SQL {
  return sql`
    WITH ${refsSql},
    source_merchant_vendors AS MATERIALIZED (
      SELECT candidates.* FROM (
        SELECT history.*, count(*) OVER (PARTITION BY "merchantKey") AS "candidateCount"
        FROM (
          WITH transaction_vendor AS (
            SELECT
              ft.id AS "transactionId",
              btrim(regexp_replace(lower(ft.merchant), '\\s+', ' ', 'g')) AS "merchantKey",
              v.id::text AS "vendorId",
              v.shortcode AS "vendorShortcode",
              v.name AS "vendorName",
              max(COALESCE(ft."postedDate", ft."transactionDate")) AS "lastSeenDate"
            FROM "FinancialTransaction" ft
            JOIN "FinancialTransactionAllocation" fta
              ON fta."transactionId" = ft.id AND ${notDeleted("fta")}
            JOIN "Purchase" p
              ON p.id = fta."purchaseId" AND ${notDeleted("p")}
            JOIN "Vendor" v
              ON v.id = p."vendorId" AND ${notDeleted("v")}
            WHERE ${notDeleted("ft")}
              AND ft.status <> ${voidTransaction}
              AND ft."ledgerTransferId" IS NULL
              AND ft.kind IN (${settlementKindsSql})
              AND ft.merchant IS NOT NULL
              AND btrim(regexp_replace(lower(ft.merchant), '\\s+', ' ', 'g')) <> ''
              AND btrim(regexp_replace(lower(ft.merchant), '\\s+', ' ', 'g')) IN (
                SELECT btrim(regexp_replace(lower(record.merchant), '\\s+', ' ', 'g'))
                FROM "SourceTransactionRecord" record
                JOIN refs ON refs."entityId" = record.id
                  AND refs."entityKind" = ${entitySchema.enum.sourceTransactionRecord}
                WHERE ${notDeleted("record")} AND record.merchant IS NOT NULL
              )
            GROUP BY ft.id, btrim(regexp_replace(lower(ft.merchant), '\\s+', ' ', 'g')), v.id, v.shortcode, v.name
            HAVING bool_or(fta."confirmsMerchant")
          )
          SELECT
            "merchantKey",
            "vendorId",
            "vendorShortcode",
            "vendorName",
            count(DISTINCT "transactionId")::int AS "supportingTransactionCount",
            max("lastSeenDate") AS "lastSeenDate"
          FROM transaction_vendor
          GROUP BY "merchantKey", "vendorId", "vendorShortcode", "vendorName"
          ORDER BY
            "merchantKey" ASC,
            count(DISTINCT "transactionId") DESC,
            max("lastSeenDate") DESC NULLS LAST,
            "vendorName" ASC
        ) history
      ) candidates
      WHERE "candidateCount" = 1
    )
    SELECT "merchantKey", "vendorId", "vendorShortcode", "vendorName",
      "supportingTransactionCount", "lastSeenDate", "candidateCount"
    FROM source_merchant_vendors
    ORDER BY "merchantKey", "vendorId"
  `;
}

function currentSourceMerchantVendorsQuery(refsSql: SQL): SQL {
  return sql`
    WITH ${refsSql}
    ${sourceTransactionDisplayImages.dependencies()}
    SELECT "merchantKey", "vendorId", "vendorShortcode", "vendorName",
      "supportingTransactionCount", "lastSeenDate", "candidateCount"
    FROM source_merchant_vendors
    ORDER BY "merchantKey", "vendorId"
  `;
}

type PlanNode = {
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
};

describe("source_merchant_vendors display-image source scoping", () => {
  const ctx = withTestDb();

  async function seedImportBatch() {
    const q = getDb(ctx.db);
    await q
      .insert(externalSource)
      .values({ slug: "monarch", label: "Synthetic Monarch" })
      .onConflictDoNothing();
    const batch = await insert(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic statement batch",
      fingerprint: `fp-${crypto.randomUUID()}`,
    });
    return batch;
  }

  let recSeq = 1;
  async function insertSourceRecord(
    batchId: (typeof transactionImport.$inferSelect)["id"],
    opts: {
      merchant: string | null;
      deletedAt?: Date | null;
      providerIdentity: string;
    },
  ) {
    const q = getDb(ctx.db);
    const id = crypto.randomUUID();
    const shortcode = `STR-EQ${String(recSeq++).padStart(4, "0")}`;
    await q.execute(sql`
      INSERT INTO "Entity" (id, kind, shortcode)
      VALUES (${id}::uuid, ${entitySchema.enum.sourceTransactionRecord}, ${shortcode})
    `);
    await q.execute(sql`
      INSERT INTO "SourceTransactionRecord" (
        id, shortcode, "eventId", "batchId", source, "identityKind", "identityScope",
        "providerIdentity", "accountDescriptor", "rawDescription", merchant,
        "amountMinor", "providerAmountMinor", "statementDate", "factFingerprint", "deletedAt"
      )
      VALUES (
        ${id}::uuid, ${shortcode}, ${id}::uuid, ${batchId}::uuid, ${"monarch"},
        ${"provider"}, 'synthetic-scope', ${opts.providerIdentity}, 'synthetic-card',
        ${opts.merchant ?? "NULL merchant"}, ${opts.merchant}, 1500, -1500,
        DATE '2026-06-01', ${`fp-${opts.providerIdentity}`}, ${opts.deletedAt ?? null}
      )
    `);
    return { id, shortcode };
  }

  it("matches the legacy SQL row-for-row across NULLs, soft deletes, conflicts, and out-of-page merchant history", async () => {
    const q = getDb(ctx.db);
    const batch = await seedImportBatch();
    const partyA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const partyB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
    });
    const bankA = await insert(ctx.db, "financialAccount", {
      name: "Synthetic Card A",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: partyA.id,
    });
    const bankB = await insert(ctx.db, "financialAccount", {
      name: "Synthetic Card B",
      identity: { kind: "credit_card", network: "mastercard" },
      ledgerPartyId: partyB.id,
    });

    const vendorSolo = await insert(ctx.db, "vendor", { name: "Solo Store" });
    const vendorMixed = await insert(ctx.db, "vendor", { name: "Mixed Store" });
    const vendorConflict1 = await insert(ctx.db, "vendor", {
      name: "Conflict Store 1",
    });
    const vendorConflict2 = await insert(ctx.db, "vendor", {
      name: "Conflict Store 2",
    });
    const vendorDeleted = await insert(ctx.db, "vendor", {
      name: "Deleted Store",
      deletedAt: new Date("2026-05-01T00:00:00Z"),
    });
    const vendorNoise = await insert(ctx.db, "vendor", { name: "Noise Store" });

    const makePurchase = (
      vendorId: typeof vendorSolo.id,
      opts?: { deletedAt?: Date | null },
    ) =>
      insert(ctx.db, "purchase", {
        vendorId,
        orderId: `ORD-${crypto.randomUUID().slice(0, 8)}`,
        deletedAt: opts?.deletedAt ?? null,
      });

    // 1. Merchant whose confirming history lies COMPLETELY outside the requested
    // refs (different member's card, older transaction, mixed spacing/casing).
    const pSolo1 = await makePurchase(vendorSolo.id);
    const pSolo2 = await makePurchase(vendorSolo.id);
    const ftSolo1 = await seedBankTransaction(ctx.db, {
      accountId: bankB.id,
      amount: 2500n,
      merchant: "  OUTSIDE   HISTORY  SHOP ",
      kind: "purchase",
      status: "posted",
      transactionDate: "2025-11-10",
    });
    const ftSolo2 = await seedBankTransaction(ctx.db, {
      accountId: bankA.id,
      amount: -1900n,
      merchant: "outside history shop",
      kind: "refund",
      status: "posted",
      transactionDate: "2026-01-15",
    });
    await q.insert(financialTransactionAllocation).values([
      {
        transactionId: ftSolo1.id,
        purchaseId: pSolo1.id,
        amountMinor: 2500n,
        confirmsMerchant: true,
      },
      {
        transactionId: ftSolo2.id,
        purchaseId: pSolo2.id,
        amountMinor: -1900n,
        confirmsMerchant: true,
      },
    ]);

    // 2. Mixed confirmsMerchant: one false + one true to same Vendor -> confirmed;
    // plus a soft-deleted allocation and soft-deleted purchase that must be ignored.
    const pMixedLive1 = await makePurchase(vendorMixed.id);
    const pMixedLive2 = await makePurchase(vendorMixed.id);
    const pMixedDeleted = await makePurchase(vendorMixed.id, {
      deletedAt: new Date("2026-05-02T00:00:00Z"),
    });
    const ftMixed = await seedBankTransaction(ctx.db, {
      accountId: bankA.id,
      amount: 3000n,
      merchant: "Mixed Confirm Merchant",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-02-01",
    });
    await q.insert(financialTransactionAllocation).values([
      {
        transactionId: ftMixed.id,
        purchaseId: pMixedLive1.id,
        amountMinor: 1000n,
        confirmsMerchant: false,
      },
      {
        transactionId: ftMixed.id,
        purchaseId: pMixedLive2.id,
        amountMinor: 2000n,
        confirmsMerchant: true,
      },
    ]);

    // Soft-deleted purchase with confirmsMerchant=true + live purchase with confirmsMerchant=false
    // must NOT confirm the merchant.
    const ftDeletedConfirm = await seedBankTransaction(ctx.db, {
      accountId: bankA.id,
      amount: 1200n,
      merchant: "Deleted Confirm Only",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-02-05",
    });
    await q.insert(financialTransactionAllocation).values([
      {
        transactionId: ftDeletedConfirm.id,
        purchaseId: pMixedDeleted.id,
        amountMinor: 600n,
        confirmsMerchant: true,
      },
      {
        transactionId: ftDeletedConfirm.id,
        purchaseId: pMixedLive1.id,
        amountMinor: 600n,
        confirmsMerchant: false,
      },
    ]);

    // 3. Ambiguous merchant confirmed to 2 live Vendors -> excluded from suggested.
    const pConf1 = await makePurchase(vendorConflict1.id);
    const pConf2 = await makePurchase(vendorConflict2.id);
    const ftConf1 = await seedBankTransaction(ctx.db, {
      accountId: bankA.id,
      amount: 4000n,
      merchant: "Ambiguous Plaza",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-03-01",
    });
    const ftConf2 = await seedBankTransaction(ctx.db, {
      accountId: bankB.id,
      amount: 4200n,
      merchant: "ambiguous   plaza",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-03-02",
    });
    await q.insert(financialTransactionAllocation).values([
      {
        transactionId: ftConf1.id,
        purchaseId: pConf1.id,
        amountMinor: 4000n,
        confirmsMerchant: true,
      },
      {
        transactionId: ftConf2.id,
        purchaseId: pConf2.id,
        amountMinor: 4200n,
        confirmsMerchant: true,
      },
    ]);

    // 4. Void, soft-deleted FT, soft-deleted Vendor, non-settlement transfer, NULL dates.
    const pDelVendor = await makePurchase(vendorDeleted.id);
    const ftDelVendor = await seedBankTransaction(ctx.db, {
      accountId: bankA.id,
      amount: 900n,
      merchant: "Deleted Vendor Merchant",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-03-03",
    });
    await q.insert(financialTransactionAllocation).values({
      transactionId: ftDelVendor.id,
      purchaseId: pDelVendor.id,
      amountMinor: 900n,
      confirmsMerchant: true,
    });

    const ftVoid = await seedBankTransaction(ctx.db, {
      accountId: bankA.id,
      amount: 900n,
      merchant: "Void Only Merchant",
      kind: "purchase",
      status: "void",
      transactionDate: "2026-03-04",
    });
    await q.insert(financialTransactionAllocation).values({
      transactionId: ftVoid.id,
      purchaseId: pSolo1.id,
      amountMinor: 900n,
      confirmsMerchant: true,
    });

    const ftNullDates = await seedBankTransaction(ctx.db, {
      accountId: bankA.id,
      amount: 800n,
      merchant: "Null Date Merchant",
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-03-05",
    });
    await q
      .update(financialTransaction)
      .set({ transactionDate: null, postedDate: null })
      .where(eq(financialTransaction.id, ftNullDates.id));
    await q.insert(financialTransactionAllocation).values({
      transactionId: ftNullDates.id,
      purchaseId: pSolo1.id,
      amountMinor: 800n,
      confirmsMerchant: true,
    });

    // 5. Unrelated noise merchant NOT in requested refs.
    const pNoise = await makePurchase(vendorNoise.id);
    const ftNoise = await seedBankTransaction(ctx.db, {
      accountId: bankA.id,
      amount: 500n,
      merchant: "Unrequested Noise Merchant",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-03-06",
    });
    await q.insert(financialTransactionAllocation).values({
      transactionId: ftNoise.id,
      purchaseId: pNoise.id,
      amountMinor: 500n,
      confirmsMerchant: true,
    });

    // Requested SourceTransactionRecords covering every case + NULL/blank/deleted.
    const recOutside = await insertSourceRecord(batch.id, {
      merchant: "Outside History Shop",
      providerIdentity: "outside-1",
    });
    const recMixed = await insertSourceRecord(batch.id, {
      merchant: "  mixed confirm   merchant ",
      providerIdentity: "mixed-1",
    });
    const recDeletedConfirm = await insertSourceRecord(batch.id, {
      merchant: "Deleted Confirm Only",
      providerIdentity: "del-confirm-1",
    });
    const recAmbiguous = await insertSourceRecord(batch.id, {
      merchant: "Ambiguous Plaza",
      providerIdentity: "ambig-1",
    });
    const recDeletedVendor = await insertSourceRecord(batch.id, {
      merchant: "Deleted Vendor Merchant",
      providerIdentity: "del-vendor-1",
    });
    const recVoid = await insertSourceRecord(batch.id, {
      merchant: "Void Only Merchant",
      providerIdentity: "void-1",
    });
    const recNullDates = await insertSourceRecord(batch.id, {
      merchant: "Null Date Merchant",
      providerIdentity: "null-date-1",
    });
    const recNullMerchant = await insertSourceRecord(batch.id, {
      merchant: null,
      providerIdentity: "null-merch-1",
    });
    const recBlankMerchant = await insertSourceRecord(batch.id, {
      merchant: "   ",
      providerIdentity: "blank-merch-1",
    });
    const recSoftDeleted = await insertSourceRecord(batch.id, {
      merchant: "Unrequested Noise Merchant",
      deletedAt: new Date("2026-05-03T00:00:00Z"),
      providerIdentity: "soft-del-rec-1",
    });

    const requestedRefs = [
      recOutside,
      recMixed,
      recDeletedConfirm,
      recAmbiguous,
      recDeletedVendor,
      recVoid,
      recNullDates,
      recNullMerchant,
      recBlankMerchant,
      recSoftDeleted,
    ];
    const refsSql = sql`refs("entityKind", "entityId", "refKey") AS MATERIALIZED (
      VALUES ${sql.join(
        requestedRefs.map(
          (r) =>
            sql`(${entitySchema.enum.sourceTransactionRecord}::text, ${r.id}::uuid, ${`sourceTransactionRecord:${r.id}`}::text)`,
        ),
        sql`, `,
      )}
    )`;

    const [legacy, current] = await Promise.all([
      q.execute<Record<string, unknown>>(
        legacySourceMerchantVendorsQuery(refsSql),
      ),
      q.execute<Record<string, unknown>>(
        currentSourceMerchantVendorsQuery(refsSql),
      ),
    ]);

    expect(current.rows).toEqual(legacy.rows);
    expect(current.rows).toEqual([
      expect.objectContaining({
        merchantKey: "mixed confirm merchant",
        vendorShortcode: vendorMixed.shortcode,
        supportingTransactionCount: 1,
      }),
      expect.objectContaining({
        merchantKey: "null date merchant",
        vendorShortcode: vendorSolo.shortcode,
        supportingTransactionCount: 1,
        lastSeenDate: null,
      }),
      expect.objectContaining({
        merchantKey: "outside history shop",
        vendorShortcode: vendorSolo.shortcode,
        supportingTransactionCount: 2,
      }),
    ]);

    // Also verify `merchantVendorInferences` agrees on ambiguous and confirmed labels.
    const inferred = await merchantVendorInferences(ctx.db, [
      "Outside History Shop",
      "Ambiguous Plaza",
      "Deleted Confirm Only",
    ]);
    expect(inferred.get("outside history shop")?.status).toBe("suggested");
    expect(inferred.get("ambiguous plaza")?.status).toBe("ambiguous");
    expect(inferred.get("deleted confirm only")?.status).toBe("none");
  });

  it("stays within buffer budget for a 200-ref page on a populated transaction history", async () => {
    const q = getDb(ctx.db);
    const batch = await seedImportBatch();
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Perf Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const bank = await insert(ctx.db, "financialAccount", {
      name: "Synthetic Perf Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const hotVendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Hot Vendor",
    });
    const noiseVendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Noise Vendor",
    });

    // Seed 6,000 FinancialTransactions + Allocations + Purchases:
    // 1,500 across 5 hot merchants + 4,500 across 300 unrelated noise merchants.
    await q.execute(sql`
      WITH series AS (
        SELECT g, gen_random_uuid() AS ft_id, gen_random_uuid() AS p_id,
          'FTX-SMV' || lpad(g::text, 5, '0') AS ft_code,
          'PUR-SMV' || lpad(g::text, 5, '0') AS p_code,
          CASE WHEN g <= 1500 THEN 'Hot Merchant ' || (g % 5)
               ELSE 'Noise Merchant ' || (g % 300) END AS merchant,
          CASE WHEN g <= 1500 THEN ${hotVendor.id}::uuid ELSE ${noiseVendor.id}::uuid END AS vendor_id
        FROM generate_series(1, 6000) g
      ),
      ins_e1 AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT ft_id, ${entitySchema.enum.financialTransaction}, ft_code FROM series
      ),
      ins_e2 AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT p_id, ${entitySchema.enum.purchase}, p_code FROM series
      ),
      ins_p AS (
        INSERT INTO "Purchase" (id, shortcode, "vendorId", "orderId")
        SELECT p_id, p_code, vendor_id, 'SYN-ORD-' || g FROM series
      ),
      ins_ft AS (
        INSERT INTO "FinancialTransaction" (id, shortcode, "accountId", "amountMinor", merchant, kind, status, "transactionDate")
        SELECT ft_id, ft_code, ${bank.id}::uuid, 1000, merchant, ${"purchase"}, ${financialTransactionStatus.enum.posted}, DATE '2026-01-01' + (g % 300)
        FROM series
      )
      INSERT INTO "FinancialTransactionAllocation" ("transactionId", "purchaseId", "amountMinor", "confirmsMerchant")
      SELECT ft_id, p_id, 1000, true FROM series
    `);

    // Seed 1,500 SourceTransactionRecords; request a 200-ref page covering the 5 hot merchants.
    const { rows: pageRows } = await q.execute<{ id: string }>(sql`
      WITH series AS (
        SELECT g, gen_random_uuid() AS rec_id,
          'STR-SMV' || lpad(g::text, 5, '0') AS rec_code,
          CASE WHEN g <= 200 THEN 'Hot Merchant ' || (g % 5)
               ELSE 'Noise Merchant ' || (g % 300) END AS merchant
        FROM generate_series(1, 1500) g
      ),
      ins_e AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT rec_id, ${entitySchema.enum.sourceTransactionRecord}, rec_code FROM series
      ),
      ins_r AS (
        INSERT INTO "SourceTransactionRecord" (
          id, shortcode, "eventId", "batchId", source, "identityKind", "identityScope", "providerIdentity",
          "accountDescriptor", "rawDescription", merchant, "amountMinor", "providerAmountMinor", "statementDate",
          "factFingerprint"
        )
        SELECT rec_id, rec_code, rec_id, ${batch.id}::uuid, ${"monarch"}, ${"provider"}, 'perf-scope', 'prov-' || g,
          'card-1', 'desc-' || g, merchant, 1000, -1000, DATE '2026-06-01', 'fp-perf-' || g
        FROM series
        RETURNING id, merchant
      )
      SELECT id FROM ins_r WHERE merchant LIKE 'Hot%' LIMIT 200
    `);

    await q.execute(
      sql`ANALYZE "FinancialTransaction", "FinancialTransactionAllocation", "Purchase", "Vendor", "SourceTransactionRecord", "Entity"`,
    );

    const refsSql = sql`refs("entityKind", "entityId", "refKey") AS MATERIALIZED (
      VALUES ${sql.join(
        pageRows.map(
          (r) =>
            sql`(${entitySchema.enum.sourceTransactionRecord}::text, ${r.id}::uuid, ${`sourceTransactionRecord:${r.id}`}::text)`,
        ),
        sql`, `,
      )}
    )`;

    const explainBuffers = async (query: SQL) => {
      const { rows } = await q.execute<{
        "QUERY PLAN": [{ Plan: PlanNode }];
      }>(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
      const plan = rows[0]!["QUERY PLAN"][0].Plan;
      return (
        (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0)
      );
    };

    const legacyQuery = legacySourceMerchantVendorsQuery(refsSql);
    const currentQuery = currentSourceMerchantVendorsQuery(refsSql);

    // Confirm row-for-row equality on the populated dataset too.
    const [legacyRes, currentRes] = await Promise.all([
      q.execute<Record<string, unknown>>(legacyQuery),
      q.execute<Record<string, unknown>>(currentQuery),
    ]);
    expect(currentRes.rows).toEqual(legacyRes.rows);
    expect(currentRes.rows).toHaveLength(5);

    const legacyBuffers = await explainBuffers(legacyQuery);
    const currentBuffers = await explainBuffers(currentQuery);
    expect(currentBuffers).toBeLessThan(legacyBuffers);
    expect(legacyBuffers / currentBuffers).toBeGreaterThanOrEqual(5);
  });
});
