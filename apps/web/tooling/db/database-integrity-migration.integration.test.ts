import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { type DatabaseLease, leaseDatabase } from "../test/test-database-lease";
import { migrateThrough } from "./migration-test-helpers";
import { createPostgresPool } from "./postgres-pool";

const MIGRATION = "20270102180331_database_integrity_and_leases";

describe("database_integrity_and_leases Wave 1 constraints", () => {
  let lease: DatabaseLease;
  let pool: Pool;

  beforeAll(async () => {
    const leased = await leaseDatabase("migration", async () => {});
    lease = leased.lease;
    pool = createPostgresPool({ connectionString: lease.databaseUrl });
    const db = drizzle({ client: pool, paramsInErrors: true });
    await migrateThrough(db, MIGRATION);
    // Re-running is an idempotent no-op (including post-tx concurrent indexes).
    await migrateThrough(db, MIGRATION);
  });

  afterAll(async () => {
    await pool?.end();
    await lease?.close();
  });

  it("enforces AiUsage_entity_pair_check for half-null, both-null, and valid entity pairs", async () => {
    const productId = "11111111-1111-4111-8111-111111111101";
    await pool.query(
      `INSERT INTO "Entity" (id, kind, shortcode) VALUES ($1, 'product', 'PRD-AIU1')`,
      [productId],
    );

    // Rejects (entityId, NULL)
    await expect(
      pool.query(
        `INSERT INTO "AiUsage" (feature, provider, model, operation, "durationMs", "entityId", "entityKind")
         VALUES ('synthetic-feat', 'synthetic', 'syn-model', 'generate', 10, $1, NULL)`,
        [productId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "AiUsage_entity_pair_check",
    });

    // Rejects (NULL, 'product')
    await expect(
      pool.query(
        `INSERT INTO "AiUsage" (feature, provider, model, operation, "durationMs", "entityId", "entityKind")
         VALUES ('synthetic-feat', 'synthetic', 'syn-model', 'generate', 10, NULL, 'product')`,
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "AiUsage_entity_pair_check",
    });

    // Accepts (NULL, NULL)
    const bothNull = await pool.query(
      `INSERT INTO "AiUsage" (feature, provider, model, operation, "durationMs", "entityId", "entityKind")
       VALUES ('synthetic-feat', 'synthetic', 'syn-model', 'generate', 10, NULL, NULL)`,
    );
    expect(bothNull.rowCount).toBe(1);

    // Accepts valid (entityId, entityKind) pair
    const validPair = await pool.query(
      `INSERT INTO "AiUsage" (feature, provider, model, operation, "durationMs", "entityId", "entityKind")
       VALUES ('synthetic-feat', 'synthetic', 'syn-model', 'generate', 10, $1, 'product')`,
      [productId],
    );
    expect(validPair.rowCount).toBe(1);
  });

  it("enforces AiAnalysis_active_key across live global rows with NULL entityId while allowing soft-deleted rows", async () => {
    const insertGlobal = (deletedAt: string | null) =>
      pool.query(
        `INSERT INTO "AiAnalysis" (
           "entityKind", "entityId", feature, provider, "resultSchemaRevision",
           model, "promptVersion", "inputFingerprint", result, "deletedAt"
         )
         VALUES ('global', NULL, 'syn-global', NULL, NULL, 'syn-model', 'v1', 'syn-fp-1', '{}'::jsonb, $1)`,
        [deletedAt],
      );

    await expect(insertGlobal(null)).resolves.toMatchObject({ rowCount: 1 });

    // Duplicate live global row with NULL entityId/provider/resultSchemaRevision fails.
    await expect(insertGlobal(null)).rejects.toMatchObject({
      code: "23505",
      constraint: "AiAnalysis_active_key",
    });

    // Soft-deleted row alongside the live row is allowed.
    await expect(insertGlobal("2026-01-01T00:00:00Z")).resolves.toMatchObject({
      rowCount: 1,
    });
  });

  it("enforces ProductCategory_root_name_key for live roots while allowing distinct names or sibling parents", async () => {
    const root1 = "22222222-2222-4222-8222-222222222201";
    const rootDup = "22222222-2222-4222-8222-222222222202";
    const root2 = "22222222-2222-4222-8222-222222222203";
    const rootDeleted = "22222222-2222-4222-8222-222222222204";
    const child1 = "22222222-2222-4222-8222-222222222205";
    const child2 = "22222222-2222-4222-8222-222222222206";

    await pool.query(
      `INSERT INTO "Entity" (id, kind, shortcode) VALUES
        ($1, 'productCategory', 'CAT-SYN1'),
        ($2, 'productCategory', 'CAT-SYN2'),
        ($3, 'productCategory', 'CAT-SYN3'),
        ($4, 'productCategory', 'CAT-SYN4'),
        ($5, 'productCategory', 'CAT-SYN5'),
        ($6, 'productCategory', 'CAT-SYN6')`,
      [root1, rootDup, root2, rootDeleted, child1, child2],
    );

    await pool.query(
      `INSERT INTO "ProductCategory" (id, shortcode, name, "parentId")
       VALUES ($1, 'CAT-SYN1', 'Synthetic Root', NULL)`,
      [root1],
    );

    // Rejects duplicate live root category name with parentId IS NULL
    await expect(
      pool.query(
        `INSERT INTO "ProductCategory" (id, shortcode, name, "parentId")
         VALUES ($1, 'CAT-SYN2', 'Synthetic Root', NULL)`,
        [rootDup],
      ),
    ).rejects.toMatchObject({
      code: "23505",
      constraint: "ProductCategory_root_name_key",
    });

    // Allows distinct live root name and soft-deleted duplicate root
    await pool.query(
      `INSERT INTO "ProductCategory" (id, shortcode, name, "parentId")
       VALUES ($1, 'CAT-SYN3', 'Synthetic Other Root', NULL)`,
      [root2],
    );
    await pool.query(
      `INSERT INTO "ProductCategory" (id, shortcode, name, "parentId", "deletedAt")
       VALUES ($1, 'CAT-SYN4', 'Synthetic Root', NULL, now())`,
      [rootDeleted],
    );

    // Allows matching child names under different parents
    await pool.query(
      `INSERT INTO "ProductCategory" (id, shortcode, name, "parentId") VALUES
        ($1, 'CAT-SYN5', 'Synthetic Child', $3),
        ($2, 'CAT-SYN6', 'Synthetic Child', $4)`,
      [child1, child2, root1, root2],
    );
  });

  it("enforces btrim whitespace rules on Vendor, LedgerSourceClaim, MealFoodEntry, and MealRecipePortion", async () => {
    const vendor1 = "33333333-3333-4333-8333-333333333301";
    const vendorDup = "33333333-3333-4333-8333-333333333302";
    const expenseId = "33333333-3333-4333-8333-333333333303";
    const mealId = "33333333-3333-4333-8333-333333333304";
    const partyId = "33333333-3333-4333-8333-333333333305";
    const ingredientId = "33333333-3333-4333-8333-333333333306";
    const recipeId = "33333333-3333-4333-8333-333333333307";
    const mealRecipeId = "33333333-3333-4333-8333-333333333308";

    await pool.query(`
      INSERT INTO "ExternalSource" (slug, label) VALUES ('synthetic-btrim', 'Synthetic Btrim');
    `);
    await pool.query(
      `INSERT INTO "Entity" (id, kind, shortcode) VALUES
        ($1, 'vendor', 'VEN-BT1'),
        ($2, 'vendor', 'VEN-BT2'),
        ($3, 'expense', 'EXP-BT1'),
        ($4, 'meal', 'MEL-BT1'),
        ($5, 'ledgerParty', 'LPY-BT1'),
        ($6, 'ingredient', 'ING-BT1'),
        ($7, 'recipe', 'RCP-BT1')`,
      [vendor1, vendorDup, expenseId, mealId, partyId, ingredientId, recipeId],
    );

    // Vendor_name_live_key rejects tab/newline-padded duplicate live vendor names
    await pool.query(
      `INSERT INTO "Vendor" (id, shortcode, name) VALUES ($1, 'VEN-BT1', 'Synthetic Corner Store')`,
      [vendor1],
    );
    await expect(
      pool.query(
        `INSERT INTO "Vendor" (id, shortcode, name) VALUES ($1, 'VEN-BT2', E'\\t synthetic corner store \\r\\n')`,
        [vendorDup],
      ),
    ).rejects.toMatchObject({
      code: "23505",
      constraint: "Vendor_name_live_key",
    });

    // LedgerSourceClaim rejects tab/newline-only reconciliationNote
    await pool.query(
      `INSERT INTO "Expense" (id, shortcode, name, "costType")
       VALUES ($1, 'EXP-BT1', 'Synthetic Expense', 'materials')`,
      [expenseId],
    );
    await expect(
      pool.query(
        `INSERT INTO "LedgerSourceClaim" (
           "expenseId", source, "sourceKey", "sourceKeyVersion", "normalizedEvidence",
           "targetAmountMinor", "reconciliationDecision", "reconciliationNote"
         )
         VALUES ($1, 'synthetic-btrim', 'syn-key-1', 1, '{"amount":1}'::jsonb, 105, 'accept_target_amount', E'\\t\\r\\n')`,
        [expenseId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "LedgerSourceClaim_reconciliation_check",
    });
    await expect(
      pool.query(
        `INSERT INTO "LedgerSourceClaim" (
           "expenseId", source, "sourceKey", "sourceKeyVersion", "normalizedEvidence",
           "targetAmountMinor", "reconciliationDecision", "reconciliationNote"
         )
         VALUES ($1, 'synthetic-btrim', 'syn-key-1', 1, '{"amount":1}'::jsonb, 105, 'accept_target_amount', 'Synthetic rounding note')`,
        [expenseId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });

    // MealFoodEntry rejects tab/newline-only manual name and tab-padded amountUnit
    await pool.query(
      `INSERT INTO "Meal" (id, shortcode, date) VALUES ($1, 'MEL-BT1', DATE '2026-06-01')`,
      [mealId],
    );
    await pool.query(
      `INSERT INTO "LedgerParty" (id, shortcode, name, kind) VALUES ($1, 'LPY-BT1', 'Synthetic Member', 'member')`,
      [partyId],
    );
    await pool.query(
      `INSERT INTO "Ingredient" (id, shortcode, name) VALUES ($1, 'ING-BT1', 'Synthetic Oats')`,
      [ingredientId],
    );
    await expect(
      pool.query(
        `INSERT INTO "MealFoodEntry" ("mealId", "ledgerPartyId", "sourceKind", name, nutrients)
         VALUES ($1, $2, 'manual', E'\\t\\r\\n', '{"calories":100}'::jsonb)`,
        [mealId, partyId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "MealFoodEntry_source_check",
    });
    await expect(
      pool.query(
        `INSERT INTO "MealFoodEntry" ("mealId", "ledgerPartyId", "sourceKind", "ingredientId", "amountValue", "amountUnit")
         VALUES ($1, $2, 'ingredient', $3, 50, E'\\tg\\n')`,
        [mealId, partyId, ingredientId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "MealFoodEntry_amount_check",
    });
    await expect(
      pool.query(
        `INSERT INTO "MealFoodEntry" ("mealId", "ledgerPartyId", "sourceKind", name, nutrients, "amountValue", "amountUnit")
         VALUES ($1, $2, 'manual', 'Synthetic Snack', '{"calories":100}'::jsonb, 1, 'serving')`,
        [mealId, partyId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });

    // MealRecipePortion rejects tab/newline-only and tab-padded amountUnit
    await pool.query(
      `INSERT INTO "Recipe" (id, shortcode, name) VALUES ($1, 'RCP-BT1', 'Synthetic Soup')`,
      [recipeId],
    );
    await pool.query(
      `INSERT INTO "MealRecipe" (id, "mealId", "recipeId") VALUES ($1, $2, $3)`,
      [mealRecipeId, mealId, recipeId],
    );
    await expect(
      pool.query(
        `INSERT INTO "MealRecipePortion" ("mealRecipeId", "mealId", "ledgerPartyId", "amountValue", "amountUnit")
         VALUES ($1, $2, $3, 1, E'\\t\\r\\n')`,
        [mealRecipeId, mealId, partyId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "MealRecipePortion_amount_check",
    });
    await expect(
      pool.query(
        `INSERT INTO "MealRecipePortion" ("mealRecipeId", "mealId", "ledgerPartyId", "amountValue", "amountUnit")
         VALUES ($1, $2, $3, 1, E'\\tbowl\\n')`,
        [mealRecipeId, mealId, partyId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "MealRecipePortion_amount_check",
    });
    await expect(
      pool.query(
        `INSERT INTO "MealRecipePortion" ("mealRecipeId", "mealId", "ledgerPartyId", "amountValue", "amountUnit")
         VALUES ($1, $2, $3, 1, 'bowl')`,
        [mealRecipeId, mealId, partyId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it("enforces ON DELETE RESTRICT on ShipmentItem.productId and BrowserRepairProposal parent FKs", async () => {
    const userId = "synthetic-restrict-user";
    const proposalUserId = "synthetic-restrict-proposal-user";
    const partyId = "44444444-4444-4444-8444-444444444401";
    const productShipId = "44444444-4444-4444-8444-444444444402";
    const productPropId = "44444444-4444-4444-8444-444444444403";
    const shipmentId = "44444444-4444-4444-8444-444444444404";
    const captureId = "44444444-4444-4444-8444-444444444405";
    const pkgId = "44444444-4444-4444-8444-444444444406";
    const obsId = "44444444-4444-4444-8444-444444444407";
    const runId = "44444444-4444-4444-8444-444444444408";
    const vendorId = "44444444-4444-4444-8444-444444444409";
    const purchaseId = "44444444-4444-4444-8444-444444444410";

    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified) VALUES
        ($1, 'Synthetic Restrict', 'syn-restrict@example.test', true),
        ($2, 'Synthetic Proposal User', 'syn-proposal-user@example.test', true)`,
      [userId, proposalUserId],
    );
    await pool.query(
      `INSERT INTO "Entity" (id, kind, shortcode) VALUES
        ($1, 'ledgerParty', 'LPY-RS1'),
        ($2, 'product', 'PRD-RS1'),
        ($3, 'product', 'PRD-RS2'),
        ($4, 'shipment', 'SHIP-RS1'),
        ($5, 'run', 'RUN-RS1'),
        ($6, 'vendor', 'VEN-RS1'),
        ($7, 'purchase', 'PUR-RS1')`,
      [
        partyId,
        productShipId,
        productPropId,
        shipmentId,
        runId,
        vendorId,
        purchaseId,
      ],
    );
    await pool.query(
      `INSERT INTO "LedgerParty" (id, shortcode, name, kind, "userId")
       VALUES ($1, 'LPY-RS1', 'Synthetic Restrict Member', 'member', $2)`,
      [partyId, userId],
    );
    await pool.query(
      `INSERT INTO "Product" (id, shortcode, name) VALUES
        ($1, 'PRD-RS1', 'Synthetic Shipped Product'),
        ($2, 'PRD-RS2', 'Synthetic Proposed Product')`,
      [productShipId, productPropId],
    );
    await pool.query(
      `INSERT INTO "Vendor" (id, shortcode, name) VALUES ($1, 'VEN-RS1', 'Synthetic Restrict Vendor')`,
      [vendorId],
    );
    await pool.query(
      `INSERT INTO "Purchase" (id, shortcode, "vendorId") VALUES ($1, 'PUR-RS1', $2)`,
      [purchaseId, vendorId],
    );
    await pool.query(
      `INSERT INTO "Run" (id, shortcode, "ledgerPartyId", "actorName", "actorUserId", "actorEmail", "actorLedgerPartyShortcode", trigger)
       VALUES ($1, 'RUN-RS1', $2, 'synthetic-actor', $3, 'syn-restrict@example.test', 'LPY-RS1', 'manual')`,
      [runId, partyId, userId],
    );

    // Shipment + Observation + ShipmentItem inside one transaction so deferred tracking check passes.
    const txClient = await pool.connect();
    try {
      await txClient.query("BEGIN");
      await txClient.query(
        `INSERT INTO "ShipmentSourceCapture" (id, "sourceKey", source, checksum, "actorUserId")
         VALUES ($1, 'syn:restrict:1', '{"kind":"tracking_page","url":"https://example.test/r","capturedAt":"2026-06-01T12:00:00Z"}'::jsonb, 'syn-restrict-chk', $2)`,
        [captureId, userId],
      );
      await txClient.query(
        `INSERT INTO "Shipment" (id, shortcode, name, "trackingNumber", purpose)
         VALUES ($1, 'SHIP-RS1', 'Synthetic Shipment', '1Z999AA10123456788', 'incoming')`,
        [shipmentId],
      );
      await txClient.query(
        `INSERT INTO "ShipmentSourcePackage" (id, "sourceKey", "packageKey", "shipmentId")
         VALUES ($1, 'syn:restrict:1', 'pkg-restrict-1', $2)`,
        [pkgId, shipmentId],
      );
      await txClient.query(
        `INSERT INTO "ShipmentObservation" (id, "shipmentId", "sourceCaptureId", "sourceKey", "sourcePackageId", "occurrenceKey", fingerprint, event, "firstSeenAt", "lastSeenAt")
         VALUES ($1, $2, $3, 'syn:restrict:1', $4, 'occ-rs-1', 'fp-rs-1', '{"status":"label_created","time":{"kind":"date","value":"2026-06-01"},"timeBasis":"carrier_event"}'::jsonb, now(), now())`,
        [obsId, shipmentId, captureId, pkgId],
      );
      await txClient.query(
        `INSERT INTO "ShipmentItem" ("shipmentId", "productId", quantity) VALUES ($1, $2, 1)`,
        [shipmentId, productShipId],
      );
      await txClient.query("COMMIT");
    } catch (error) {
      await txClient.query("ROLLBACK");
      throw error;
    } finally {
      txClient.release();
    }

    await pool.query(
      `INSERT INTO "BrowserRepairProposal" (
         "runId", "purchaseId", "productId", "ledgerPartyId", "userId",
         generation, "piTaskId", proposal, "proposalHash"
       )
       VALUES ($1, $2, $3, $4, $5, 'gen-1', 'task-1', '{}'::jsonb, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')`,
      [runId, purchaseId, productPropId, partyId, proposalUserId],
    );

    // Deleting referenced Product fails with 23503 on ShipmentItem_productId_Product_id_fk.
    await expect(
      pool.query(`DELETE FROM "Product" WHERE id = $1`, [productShipId]),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "ShipmentItem_productId_Product_id_fk",
    });

    // Deleting referenced parents of BrowserRepairProposal fails with 23503.
    await expect(
      pool.query(`DELETE FROM "Run" WHERE id = $1`, [runId]),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "BrowserRepairProposal_runId_Run_id_fk",
    });
    await expect(
      pool.query(`DELETE FROM "Purchase" WHERE id = $1`, [purchaseId]),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "BrowserRepairProposal_purchaseId_Purchase_id_fk",
    });
    await expect(
      pool.query(`DELETE FROM "Product" WHERE id = $1`, [productPropId]),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "BrowserRepairProposal_productId_Product_id_fk",
    });
    await expect(
      pool.query(`DELETE FROM "user" WHERE id = $1`, [proposalUserId]),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "BrowserRepairProposal_userId_user_id_fk",
    });
  });

  it("enforces FinancialEvidenceAlias_owner_check, PurchasePaymentEvidence_owner_check, and NeedsYouQuestion_secondary_all_or_none_check", async () => {
    const batchId = "55555555-5555-4555-8555-555555555501";
    const recordId = "55555555-5555-4555-8555-555555555502";
    const vendorId = "55555555-5555-4555-8555-555555555503";
    const purchaseId = "55555555-5555-4555-8555-555555555504";
    const primaryEntityId = "55555555-5555-4555-8555-555555555505";
    const secondaryEntityId = "55555555-5555-4555-8555-555555555506";

    await pool.query(
      `INSERT INTO "ExternalSource" (slug, label) VALUES ('synthetic-owner', 'Synthetic Owner')`,
    );
    await pool.query(
      `INSERT INTO "Entity" (id, kind, shortcode) VALUES
        ($1, 'transactionImport', 'TIM-OW1'),
        ($2, 'sourceTransactionRecord', 'STR-OW1'),
        ($3, 'vendor', 'VEN-OW1'),
        ($4, 'purchase', 'PUR-OW1')`,
      [batchId, recordId, vendorId, purchaseId],
    );
    await pool.query(
      `INSERT INTO "TransactionImport" (id, shortcode, source, label, fingerprint)
       VALUES ($1, 'TIM-OW1', 'synthetic-owner', 'Synthetic Batch', 'syn-owner-fp')`,
      [batchId],
    );
    await pool.query(
      `INSERT INTO "SourceTransactionRecord" (
         id, shortcode, "eventId", "factFingerprint", "batchId", source,
         "accountDescriptor", "statementDate", "amountMinor", "providerAmountMinor",
         "rawDescription", "identityKind", "identityScope"
       )
       VALUES ($1, 'STR-OW1', $1, 'syn-rec-fp', $2, 'synthetic-owner', 'Synthetic Card', DATE '2026-06-01', -100, -100, 'SYNTHETIC', 'reviewed', 'synthetic-owner')`,
      [recordId, batchId],
    );
    await pool.query(
      `INSERT INTO "Vendor" (id, shortcode, name) VALUES ($1, 'VEN-OW1', 'Synthetic Owner Vendor')`,
      [vendorId],
    );
    await pool.query(
      `INSERT INTO "Purchase" (id, shortcode, "vendorId") VALUES ($1, 'PUR-OW1', $2)`,
      [purchaseId, vendorId],
    );

    // FinancialEvidenceAlias_owner_check: rejects all-null, accepts one owner
    await expect(
      pool.query(
        `INSERT INTO "FinancialEvidenceAlias" (
           source, kind, value, "observationId", "eventId", "historicalTransactionId",
           "provenanceKey", provenance, "scopeEvidence"
         )
         VALUES ('synthetic-owner', 'external_id', 'syn-val-1', NULL, NULL, NULL, 'syn-prov-1', '{}'::jsonb, '{}'::jsonb)`,
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "FinancialEvidenceAlias_owner_check",
    });
    await expect(
      pool.query(
        `INSERT INTO "FinancialEvidenceAlias" (
           source, kind, value, "observationId", "eventId", "historicalTransactionId",
           "provenanceKey", provenance, "scopeEvidence"
         )
         VALUES ('synthetic-owner', 'external_id', 'syn-val-2', NULL, $1, NULL, 'syn-prov-2', '{}'::jsonb, '{}'::jsonb)`,
        [recordId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });

    // PurchasePaymentEvidence_owner_check: rejects all-null, accepts purchaseId owner
    await expect(
      pool.query(
        `INSERT INTO "PurchasePaymentEvidence" (
           "purchaseId", "sourceClaimId", "orderObservationId", "amountMinor", "evidenceIndex"
         )
         VALUES (NULL, NULL, NULL, 1000, 0)`,
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "PurchasePaymentEvidence_owner_check",
    });
    await expect(
      pool.query(
        `INSERT INTO "PurchasePaymentEvidence" (
           "purchaseId", "sourceClaimId", "orderObservationId", "amountMinor", "evidenceIndex"
         )
         VALUES ($1, NULL, NULL, 1000, 0)`,
        [purchaseId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });

    // NeedsYouQuestion_secondary_all_or_none_check: rejects half-null secondary fields on any kind
    await expect(
      pool.query(
        `INSERT INTO "NeedsYouQuestion" (
           "dedupeKey", kind, "clusterKey", prompt,
           "primaryEntity", "primaryEntityId", "primaryShortcode",
           "secondaryEntity", "secondaryEntityId", "secondaryShortcode",
           actions
         )
         VALUES (
           'syn-nyq-bad-1', 'triage_decision', 'syn-cluster', 'Synthetic prompt',
           'purchase', $1, 'PUR-OW1',
           'product', NULL, NULL,
           '[]'::jsonb
         )`,
        [primaryEntityId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "NeedsYouQuestion_secondary_all_or_none_check",
    });
    await expect(
      pool.query(
        `INSERT INTO "NeedsYouQuestion" (
           "dedupeKey", kind, "clusterKey", prompt,
           "primaryEntity", "primaryEntityId", "primaryShortcode",
           "secondaryEntity", "secondaryEntityId", "secondaryShortcode",
           actions
         )
         VALUES (
           'syn-nyq-bad-2', 'triage_decision', 'syn-cluster', 'Synthetic prompt',
           'purchase', $1, 'PUR-OW1',
           'product', $2, NULL,
           '[]'::jsonb
         )`,
        [primaryEntityId, secondaryEntityId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "NeedsYouQuestion_secondary_all_or_none_check",
    });

    // Accepts all-null and all-populated secondary fields
    await expect(
      pool.query(
        `INSERT INTO "NeedsYouQuestion" (
           "dedupeKey", kind, "clusterKey", prompt,
           "primaryEntity", "primaryEntityId", "primaryShortcode",
           "secondaryEntity", "secondaryEntityId", "secondaryShortcode",
           actions
         )
         VALUES (
           'syn-nyq-ok-none', 'triage_decision', 'syn-cluster', 'Synthetic prompt',
           'purchase', $1, 'PUR-OW1',
           NULL, NULL, NULL,
           '[]'::jsonb
         )`,
        [primaryEntityId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query(
        `INSERT INTO "NeedsYouQuestion" (
           "dedupeKey", kind, "clusterKey", prompt,
           "primaryEntity", "primaryEntityId", "primaryShortcode",
           "secondaryEntity", "secondaryEntityId", "secondaryShortcode",
           actions
         )
         VALUES (
           'syn-nyq-ok-all', 'triage_decision', 'syn-cluster', 'Synthetic prompt',
           'purchase', $1, 'PUR-OW1',
           'product', $2, 'PRD-OW2',
           '[]'::jsonb
         )`,
        [primaryEntityId, secondaryEntityId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
  });
});
