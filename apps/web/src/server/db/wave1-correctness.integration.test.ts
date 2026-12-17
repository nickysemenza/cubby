import { randomUUID } from "node:crypto";

import { userId, type ShipmentId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  readEmailFunnels,
  readVendorEmailFunnel,
} from "~/domains/observability/server/repo/email";
import { listEmailDecisions } from "~/domains/purchase-import/server/repo/email-decisions";
import { computePurchaseReadSnapshotRowsSql } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { shipmentSellerIdSql } from "~/domains/shipment/server/repo/shipment-vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { derivedWriteOpSchema } from "~/server/db/derived-write-schema";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  decision,
  decisionCurrentState,
  emailClassificationObservation,
  emailPurchaseLink,
  purchase,
  runOperation,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
  user as userTable,
} from "~/server/db/schema";
import { findPgError } from "~/server/errors/db-errors";
import { readCapturedWrites } from "~/server/generic/derived/repo/write-capture";
import { selectPendingEmbeddingBatch } from "~/server/generic/search/repo/search-document";
import { drainDerivedRefreshFrontier } from "~/server/testing/background-queue";

async function canonicalWinner(
  db: ReturnType<typeof getDb>,
  subject: string,
  channel: string,
  slot: string,
) {
  const { rows } = await db.execute<{
    decisionId: string;
    value: unknown;
    at: string | Date;
    subjectType: string;
    subjectKey: string;
  }>(sql`
    SELECT
      id::text AS "decisionId",
      value,
      at,
      CASE WHEN position(':' IN subject) > 0 THEN left(subject, position(':' IN subject) - 1) ELSE subject END AS "subjectType",
      CASE WHEN position(':' IN subject) > 0 THEN substring(subject FROM position(':' IN subject) + 1) ELSE '' END AS "subjectKey"
    FROM "Decision"
    WHERE subject = ${subject} AND channel = ${channel} AND slot = ${slot}
    ORDER BY at DESC, id DESC
    LIMIT 1
  `);
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    at:
      row.at instanceof Date
        ? row.at.toISOString()
        : new Date(`${String(row.at).replace(" ", "T")}Z`).toISOString(),
  };
}

async function projectedWinner(
  db: ReturnType<typeof getDb>,
  subject: string,
  channel: string,
  slot: string,
) {
  const [row] = await db
    .select({
      decisionId: decisionCurrentState.decisionId,
      value: decisionCurrentState.value,
      at: decisionCurrentState.at,
      subjectType: decisionCurrentState.subjectType,
      subjectKey: decisionCurrentState.subjectKey,
    })
    .from(decisionCurrentState)
    .where(
      sql`${decisionCurrentState.subject} = ${subject}
        AND ${decisionCurrentState.channel} = ${channel}
        AND ${decisionCurrentState.slot} = ${slot}`,
    )
    .limit(1);
  if (!row) return null;
  return { ...row, at: row.at.toISOString() };
}

async function withRawPg<T>(
  databaseUrl: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => {});
  }
}

