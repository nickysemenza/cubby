import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const DRIZZLE_DIR = resolve(import.meta.dirname, "../../drizzle");
const BASELINE_FOLDER = "20261216172925_0000_baseline";

it("migrates populated synthetic baseline data into PR 2 relational projections and drops retired tables", async () => {
  const baselineOnlyDir = mkdtempSync(join(tmpdir(), "cubby-pr2-predecessor-"));
  cpSync(
    join(DRIZZLE_DIR, BASELINE_FOLDER),
    join(baselineOnlyDir, BASELINE_FOLDER),
    { recursive: true },
  );

  try {
    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });

      // 1. Apply the predecessor baseline schema only.
      await migrateDatabase(db, { migrationsFolder: baselineOnlyDir });

      // 2. Seed synthetic pre-PR2 rows across every backfilled table.
      const partyId = "11111111-1111-4111-8111-111111111111";
      const vendorId = "22222222-2222-4222-8222-222222222222";
      const emailId = "33333333-3333-4333-8333-333333333333";
      const emailUnprojectedId = "33333333-3333-4333-8333-333333333334";
      const purchaseId = "44444444-4444-4444-8444-444444444444";
      const orderMailId = "55555555-5555-4555-8555-555555555555";
      const runId = "66666666-6666-4666-8666-666666666666";
      const decisionOldId = "77777777-7777-4777-8777-777777777771";
      const decisionNewId = "77777777-7777-4777-8777-777777777772";
      const dirtyEntityId = "88888888-8888-4888-8888-888888888888";

      await client.query(`
        SELECT set_config('cubby.derived_capture', 'off', true);

        INSERT INTO "Entity" (id, kind, shortcode) VALUES
          ('${partyId}', 'ledgerParty', 'LPY-SYN1'),
          ('${vendorId}', 'vendor', 'VEN-SYN1'),
          ('${emailId}', 'email', 'EML-SYN1'),
          ('${emailUnprojectedId}', 'email', 'EML-SYN2'),
          ('${purchaseId}', 'purchase', 'PUR-SYN1'),
          ('${runId}', 'run', 'RUN-SYN1');

        INSERT INTO "LedgerParty" (id, shortcode, name, kind)
        VALUES ('${partyId}', 'LPY-SYN1', 'Synthetic Member', 'member');

        INSERT INTO "Vendor" (id, shortcode, name)
        VALUES ('${vendorId}', 'VEN-SYN1', 'Synthetic Store');

        INSERT INTO "OrderMail" (id, "ledgerPartyId", "vendorId", "rawChecksum")
        VALUES ('${orderMailId}', '${partyId}', '${vendorId}', 'synthetic-raw-1');

        INSERT INTO "Purchase" (id, shortcode, "vendorId", date)
        VALUES ('${purchaseId}', 'PUR-SYN1', '${vendorId}', '2026-05-01');

        INSERT INTO "Email" (
          id, shortcode, "ledgerPartyId", "mailboxId", "messageId",
          checksum, status, "orderMailId", "trackingKeys"
        ) VALUES (
          '${emailId}', 'EML-SYN1', '${partyId}', 'synthetic-box', 'synthetic-msg',
          'chk-1', 'completed', '${orderMailId}',
          '[{"number":"1Z-123-456-7890","carrier":"UPS"},{"number":"short","carrier":"UPS"}]'::jsonb
        ), (
          '${emailUnprojectedId}', 'EML-SYN2', '${partyId}', 'synthetic-box', 'synthetic-msg-2',
          'chk-2', 'pending', NULL, NULL
        );

        INSERT INTO "EmailCandidateObservation" ("emailId", preview, "createdAt") VALUES
          ('${emailId}', '{"checksum":"chk-1","status":"needs_review"}'::jsonb, '2026-05-01T10:00:00Z'),
          ('${emailId}', '{"checksum":"chk-1","status":"ready"}'::jsonb, '2026-05-01T11:00:00Z');

        INSERT INTO "EmailReadSnapshot" (
          "entityId", kind, "relationshipFacts", "relationshipFactsDecision", "relationshipFactsComputedAt"
        ) VALUES (
          '${emailId}',
          'email',
          '{
            "linkState": "linked",
            "linked": true,
            "outcome": {"outcome": "linked", "category": null, "executor": null, "reason": null, "waitingOn": null, "runId": "RUN-SYN1"},
            "purchaseLinks": [{"purchaseId": "PUR-SYN1", "state": "linked", "choiceBasis": null, "accepted": true, "changedSinceReview": false, "replacesPurchaseIds": [], "proposedBy": "import", "label": "PUR-SYN1 (Linked)"}],
            "facts": [{"purchaseId": "${purchaseId}", "purchaseShortcode": "PUR-SYN1", "vendorId": "${vendorId}", "eventId": null, "decisionId": null, "kind": "accepted", "changed": false, "proposedBy": "import"}]
          }'::jsonb,
          '{"outcome":{"kind":"value"}}'::jsonb,
          '2026-05-01T12:00:00Z'
        );

        INSERT INTO "Decision" (
          id, channel, subject, slot, field, kind, value, "actorKind", at
        ) VALUES
          ('${decisionOldId}', 'assignment', 'email:${emailId}', 'classification', 'classification', 'set', '"uncertain"'::jsonb, 'system', '2026-05-01T09:00:00Z'),
          ('${decisionNewId}', 'assignment', 'email:${emailId}', 'classification', 'classification', 'set', '"related"'::jsonb, 'member', '2026-05-01T10:00:00Z');

        INSERT INTO "user" (id, name, email, email_verified)
        VALUES ('synthetic-user', 'Synthetic User', 'synthetic@example.com', true);

        INSERT INTO "Run" (id, shortcode, "ledgerPartyId", "actorLedgerPartyShortcode", "actorUserId", "actorEmail", "actorName", purpose, status, trigger, "coordinatorModel")
        VALUES ('${runId}', 'RUN-SYN1', '${partyId}', 'LPY-SYN1', 'synthetic-user', 'synthetic@example.com', 'synthetic', 'mail_import', 'completed', 'manual', 'synthetic-model');

        INSERT INTO "RunOperation" (
          "runId", "operationId", kind, "inputFingerprint", state, result
        ) VALUES (
          '${runId}', 'op-1', 'target_outcome', 'fp-1', 'completed',
          '{"target":{"entityKind":"email","entityId":"${emailId}"},"mailOutcome":{"outcome":"linked"}}'::jsonb
        );

        INSERT INTO "DerivedWrite" ("table", op, ids, columns, previous) VALUES
          ('Expense', 'update', ARRAY['${dirtyEntityId}'::uuid], ARRAY['costMinor'], '{"purchaseId":["${purchaseId}"]}'::jsonb),
          ('Purchase', 'update', NULL, ARRAY['statedTotalMinor'], NULL),
          ('sweep:project.rollups', 'sweep', NULL, NULL, NULL);
      `);

      // 3. Apply PR 2 migration on top of populated baseline.
      await migrateDatabase(db, { migrationsFolder: DRIZZLE_DIR });

      // 4. Verify all backfills, triggers, sweep seeds, and dropped tables.
      const decisionRows = await client.query(
        `SELECT subject, "subjectType", "subjectKey", "decisionId", value, "actorKind"
         FROM "DecisionCurrentState"
         WHERE subject = $1`,
        [`email:${emailId}`],
      );
      expect(decisionRows.rows).toEqual([
        {
          subject: `email:${emailId}`,
          subjectType: "email",
          subjectKey: emailId,
          decisionId: decisionNewId,
          value: "related",
          actorKind: "member",
        },
      ]);

      const opRows = await client.query(
        `SELECT "targetEntityId", "targetEntityKind", "hasMailOutcome"
         FROM "RunOperation"
         WHERE "runId" = $1`,
        [runId],
      );
      expect(opRows.rows).toEqual([
        {
          targetEntityId: emailId,
          targetEntityKind: "email",
          hasMailOutcome: true,
        },
      ]);

      const trackingRows = await client.query(
        `SELECT "emailId", "normalizedNumber", carrier
         FROM "EmailTrackingRef"
         WHERE "emailId" = $1`,
        [emailId],
      );
      expect(trackingRows.rows).toEqual([
        {
          emailId,
          normalizedNumber: "1Z1234567890",
          carrier: "UPS",
        },
      ]);

      const emailRows = await client.query(
        `SELECT "attributedVendorId", "linkState", "funnelAccepted", "funnelLinked",
                "funnelFailed", "funnelPreviewState", "latestOutcome",
                ("projectionComputedAt" IS NOT NULL) AS "hasProjectionComputedAt"
         FROM "Email"
         WHERE id = $1`,
        [emailId],
      );
      expect(emailRows.rows).toEqual([
        {
          attributedVendorId: vendorId,
          linkState: "linked",
          funnelAccepted: true,
          funnelLinked: true,
          funnelFailed: false,
          funnelPreviewState: "ready",
          latestOutcome: "linked",
          hasProjectionComputedAt: true,
        },
      ]);

      const unprojectedRows = await client.query(
        `SELECT ("projectionComputedAt" IS NULL) AS "isUnprojected"
         FROM "Email"
         WHERE id = $1`,
        [emailUnprojectedId],
      );
      expect(unprojectedRows.rows).toEqual([{ isUnprojected: true }]);

      const linkRows = await client.query(
        `SELECT "emailId", "purchaseId", kind, source, changed, "ownerEligible"
         FROM "EmailPurchaseLink"
         WHERE "emailId" = $1`,
        [emailId],
      );
      expect(linkRows.rows).toEqual([
        {
          emailId,
          purchaseId,
          kind: "accepted",
          source: "import",
          changed: false,
          ownerEligible: true,
        },
      ]);

      const dirtyRows = await client.query(
        `SELECT compute, "entityId", op, columns, previous
         FROM "DerivedDirtyTarget"
         ORDER BY compute, "entityId"`,
      );
      expect(dirtyRows.rows).toEqual(
        expect.arrayContaining([
          {
            compute: "table:Email",
            entityId: emailUnprojectedId,
            op: "update",
            columns: ["checksum"],
            previous: null,
          },
          {
            compute: "table:Expense",
            entityId: dirtyEntityId,
            op: "update",
            columns: ["costMinor"],
            previous: { purchaseId: [purchaseId] },
          },
          {
            compute: "table:Purchase",
            entityId: "00000000-0000-0000-0000-000000000000",
            op: "update",
            columns: ["statedTotalMinor"],
            previous: null,
          },
          {
            compute: "sweep:project.rollups",
            entityId: "00000000-0000-0000-0000-000000000000",
            op: "sweep",
            columns: null,
            previous: null,
          },
          expect.objectContaining({
            compute: "sweep:expense.shares",
            op: "sweep",
          }),
          expect.objectContaining({
            compute: "sweep:expense.contributions",
            op: "sweep",
          }),
          expect.objectContaining({
            compute: "sweep:purchase.readSnapshot",
            op: "sweep",
          }),
        ]),
      );

      const retiredTables = await client.query(
        `SELECT to_regclass('public."EmailReadSnapshot"') AS ers,
                to_regclass('public."DerivedWrite"') AS dw`,
      );
      expect(retiredTables.rows).toEqual([{ ers: null, dw: null }]);
    });
  } finally {
    rmSync(baselineOnlyDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);