describe("Wave 1 database correctness (#5253, #5293, owner eligibility, #5258)", () => {
  const ctx = withTestDb();

  describe("DecisionCurrentState slot serialization & parity (#5253)", () => {
    it("serializes concurrent winner DELETE against newer INSERT without FK deadlock or winner overwrite", async () => {
      const subject = `synthetic:${randomUUID()}`;
      const channel = "assignment";
      const slot = "owner";
      const d1 = randomUUID();
      const d2 = randomUUID();
      const d3 = randomUUID();
      const q = getDb(ctx.db);

      await q.insert(decision).values([
        {
          id: d1,
          subject,
          channel,
          slot,
          field: slot,
          kind: "set",
          value: "old",
          actorKind: "member",
          at: new Date("2026-01-01T00:00:00Z"),
        },
        {
          id: d2,
          subject,
          channel,
          slot,
          field: slot,
          kind: "set",
          value: "mid",
          actorKind: "member",
          at: new Date("2026-01-02T00:00:00Z"),
        },
      ]);

      // Hold a transaction that deletes d2 (the current winner, triggering ON DELETE CASCADE)
      // while a competing connection inserts d3 (newer) into the exact same slot.
      let signalDeleteDone!: () => void;
      const deleteDone = new Promise<void>((resolve) => {
        signalDeleteDone = resolve;
      });
      let letDeleteCommit!: () => void;
      const waitCommit = new Promise<void>((resolve) => {
        letDeleteCommit = resolve;
      });

      const txA = withTransaction(ctx.db, async (tx) => {
        await tx.delete(decision).where(eq(decision.id, d2));
        signalDeleteDone();
        await waitCommit;
      });

      await deleteDone;

      // Start txB (inserts d3, newer than both d1 and d2). It must wait on the
      // BEFORE slot lock rather than deadlocking against ON DELETE CASCADE.
      const txB = withTransaction(ctx.db, async (tx) => {
        await tx.insert(decision).values({
          id: d3,
          subject,
          channel,
          slot,
          field: slot,
          kind: "set",
          value: "newest",
          actorKind: "member",
          at: new Date("2026-01-03T00:00:00Z"),
        });
      });

      // Unrelated slot must progress immediately without waiting on txA!
      const otherSubject = `synthetic:${randomUUID()}`;
      const otherId = randomUUID();
      await withTransaction(ctx.db, async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
        await tx.insert(decision).values({
          id: otherId,
          subject: otherSubject,
          channel,
          slot,
          field: slot,
          kind: "set",
          value: "independent",
          actorKind: "member",
          at: new Date("2026-01-03T00:00:00Z"),
        });
      });

      letDeleteCommit();
      await Promise.all([txA, txB]);

      const expected = await canonicalWinner(q, subject, channel, slot);
      const actual = await projectedWinner(q, subject, channel, slot);
      expect(actual).toEqual(expected);
      expect(actual?.decisionId).toBe(d3);
      expect(actual?.value).toBe("newest");

      const otherActual = await projectedWinner(q, otherSubject, channel, slot);
      expect(otherActual?.decisionId).toBe(otherId);
    });

    it("serializes opposing cross-slot UPDATE moves without deadlock and maintains canonical parity", async () => {
      const slotA = `slotA-${randomUUID()}`;
      const slotB = `slotB-${randomUUID()}`;
      const subject = `synthetic:${randomUUID()}`;
      const channel = "assignment";
      const id1 = randomUUID();
      const id2 = randomUUID();
      const q = getDb(ctx.db);

      await q.insert(decision).values([
        {
          id: id1,
          subject,
          channel,
          slot: slotA,
          field: slotA,
          kind: "set",
          value: "fromA",
          actorKind: "member",
          at: new Date("2026-01-05T00:00:00Z"),
        },
        {
          id: id2,
          subject,
          channel,
          slot: slotB,
          field: slotB,
          kind: "set",
          value: "fromB",
          actorKind: "member",
          at: new Date("2026-01-06T00:00:00Z"),
        },
      ]);

      await Promise.all([
        withRawPg(ctx.databaseUrl, (client) =>
          client.query(
            `UPDATE "Decision" SET slot = $1, field = $1 WHERE id = $2::uuid`,
            [slotB, id1],
          ),
        ),
        withRawPg(ctx.databaseUrl, (client) =>
          client.query(
            `UPDATE "Decision" SET slot = $1, field = $1 WHERE id = $2::uuid`,
            [slotA, id2],
          ),
        ),
      ]);

      expect(await projectedWinner(q, subject, channel, slotA)).toEqual(
        await canonicalWinner(q, subject, channel, slotA),
      );
      expect(await projectedWinner(q, subject, channel, slotB)).toEqual(
        await canonicalWinner(q, subject, channel, slotB),
      );
    });

    it("handles payload updates, backward timestamp demotion, tie-breakers, rollbacks, and last-row deletion", async () => {
      const subject = `synthetic:${randomUUID()}`;
      const channel = "assignment";
      const slot = "status";
      const q = getDb(ctx.db);
      const lowId = "00000000-0000-4000-8000-000000000001";
      const highId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
      const sameAt = new Date("2026-02-01T00:00:00Z");

      // Tie timestamp: higher UUID wins.
      await q.insert(decision).values({
        id: highId,
        subject,
        channel,
        slot,
        field: slot,
        kind: "set",
        value: "high",
        actorKind: "member",
        at: sameAt,
      });
      await q.insert(decision).values({
        id: lowId,
        subject,
        channel,
        slot,
        field: slot,
        kind: "set",
        value: "low",
        actorKind: "member",
        at: sameAt,
      });
      expect(
        (await projectedWinner(q, subject, channel, slot))?.decisionId,
      ).toBe(highId);

      // Payload update without key change propagates to DecisionCurrentState.
      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Decision" SET value = '"high-edited"'::jsonb WHERE id = $1::uuid`,
          [highId],
        ),
      );
      expect((await projectedWinner(q, subject, channel, slot))?.value).toBe(
        "high-edited",
      );

      // Moving highId's timestamp backward demotes it in favor of lowId.
      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Decision" SET at = '2026-01-15T00:00:00Z'::timestamp WHERE id = $1::uuid`,
          [highId],
        ),
      );
      expect(
        (await projectedWinner(q, subject, channel, slot))?.decisionId,
      ).toBe(lowId);

      // Rolled-back newer insert leaves lowId intact.
      await expect(
        withTransaction(ctx.db, async (tx) => {
          await tx.insert(decision).values({
            id: randomUUID(),
            subject,
            channel,
            slot,
            field: slot,
            kind: "set",
            value: "rolled-back",
            actorKind: "member",
            at: new Date("2026-03-01T00:00:00Z"),
          });
          throw new Error("rollback decision");
        }),
      ).rejects.toThrow("rollback decision");
      expect(
        (await projectedWinner(q, subject, channel, slot))?.decisionId,
      ).toBe(lowId);

      // Deleting all rows removes DecisionCurrentState row cleanly.
      await q.delete(decision).where(eq(decision.subject, subject));
      expect(await projectedWinner(q, subject, channel, slot)).toBeNull();
    });

    it("fences REPEATABLE READ writers with 40001 instead of committing a stale projection", async () => {
      const subject = `synthetic:${randomUUID()}`;
      const channel = "assignment";
      const slot = "rr";
      const q = getDb(ctx.db);
      const seedId = randomUUID();
      await q.insert(decision).values({
        id: seedId,
        subject,
        channel,
        slot,
        field: slot,
        kind: "set",
        value: "seed",
        actorKind: "member",
        at: new Date("2026-01-01T00:00:00Z"),
      });

      let snapshotTaken!: () => void;
      const ready = new Promise<void>((resolve) => {
        snapshotTaken = resolve;
      });
      let commitNewerDone!: () => void;
      const waitNewer = new Promise<void>((resolve) => {
        commitNewerDone = resolve;
      });

      const rrTx = withTransaction(
        ctx.db,
        async (tx) => {
          // Establish REPEATABLE READ snapshot before newer winner commits.
          await tx.execute(sql`SELECT 1 FROM "Decision" LIMIT 1`);
          snapshotTaken();
          await waitNewer;
          // Attempt an older INSERT on the same slot under the stale snapshot.
          await tx.insert(decision).values({
            id: randomUUID(),
            subject,
            channel,
            slot,
            field: slot,
            kind: "set",
            value: "stale-older",
            actorKind: "member",
            at: new Date("2025-12-01T00:00:00Z"),
          });
        },
        { isolationLevel: "repeatable read" },
      );

      await ready;
      const winnerId = randomUUID();
      await q.insert(decision).values({
        id: winnerId,
        subject,
        channel,
        slot,
        field: slot,
        kind: "set",
        value: "fresh-winner",
        actorKind: "member",
        at: new Date("2026-01-05T00:00:00Z"),
      });
      commitNewerDone();

      const err = await rrTx.catch((error: unknown) => error);
      expect(findPgError(err)?.code).toBe("40001");
      expect(
        (await projectedWinner(q, subject, channel, slot))?.decisionId,
      ).toBe(winnerId);
    });
  });

  describe("Numeric derived capture queue ordering (#5253)", () => {
    it("orders CapturedWrites numerically across digit boundaries and above MAX_SAFE_INTEGER before LIMIT", async () => {
      const q = getDb(ctx.db);
      await q.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

      const versions = [
        "1000",
        "9",
        "100",
        "10",
        "999",
        "99",
        "9007199254740994",
        "9007199254740993",
      ];
      const updateOp = derivedWriteOpSchema.enum.update;
      const sweepOp = derivedWriteOpSchema.enum.sweep;
      const colName = "name";
      for (const version of versions) {
        await q.execute(sql`
          INSERT INTO "DerivedDirtyTarget" (compute, "entityId", version, op, columns, previous, "dirtyAt")
          OVERRIDING SYSTEM VALUE
          VALUES (
            'table:Product',
            ${randomUUID()}::uuid,
            ${version}::bigint,
            ${updateOp},
            ARRAY[${colName}]::text[],
            '{}'::jsonb,
            now()
          )
        `);
      }
      // Sweep rows must be excluded even with version 1.
      await q.execute(sql`
        INSERT INTO "DerivedDirtyTarget" (compute, "entityId", version, op, columns, previous, "dirtyAt")
        OVERRIDING SYSTEM VALUE
        VALUES ('table:Product', ${randomUUID()}::uuid, 1, ${sweepOp}, ARRAY[]::text[], '{}'::jsonb, now())
      `);

      const page1 = await readCapturedWrites(ctx.db, 4);
      expect(page1.map((row) => row.version)).toEqual(["9", "10", "99", "100"]);

      const all = await readCapturedWrites(ctx.db, 20);
      expect(all.map((row) => row.version)).toEqual([
        "9",
        "10",
        "99",
        "100",
        "999",
        "1000",
        "9007199254740993",
        "9007199254740994",
      ]);
    });
  });

  describe("Single-column shipment.seller invalidation (#5293)", () => {
    it("invalidates unlinked incoming Amazon Parcel shipment seller on single-column Email and capture edits", async () => {
      const db = ctx.db;
      const q = getDb(db);
      const orderNumber = "111-2222222-3333333";

      const partyA = await insertWithShortcode(db, "ledgerParty", {
        name: "Synthetic Member A",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const partyB = await insertWithShortcode(db, "ledgerParty", {
        name: "Synthetic Member B",
        kind: "member",
      });
      const amazon = await insertWithShortcode(db, "vendor", {
        name: "Synthetic Amazon",
        website: "https://www.amazon.com",
      });

      const matched = await insertWithShortcode(db, "shipment", {
        name: "Synthetic Parcel Amazon",
        purpose: "incoming",
        orderId: orderNumber,
      });
      const unrelated = await insertWithShortcode(db, "shipment", {
        name: "Synthetic Unrelated Parcel",
        purpose: "incoming",
        orderId: "999-8888888-7777777",
      });

      const sourceKey = `syn:parcel:${randomUUID()}`;
      const [capture] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          source: {
            kind: "carrier_api",
            provider: "parcel",
            carrierCode: "amzlus",
            trackingNumber: orderNumber,
            externalAccountKey: `parcel:${partyA.id}`,
            capturedAt: "2026-06-10T10:00:00.000Z",
            content: "Synthetic Parcel API payload",
          },
          checksum: "syn-parcel-chk",
          actorUserId: ctx.actor.userId,
        })
        .returning();
      const [pkg] = await q
        .insert(shipmentSourcePackage)
        .values({
          sourceKey,
          packageKey: "pkg-1",
          shipmentId: matched.id,
        })
        .returning();
      const [obs] = await q
        .insert(shipmentObservation)
        .values({
          shipmentId: matched.id,
          sourceCaptureId: capture!.id,
          sourceKey,
          sourcePackageId: pkg!.id,
          occurrenceKey: "occ-1",
          fingerprint: "fp-syn-parcel-1",
          event: {
            sourceEventKey: null,
            kind: "in_transit",
            time: { kind: "date", value: "2026-06-10" },
            timeBasis: "stated_event",
            rawStatus: "In transit",
            location: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: orderNumber,
          },
          firstSeenAt: new Date("2026-06-10T10:00:00Z"),
          lastSeenAt: new Date("2026-06-10T10:00:00Z"),
        })
        .returning();
      await q.insert(shipmentObservationCapture).values({
        observationId: obs!.id,
        captureId: capture!.id,
        firstSeenAt: new Date("2026-06-10T10:00:00Z"),
        lastSeenAt: new Date("2026-06-10T10:00:00Z"),
      });

      // Qualifying receipt Email has NO direct ShipmentSourceCapture link to the Shipment.
      const receipt = await insertWithShortcode(db, "email", {
        ledgerPartyId: partyA.id,
        mailboxId: "synthetic-mb",
        messageId: `syn-amz-${randomUUID()}`,
        sender: "Amazon.com <auto-confirm@amazon.com>",
        subject: "Your Amazon.com order",
        receivedAt: new Date("2026-06-09T10:00:00Z"),
        checksum: "chk-valid",
        mailKeysChecksum: "chk-valid",
        orderKeys: [orderNumber],
        status: "completed",
      });

      const readSeller = async (id: ShipmentId) => {
        const [row] = await q
          .select({
            stored: shipment.resolvedSellerVendorId,
            live: sql<string | null>`(${shipmentSellerIdSql})`,
          })
          .from(shipment)
          .where(eq(shipment.id, id));
        return row!;
      };

      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: amazon.id,
        live: amazon.id,
      });
      expect((await readSeller(unrelated.id)).stored).toBeNull();

      // 1. Mutate ONLY Email.sender -> seller clears; restore -> seller resolves.
      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Email" SET sender = 'other@example.test' WHERE id = $1::uuid`,
          [receipt.id],
        ),
      );
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: null,
        live: null,
      });

      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Email" SET sender = 'auto-confirm@amazon.com' WHERE id = $1::uuid`,
          [receipt.id],
        ),
      );
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: amazon.id,
        live: amazon.id,
      });

      // 2. Mutate ONLY Email.checksum (without touching mailKeysChecksum) -> clears; restore -> resolves.
      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Email" SET checksum = 'chk-changed' WHERE id = $1::uuid`,
          [receipt.id],
        ),
      );
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: null,
        live: null,
      });

      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Email" SET checksum = 'chk-valid' WHERE id = $1::uuid`,
          [receipt.id],
        ),
      );
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: amazon.id,
        live: amazon.id,
      });

      // 3. Mutate ONLY Email.ledgerPartyId -> clears; restore -> resolves.
      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Email" SET "ledgerPartyId" = $1::uuid WHERE id = $2::uuid`,
          [partyB.id, receipt.id],
        ),
      );
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: null,
        live: null,
      });

      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Email" SET "ledgerPartyId" = $1::uuid WHERE id = $2::uuid`,
          [partyA.id, receipt.id],
        ),
      );
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: amazon.id,
        live: amazon.id,
      });

      // 4. Mutate ONLY ShipmentSourceCapture.source -> clears.
      await q
        .update(shipmentSourceCapture)
        .set({
          source: {
            kind: "carrier_api",
            provider: "parcel",
            carrierCode: "amzlus",
            trackingNumber: orderNumber,
            externalAccountKey: `parcel:${partyB.id}`,
            capturedAt: "2026-06-10T10:00:00.000Z",
            content: "Synthetic Parcel API payload",
          },
        })
        .where(eq(shipmentSourceCapture.id, capture!.id));
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: null,
        live: null,
      });
    });
  });

  describe("Live owner eligibility & viewer mail authorization", () => {
    it("reflects Purchase ownership transitions immediately without re-running reconcileEmail and isolates viewers in listEmailDecisions", async () => {
      const db = ctx.db;
      const q = getDb(db);

      const otherUserId = userId.parse(`syn-other-user-${randomUUID()}`);
      await q.insert(userTable).values({
        id: otherUserId,
        name: "Synthetic Member B",
        email: `${otherUserId}@example.test`,
        emailVerified: true,
      });

      const partyA = await insertWithShortcode(db, "ledgerParty", {
        name: "Synthetic Owner A",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const partyB = await insertWithShortcode(db, "ledgerParty", {
        name: "Synthetic Owner B",
        kind: "member",
        userId: otherUserId,
      });
      const vendor = await insertWithShortcode(db, "vendor", {
        name: "Synthetic Retailer",
      });
      const order = await insertWithShortcode(db, "purchase", {
        vendorId: vendor.id,
        date: "2026-06-15",
        purchaserOverrideId: partyA.id,
      });
      const mailA = await insertWithShortcode(db, "email", {
        ledgerPartyId: partyA.id,
        mailboxId: "syn-mb-a",
        messageId: `syn-msg-a-${randomUUID()}`,
        sender: "orders@retailer.test",
        subject: "Synthetic Order Confirmation",
        receivedAt: new Date("2026-06-15T12:00:00Z"),
        checksum: "syn-chk-a",
        status: "completed",
        attributedVendorId: vendor.id,
        funnelAccepted: true,
        funnelLinked: true,
      });

      // Seed stored EmailPurchaseLink with ownerEligible = true (matching initial owner partyA).
      await q.insert(emailPurchaseLink).values({
        emailId: mailA.id,
        purchaseId: order.id,
        kind: "accepted",
        source: null,
        changed: false,
        ownerEligible: true,
      });

      // Seed relevance observation + mail_import_outcome for mailA.
      await q.insert(emailClassificationObservation).values({
        emailId: mailA.id,
        checksum: mailA.checksum,
        classification: "related",
        stage: "model",
        application: "applied",
      });
      const outcomeId = randomUUID();
      const run = await insertWithShortcode(db, "run", {
        purpose: "mail_import",
        status: "completed",
        ledgerPartyId: partyA.id,
        actorName: "Synthetic Member",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        actorLedgerPartyShortcode: partyA.shortcode,
        trigger: "manual",
      });
      await q.insert(runOperation).values({
        runId: run.id,
        kind: "target_outcome",
        state: "completed",
        operationId: `syn-outcome-${outcomeId}`,
        inputFingerprint: "syn-input-fp-1",
        result: {
          target: {
            entityKind: "email",
            entityId: mailA.id,
          },
          mailOutcome: {
            id: outcomeId,
            createdAt: "2026-06-15T12:05:00.000Z",
            checksum: mailA.checksum,
            fingerprint: "syn-fp",
            judgment: { kind: "linked", purchaseIds: [order.shortcode] },
          },
        },
      });

      // Before ownership transition: partyA's email is eligible.
      const snapBefore = await q.execute<{ hasEmail: boolean }>(
        computePurchaseReadSnapshotRowsSql(sql`SELECT ${order.id}::uuid AS id`),
      );
      expect(snapBefore.rows[0]?.hasEmail).toBe(true);
      const vendorFunnelBefore = await readVendorEmailFunnel(db, vendor.id);
      expect(vendorFunnelBefore?.linked).toBe(1);
      expect(vendorFunnelBefore?.accepted).toBe(1);

      // Owner A sees their relevance + outcome decisions and linked Purchase ref.
      const decisionsA = await listEmailDecisions(
        db,
        { recordIds: [order.shortcode] },
        { userId: ctx.actor.userId },
      );
      expect(decisionsA.totalCount).toBe(1);
      expect(decisionsA.items[0]?.records).toEqual(
        expect.arrayContaining([
          { entity: "email", id: mailA.shortcode },
          { entity: "purchase", id: order.shortcode },
        ]),
      );

      // Member B CANNOT see Member A's email decisions, counts, or existence even by shortcode!
      const decisionsBAll = await listEmailDecisions(
        db,
        {},
        { userId: otherUserId },
      );
      expect(decisionsBAll).toEqual({
        items: [],
        totalCount: 0,
        nextOffset: null,
      });
      const decisionsBScoped = await listEmailDecisions(
        db,
        { recordIds: [mailA.shortcode, order.shortcode] },
        { userId: otherUserId },
      );
      expect(decisionsBScoped).toEqual({
        items: [],
        totalCount: 0,
        nextOffset: null,
      });

      // Transition Purchase ownership to partyB WITHOUT updating stale EmailPurchaseLink.ownerEligible or Email.funnelLinked!
      await q
        .update(purchase)
        .set({ purchaserOverrideId: partyB.id })
        .where(eq(purchase.id, order.id));

      // Live ownership predicates immediately drop the ineligible link!
      const snapAfter = await q.execute<{ hasEmail: boolean }>(
        computePurchaseReadSnapshotRowsSql(sql`SELECT ${order.id}::uuid AS id`),
      );
      expect(snapAfter.rows[0]?.hasEmail).toBe(false);

      const vendorFunnelAfter = await readVendorEmailFunnel(db, vendor.id);
      expect(vendorFunnelAfter?.linked).toBe(0);
      expect(vendorFunnelAfter?.accepted).toBe(0);

      const globalFunnelsAfter = await readEmailFunnels(db);
      expect(globalFunnelsAfter.globalEmailFunnel.linked).toBe(0);
      expect(globalFunnelsAfter.globalEmailFunnel.accepted).toBe(0);

      const decisionsAAfter = await listEmailDecisions(
        db,
        { recordIds: [order.shortcode] },
        { userId: ctx.actor.userId },
      );
      expect(decisionsAAfter.totalCount).toBe(0);
      expect(decisionsAAfter.items).toEqual([]);
    });
  });

  describe("#5258 ordering control verification", () => {
    it("orders pending SearchDocument embeddings deterministically across tied updatedAt and id ASC", async () => {
      const db = ctx.db;
      const q = getDb(db);
      const p1 = await insertWithShortcode(db, "product", {
        name: "Synthetic Tie Alpha",
      });
      const p2 = await insertWithShortcode(db, "product", {
        name: "Synthetic Tie Beta",
      });
      await drainDerivedRefreshFrontier(db);
      await q.execute(sql`
        UPDATE "SearchDocument"
        SET "updatedAt" = '2026-07-01T00:00:00Z'
        WHERE "entityId" IN (${p1.id}::uuid, ${p2.id}::uuid)
      `);
      const batch = await selectPendingEmbeddingBatch(db, 10);
      const tied = batch.filter(
        (row) => row.entityId === p1.id || row.entityId === p2.id,
      );
      expect(tied).toHaveLength(2);
      // Secondary sort key is SearchDocument.id ASC.
      expect(tied[0]!.id < tied[1]!.id).toBe(true);
    });
  });
});
