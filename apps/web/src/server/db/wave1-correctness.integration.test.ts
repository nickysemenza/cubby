import { randomUUID } from "node:crypto";

import {
  userId,
  type PurchaseId,
  type ShipmentId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  readEmailFunnels,
  readVendorEmailFunnel,
} from "~/domains/observability/server/repo/email";
import { listEmailDecisions } from "~/domains/purchase-import/server/repo/email-decisions";
import { dirtyUnsettledEmailsForLinkedShipmentsPage } from "~/domains/purchase-money/server/repo/fulfillment-graph";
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
  orderMail,
  purchase,
  runOperation,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
  sourceOrderObservation,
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
    it("invalidates unlinked incoming provider shipment seller on single-column Email and capture edits", async () => {
      const db = ctx.db;
      const q = getDb(db);
      const orderNumber = "SYN-ORDER-11111";

      const partyA = await insertWithShortcode(db, "ledgerParty", {
        name: "Synthetic Member A",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const partyB = await insertWithShortcode(db, "ledgerParty", {
        name: "Synthetic Member B",
        kind: "member",
      });
      const seller = await insertWithShortcode(db, "vendor", {
        name: "Synthetic Store",
        website: "https://store.example",
        orderEmailSenders: ["orders@store.example"],
        orderEmailSenderPolicies: { "orders@store.example": "confirmed" },
      });

      const matched = await insertWithShortcode(db, "shipment", {
        name: "Synthetic Provider Order",
        purpose: "incoming",
        orderId: orderNumber,
      });
      const unrelated = await insertWithShortcode(db, "shipment", {
        name: "Synthetic Unrelated Order",
        purpose: "incoming",
        orderId: "SYN-ORDER-99999",
      });

      const sourceKey = `syn:parcel:${randomUUID()}`;
      const [capture] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          source: {
            kind: "carrier_api",
            provider: "parcel",
            carrierCode: "ups",
            trackingNumber: orderNumber,
            externalAccountKey: `parcel:${partyA.id}`,
            capturedAt: "2026-06-10T10:00:00.000Z",
            content: "Synthetic provider API payload",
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
        messageId: `syn-store-${randomUUID()}`,
        sender: "Synthetic Store <orders@store.example>",
        subject: "Your synthetic order",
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
        stored: seller.id,
        live: seller.id,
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
          `UPDATE "Email" SET sender = 'orders@store.example' WHERE id = $1::uuid`,
          [receipt.id],
        ),
      );
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: seller.id,
        live: seller.id,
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
        stored: seller.id,
        live: seller.id,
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
        stored: seller.id,
        live: seller.id,
      });

      // 4. Mutate ONLY ShipmentSourceCapture.source -> clears.
      await q
        .update(shipmentSourceCapture)
        .set({
          source: {
            kind: "carrier_api",
            provider: "parcel",
            carrierCode: "ups",
            trackingNumber: orderNumber,
            externalAccountKey: `parcel:${partyB.id}`,
            capturedAt: "2026-06-10T10:00:00.000Z",
            content: "Synthetic provider API payload",
          },
        })
        .where(eq(shipmentSourceCapture.id, capture!.id));
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(matched.id)).toEqual({
        stored: null,
        live: null,
      });
    });

    it("invalidates peer unlinked incoming shipments when an SMS proof capture searchText changes", async () => {
      const db = ctx.db;
      const q = getDb(db);
      const carrier = await insertWithShortcode(db, "vendor", {
        name: "Synthetic Carrier",
      });
      const seller = await insertWithShortcode(db, "vendor", {
        name: "Acme Goods",
        website: "https://acmegoods.example.test",
      });
      const p1 = await insertWithShortcode(db, "purchase", {
        vendorId: seller.id,
        date: "2026-06-01",
      });
      const p2 = await insertWithShortcode(db, "purchase", {
        vendorId: seller.id,
        date: "2026-06-02",
      });
      const attachSms = async (
        tracking: string,
        purchaseId: PurchaseId | null,
      ) => {
        const sh = await insertWithShortcode(db, "shipment", {
          name: `SMS ${tracking}`,
          carrierId: carrier.id,
          purpose: "incoming",
          ...(purchaseId ? { purchaseId } : {}),
        });
        const sourceKey = `syn:sms:${tracking}`;
        const searchText = `NOTICE:APACKAGEFROMACMEGOODSWASDELIVERED${tracking}`;
        const [cap] = await q
          .insert(shipmentSourceCapture)
          .values({
            sourceKey,
            source: {
              kind: "sms_message",
              externalKey: `msg-${tracking}`,
              sender: "10001",
              sentAt: { kind: "date", value: "2026-06-10" },
              capturedAt: "2026-06-10T10:00:00.000Z",
              content: `Notice: A package from ACME GOODS was delivered ${tracking}`,
            },
            checksum: `chk-${tracking}`,
            actorUserId: ctx.actor.userId,
            searchText,
          })
          .returning({ id: shipmentSourceCapture.id });
        const [pkg] = await q
          .insert(shipmentSourcePackage)
          .values({
            sourceKey,
            packageKey: `pkg-${tracking}`,
            shipmentId: sh.id,
          })
          .returning({ id: shipmentSourcePackage.id });
        const [obs] = await q
          .insert(shipmentObservation)
          .values({
            shipmentId: sh.id,
            sourceCaptureId: cap!.id,
            sourceKey,
            sourcePackageId: pkg!.id,
            occurrenceKey: `occ-${tracking}`,
            fingerprint: `fp-${tracking}`,
            event: {
              sourceEventKey: null,
              kind: "delivered",
              time: { kind: "date", value: "2026-06-10" },
              timeBasis: "stated_event",
              rawStatus: "Delivered",
              location: null,
              carrierId: null,
              carrierName: null,
              trackingNumber: tracking,
            },
            firstSeenAt: new Date("2026-06-10T10:00:00Z"),
            lastSeenAt: new Date("2026-06-10T10:00:00Z"),
          })
          .returning({ id: shipmentObservation.id });
        await q.insert(shipmentObservationCapture).values({
          observationId: obs!.id,
          captureId: cap!.id,
          firstSeenAt: new Date("2026-06-10T10:00:00Z"),
          lastSeenAt: new Date("2026-06-10T10:00:00Z"),
        });
        await q
          .update(shipment)
          .set({ trackingNumber: tracking })
          .where(eq(shipment.id, sh.id));
        return { sh, cap: cap! };
      };

      const proof1 = await attachSms("100000000001", p1.id);
      await attachSms("100000000002", p2.id);
      const peer = await attachSms("100000000003", null);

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
      expect(await readSeller(peer.sh.id)).toEqual({
        stored: seller.id,
        live: seller.id,
      });

      // Edit proof1's capture searchText so SMS proof drops below 2 purchases!
      await q
        .update(shipmentSourceCapture)
        .set({ searchText: "UNRELATEDTEXT" })
        .where(eq(shipmentSourceCapture.id, proof1.cap.id));
      // Drain the queue and confirm peer's materialized seller cleared too!
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(peer.sh.id)).toEqual({
        stored: null,
        live: null,
      });

      // Restore proof1's searchText so seller resolves again, then supersede proof1's observation!
      await q
        .update(shipmentSourceCapture)
        .set({
          searchText: "NOTICE:APACKAGEFROMACMEGOODSWASDELIVERED100000000001",
        })
        .where(eq(shipmentSourceCapture.id, proof1.cap.id));
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(peer.sh.id)).toEqual({
        stored: seller.id,
        live: seller.id,
      });

      // Supersede proof1's SMS observation with an unrelated observation without editing the SMS capture or bridge row!
      const [obsRow] = await q
        .select({
          id: shipmentObservation.id,
          sourcePackageId: shipmentObservation.sourcePackageId,
        })
        .from(shipmentObservation)
        .where(eq(shipmentObservation.shipmentId, proof1.sh.id))
        .limit(1);
      const otherSourceKey = `syn:other:${randomUUID()}`;
      const [otherCap] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey: otherSourceKey,
          source: {
            kind: "sms_message",
            externalKey: "msg-other-replacement",
            sender: "99999",
            sentAt: { kind: "date", value: "2026-06-10" },
            capturedAt: "2026-06-10T11:00:00.000Z",
            content: "Other carrier replacement event",
          },
          checksum: "chk-other-replacement",
          actorUserId: ctx.actor.userId,
          searchText: "OTHERCARRIEREVENT",
        })
        .returning({ id: shipmentSourceCapture.id });
      const [replacementObs] = await q
        .insert(shipmentObservation)
        .values({
          shipmentId: proof1.sh.id,
          sourceCaptureId: otherCap!.id,
          sourceKey: otherSourceKey,
          sourcePackageId: obsRow!.sourcePackageId,
          occurrenceKey: "occ-replacement-1",
          fingerprint: "fp-replacement-1",
          event: {
            sourceEventKey: null,
            kind: "delivered",
            time: { kind: "date", value: "2026-06-10" },
            timeBasis: "stated_event",
            rawStatus: "Delivered",
            location: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: "100000000001",
          },
          firstSeenAt: new Date("2026-06-10T11:00:00Z"),
          lastSeenAt: new Date("2026-06-10T11:00:00Z"),
        })
        .returning({ id: shipmentObservation.id });
      await q
        .update(shipmentObservation)
        .set({ supersededById: replacementObs!.id })
        .where(eq(shipmentObservation.id, obsRow!.id));
      await drainDerivedRefreshFrontier(db);
      expect(await readSeller(peer.sh.id)).toEqual({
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
        checksum: "a".repeat(64),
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

      // An eligible cached row alone cannot prove an accepted receipt.
      const detached = await q.execute<{ hasEmail: boolean }>(
        computePurchaseReadSnapshotRowsSql(sql`SELECT ${order.id}::uuid AS id`),
      );
      expect(detached.rows[0]?.hasEmail).toBe(false);
      await q.insert(sourceOrderObservation).values({
        ledgerPartyId: partyA.id,
        emailId: mailA.id,
        purchaseId: order.id,
        vendorId: vendor.id,
        orderKey: "synthetic-owner-transition",
        sourceKind: "mail_message",
        sourceExternalKey: `gmail:${mailA.mailboxId}:${mailA.messageId}`,
        checksum: mailA.checksum,
        contentFingerprint: "b".repeat(64),
        productBindings: [],
        extraction: {
          status: "ready",
          candidate: {
            orderId: "synthetic-owner-transition",
            orderedAt: "2026-06-15",
            merchant: vendor.name,
            currency: "USD",
            printedGrandTotal: 10,
            lines: [
              { title: "Synthetic item", amount: 10, lineKind: "principal" },
            ],
            payments: [],
          },
        },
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
        coordinatorModel: coordinatorModelFor("mail_import"),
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

    it("keeps readEmailFunnels vendor attribution isolated, prevents cross-member Email shortcode hydration via OrderMail, and catches up unsettled emails despite stale funnelLinked", async () => {
      const db = ctx.db;
      const q = getDb(db);
      const otherUserId = userId.parse("user-synthetic-other-2");
      await q.insert(userTable).values({
        id: otherUserId,
        name: "Synthetic Member B2",
        email: "member-b2@example.test",
        emailVerified: true,
      });
      const partyA = await insertWithShortcode(db, "ledgerParty", {
        name: "Synthetic Party A2",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const partyB = await insertWithShortcode(db, "ledgerParty", {
        name: "Synthetic Party B2",
        kind: "member",
        userId: otherUserId,
      });
      const vendorA = await insertWithShortcode(db, "vendor", {
        name: "Synthetic Vendor Alpha",
        orderEmailSenders: ["orders@vendor-alpha.example.test"],
      });
      const vendorB = await insertWithShortcode(db, "vendor", {
        name: "Synthetic Vendor Beta",
      });
      const orderB = await insertWithShortcode(db, "purchase", {
        vendorId: vendorB.id,
        purchaserOverrideId: partyA.id,
        date: "2026-06-16",
      });

      // 1. Email attributed to vendorA, accepted link ONLY to vendorB.
      const mailA = await insertWithShortcode(db, "email", {
        mailboxId: "synthetic-mb-a2",
        messageId: `syn-msg-cross-vendor-${randomUUID()}`,
        sender: "orders@vendor-alpha.example.test",
        subject: "Cross-vendor attribution check",
        receivedAt: new Date("2026-06-16T12:00:00Z"),
        classification: "related",
        status: "unsettled",
        checksum: "syn-chk-cross-vendor",
        ledgerPartyId: partyA.id,
      });
      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Email" SET "attributedVendorId" = $1::uuid, "funnelAccepted" = true, "funnelLinked" = true WHERE id = $2::uuid`,
          [vendorA.id, mailA.id],
        ),
      );
      await q.insert(emailPurchaseLink).values({
        emailId: mailA.id,
        purchaseId: orderB.id,
        kind: "accepted",
        source: null,
        changed: false,
        ownerEligible: true,
      });

      const overview = await readEmailFunnels(db);
      const overviewA = overview.vendorFunnels.find(
        (v) => v.vendorShortcode === vendorA.shortcode,
      );
      const overviewB = overview.vendorFunnels.find(
        (v) => v.vendorShortcode === vendorB.shortcode,
      );
      const singleA = await readVendorEmailFunnel(db, vendorA.id);
      const singleB = await readVendorEmailFunnel(db, vendorB.id);
      // Vendor A must NOT be credited with vendor B's accepted/linked count!
      expect(overviewA?.known).toBe(1);
      expect(overviewA?.accepted).toBe(0);
      expect(overviewA?.linked).toBe(0);
      expect(singleA?.accepted).toBe(0);
      expect(singleA?.linked).toBe(0);
      expect(overviewB?.known).toBe(1);
      expect(overviewB?.accepted).toBe(1);
      expect(overviewB?.linked).toBe(1);
      expect(singleB?.accepted).toBe(1);
      expect(singleB?.linked).toBe(1);

      // 2. Cross-member hydration: OrderMail owned by partyA, live Email owned by partyB.
      const [retainedA] = await q
        .insert(orderMail)
        .values({
          ledgerPartyId: partyA.id,
          rawChecksum: "syn-chk-retained-a",
        })
        .returning({ id: orderMail.id });
      const mailB = await insertWithShortcode(db, "email", {
        mailboxId: "synthetic-mb-b2",
        messageId: `syn-msg-party-b-${randomUUID()}`,
        sender: "orders@vendor-alpha.example.test",
        subject: "Member B live mail",
        receivedAt: new Date("2026-06-16T12:00:00Z"),
        classification: "related",
        status: "completed",
        checksum: "syn-chk-party-b",
        ledgerPartyId: partyB.id,
        orderMailId: retainedA!.id,
      });
      // Seed an automatic email_link Decision referencing mailB as subject AND retainedA as originalId.
      const client = new Client({ connectionString: ctx.databaseUrl });
      await client.connect();
      try {
        await client.query(
          `INSERT INTO "Decision" (subject, channel, slot, field, kind, value, "actorKind", at)
           VALUES ($1, 'assignment', $2, $3, 'set', $4::jsonb, 'agent', now())`,
          [
            `email:${mailB.id}`,
            `link:${orderB.id}:ev-1`,
            `link:${orderB.id}:ev-1`,
            JSON.stringify({
              decision: "accepted",
              authority: "automatic",
              originalId: retainedA!.id,
              evidenceChecksum: "syn-chk-retained-a",
            }),
          ],
        );
      } finally {
        await client.end();
      }
      const decisionsForA = await listEmailDecisions(
        db,
        { kind: "email_link" },
        { userId: ctx.actor.userId },
      );
      expect(decisionsForA.items).toHaveLength(1);
      const leakedShortcodes = decisionsForA.items.flatMap((item) =>
        item.records.map((rec) => rec.id),
      );
      expect(leakedShortcodes).toContain(orderB.shortcode);
      expect(leakedShortcodes).not.toContain(mailB.shortcode);

      // 3. dirtyUnsettledEmailsForLinkedShipmentsPage must not skip an unsettled Email
      //    whose stale funnelLinked = true came from a now-ineligible Purchase!
      const orderIneligible = await insertWithShortcode(db, "purchase", {
        vendorId: vendorA.id,
        purchaserOverrideId: partyB.id,
        date: "2026-06-16",
      });
      const orderEligible = await insertWithShortcode(db, "purchase", {
        vendorId: vendorA.id,
        purchaserOverrideId: partyA.id,
        date: "2026-06-16",
      });
      const carrier = await insertWithShortcode(db, "vendor", {
        name: "Synthetic Carrier Catchup",
      });
      const catchupShip = await insertWithShortcode(db, "shipment", {
        name: "Synthetic Catchup Parcel",
        carrierId: carrier.id,
        purpose: "incoming",
        purchaseId: orderEligible.id,
      });
      const catchupSourceKey = `syn:catchup:${randomUUID()}`;
      const [catchupCap] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey: catchupSourceKey,
          source: {
            kind: "sms_message",
            externalKey: "msg-catchup-1",
            sender: "46339",
            sentAt: { kind: "date", value: "2026-06-16" },
            capturedAt: "2026-06-16T12:00:00.000Z",
            content: "Synthetic catchup capture",
          },
          checksum: "syn-catchup-chk",
          actorUserId: ctx.actor.userId,
        })
        .returning({ id: shipmentSourceCapture.id });
      const [catchupPkg] = await q
        .insert(shipmentSourcePackage)
        .values({
          sourceKey: catchupSourceKey,
          packageKey: "pkg-catchup",
          shipmentId: catchupShip.id,
        })
        .returning({ id: shipmentSourcePackage.id });
      await q.insert(shipmentObservation).values({
        shipmentId: catchupShip.id,
        sourceCaptureId: catchupCap!.id,
        sourceKey: catchupSourceKey,
        sourcePackageId: catchupPkg!.id,
        occurrenceKey: "occ-catchup",
        fingerprint: "fp-catchup",
        event: {
          sourceEventKey: null,
          kind: "in_transit",
          time: { kind: "date", value: "2026-06-16" },
          timeBasis: "stated_event",
          rawStatus: "In transit",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: "1Z999AA10123456784",
        },
        firstSeenAt: new Date("2026-06-16T12:00:00Z"),
        lastSeenAt: new Date("2026-06-16T12:00:00Z"),
      });
      await q
        .update(shipment)
        .set({ trackingNumber: "1Z999AA10123456784" })
        .where(eq(shipment.id, catchupShip.id));
      const staleUnsettled = await insertWithShortcode(db, "email", {
        mailboxId: "synthetic-mb-a2",
        messageId: `syn-msg-stale-funnel-${randomUUID()}`,
        sender: "ship@vendor-alpha.example.test",
        subject: "Shipment tracking notice",
        receivedAt: new Date("2026-06-16T12:10:00Z"),
        classification: "related",
        status: "unsettled",
        checksum: "syn-chk-stale-funnel",
        ledgerPartyId: partyA.id,
      });
      await withRawPg(ctx.databaseUrl, (client) =>
        client.query(
          `UPDATE "Email" SET status = 'unsettled', "funnelLinked" = true, "trackingKeys" = '[{"number":"1Z999AA10123456784","carrier":null}]'::jsonb WHERE id = $1::uuid`,
          [staleUnsettled.id],
        ),
      );
      // Stale link to partyB's Purchase (ownerEligible = true stale, live owner mismatch!).
      await q.insert(emailPurchaseLink).values({
        emailId: staleUnsettled.id,
        purchaseId: orderIneligible.id,
        kind: "linked",
        source: null,
        changed: false,
        ownerEligible: true,
      });
      const page = await dirtyUnsettledEmailsForLinkedShipmentsPage(db, null, {
        limit: 1,
      });
      expect(page.emailIds).toEqual([staleUnsettled.id]);
      expect(page.nextAfter).toBe(staleUnsettled.id);
    });
  });

  describe("#5253 DecisionCurrentState deadlock-freedom under concurrent deletes and multi-row inserts", () => {
    it("deletes winner A and runner-up B concurrently without deadlock and converges to empty/next winner", async () => {
      const subject = `product:${randomUUID()}`;
      const channel = "assignment";
      const slot = "concurrent-delete-slot";
      const runnerUpId = "00000000-0000-4000-8000-000000000010";
      const winnerId = "00000000-0000-4000-8000-000000000020";

      const setup = new Client({ connectionString: ctx.databaseUrl });
      const t1 = new Client({ connectionString: ctx.databaseUrl });
      const t2 = new Client({ connectionString: ctx.databaseUrl });
      await Promise.all([setup.connect(), t1.connect(), t2.connect()]);
      try {
        await setup.query(
          `INSERT INTO "Decision" (id, subject, channel, slot, field, kind, value, "actorKind", at)
           VALUES
             ($1::uuid, $3, $4, $5, $5, 'set', '"runner-up"'::jsonb, 'agent', '2026-06-01T00:00:00Z'),
             ($2::uuid, $3, $4, $5, $5, 'set', '"winner"'::jsonb, 'agent', '2026-06-02T00:00:00Z')`,
          [runnerUpId, winnerId, subject, channel, slot],
        );

        await t1.query("BEGIN");
        await t2.query("BEGIN");
        const {
          rows: [t2Backend],
        } = await t2.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        // Hold T1's slot lock first while T2 locks runner-up B and then blocks on slot lock.
        await t1.query(`DELETE FROM "Decision" WHERE id = $1::uuid`, [
          winnerId,
        ]);
        // T2 deletes runner-up B: acquires tuple lock on B before AFTER DELETE waits on slot lock!
        const t2Delete = t2.query(
          `DELETE FROM "Decision" WHERE id = $1::uuid`,
          [runnerUpId],
        );
        await expect
          .poll(
            async () => {
              const {
                rows: [lock],
              } = await t1.query<{ blocked: boolean }>(
                "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
                [t2Backend!.pid],
              );
              return lock?.blocked;
            },
            { timeout: 5000 },
          )
          .toBe(true);
        await t1.query("COMMIT");
        await t2Delete;
        await t2.query("COMMIT");

        const db = getDb(ctx.db);
        expect(await projectedWinner(db, subject, channel, slot)).toBeNull();
        expect(await canonicalWinner(db, subject, channel, slot)).toBeNull();
      } finally {
        await Promise.all([setup.end(), t1.end(), t2.end()]);
      }
    });

    it("serializes opposing multi-row inserts (A, B) vs (B, A) without deadlock", async () => {
      const slotA = `slot-a-${randomUUID()}`;
      const slotB = `slot-b-${randomUUID()}`;
      const subject = `product:${randomUUID()}`;
      const channel = "assignment";
      const t1 = new Client({ connectionString: ctx.databaseUrl });
      const t2 = new Client({ connectionString: ctx.databaseUrl });
      await Promise.all([t1.connect(), t2.connect()]);
      try {
        for (let round = 0; round < 10; round++) {
          const r1 = t1.query(
            `INSERT INTO "Decision" (subject, channel, slot, field, kind, value, "actorKind", at)
             VALUES
               ($1, $2, $3, $3, 'set', $5::jsonb, 'agent', now()),
               ($1, $2, $4, $4, 'set', $5::jsonb, 'agent', now())`,
            [subject, channel, slotA, slotB, JSON.stringify(`t1-${round}`)],
          );
          const r2 = t2.query(
            `INSERT INTO "Decision" (subject, channel, slot, field, kind, value, "actorKind", at)
             VALUES
               ($1, $2, $4, $4, 'set', $5::jsonb, 'agent', now()),
               ($1, $2, $3, $3, 'set', $5::jsonb, 'agent', now())`,
            [subject, channel, slotA, slotB, JSON.stringify(`t2-${round}`)],
          );
          await Promise.all([r1, r2]);
        }
        const db = getDb(ctx.db);
        for (const s of [slotA, slotB]) {
          expect(await projectedWinner(db, subject, channel, s)).toEqual(
            await canonicalWinner(db, subject, channel, s),
          );
        }
      } finally {
        await Promise.all([t1.end(), t2.end()]);
      }
    });

    it("fences REPEATABLE READ insert against concurrent DELETE of the last row in a slot", async () => {
      const subject = `product:${randomUUID()}`;
      const channel = "assignment";
      const slot = "rr-delete-vs-insert";
      const existingId = "00000000-0000-4000-8000-000000000099";
      const setup = new Client({ connectionString: ctx.databaseUrl });
      const t1 = new Client({ connectionString: ctx.databaseUrl });
      const t2 = new Client({ connectionString: ctx.databaseUrl });
      await Promise.all([setup.connect(), t1.connect(), t2.connect()]);
      try {
        await setup.query(
          `INSERT INTO "Decision" (id, subject, channel, slot, field, kind, value, "actorKind", at)
           VALUES ($1::uuid, $2, $3, $4, $4, 'set', '"newer"'::jsonb, 'agent', '2026-06-10T00:00:00Z')`,
          [existingId, subject, channel, slot],
        );

        await t1.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await t2.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        // Snapshot both transactions before any change.
        await t1.query("SELECT 1");
        const {
          rows: [writer],
        } = await t2.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

        // T1 deletes the existing newer row and holds slot lock.
        await t1.query(`DELETE FROM "Decision" WHERE id = $1::uuid`, [
          existingId,
        ]);
        // T2 inserts an older row into the same slot; blocks on slot lock until T1 commits.
        // Either connection may receive its response first after T1 commits.
        // Observe the expected serialization failure before releasing the lock.
        const t2Result = t2
          .query(
            `INSERT INTO "Decision" (subject, channel, slot, field, kind, value, "actorKind", at)
           VALUES ($1, $2, $3, $3, 'set', '"older"'::jsonb, 'agent', '2026-06-01T00:00:00Z')`,
            [subject, channel, slot],
          )
          .then(() => t2.query("COMMIT"))
          .then(
            () => null,
            (error: unknown) => error,
          );
        await expect
          .poll(
            async () => {
              const {
                rows: [lock],
              } = await t1.query<{ blocked: boolean }>(
                "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
                [writer!.pid],
              );
              return lock?.blocked;
            },
            { timeout: 5000 },
          )
          .toBe(true);
        await t1.query("COMMIT");
        const t2Error = await t2Result;
        if (t2Error) await t2.query("ROLLBACK");
        expect(findPgError(t2Error)?.code).toBe("40001");
        const db = getDb(ctx.db);
        expect(await projectedWinner(db, subject, channel, slot)).toBeNull();
        expect(await canonicalWinner(db, subject, channel, slot)).toBeNull();
      } finally {
        await Promise.all([setup.end(), t1.end(), t2.end()]);
      }
    });

    it("serializes opposing multi-row ON CONFLICT DO UPDATE upserts without deadlock and handles update-only upserts", async () => {
      const slotA = `upsert-a-${randomUUID()}`;
      const slotB = `upsert-b-${randomUUID()}`;
      const subject = `product:${randomUUID()}`;
      const channel = "assignment";
      const seedA = randomUUID();
      const seedB = randomUUID();

      const setup = new Client({ connectionString: ctx.databaseUrl });
      const t1 = new Client({ connectionString: ctx.databaseUrl });
      const t2 = new Client({ connectionString: ctx.databaseUrl });
      await Promise.all([setup.connect(), t1.connect(), t2.connect()]);
      try {
        await setup.query(
          `INSERT INTO "Decision" (id, subject, channel, slot, field, kind, value, "actorKind", at)
           VALUES
             ($1::uuid, $3, $4, $5, $5, 'set', '"init-a"'::jsonb, 'agent', '2026-06-01T00:00:00Z'),
             ($2::uuid, $3, $4, $6, $6, 'set', '"init-b"'::jsonb, 'agent', '2026-06-01T00:00:00Z')`,
          [seedA, seedB, subject, channel, slotA, slotB],
        );

        // Update-only ON CONFLICT DO UPDATE (0 inserted rows, 1 updated row) must still flush pending slots!
        await setup.query(
          `INSERT INTO "Decision" (id, subject, channel, slot, field, kind, value, "actorKind", at)
           VALUES ($1::uuid, $2, $3, $4, $4, 'set', '"updated-only"'::jsonb, 'agent', '2026-06-02T00:00:00Z')
           ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, at = EXCLUDED.at`,
          [seedA, subject, channel, slotA],
        );
        const db = getDb(ctx.db);
        expect(
          (await projectedWinner(db, subject, channel, slotA))?.value,
        ).toBe("updated-only");

        // Opposing multi-row upserts: T1 updates seedA (slot A) + inserts slot B;
        // T2 updates seedB (slot B) + inserts slot A.
        for (let round = 0; round < 10; round++) {
          const ts = new Date(
            Date.parse("2026-06-05T00:00:00Z") + round * 1000,
          ).toISOString();
          const r1 = t1.query(
            `INSERT INTO "Decision" (id, subject, channel, slot, field, kind, value, "actorKind", at)
             VALUES
               ($1::uuid, $2, $3, $4, $4, 'set', $6::jsonb, 'agent', $7::timestamp),
               (gen_random_uuid(), $2, $3, $5, $5, 'set', $6::jsonb, 'agent', $7::timestamp)
             ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, at = EXCLUDED.at`,
            [
              seedA,
              subject,
              channel,
              slotA,
              slotB,
              JSON.stringify(`t1-${round}`),
              ts,
            ],
          );
          const r2 = t2.query(
            `INSERT INTO "Decision" (id, subject, channel, slot, field, kind, value, "actorKind", at)
             VALUES
               ($1::uuid, $2, $3, $5, $5, 'set', $6::jsonb, 'agent', $7::timestamp),
               (gen_random_uuid(), $2, $3, $4, $4, 'set', $6::jsonb, 'agent', $7::timestamp)
             ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, at = EXCLUDED.at`,
            [
              seedB,
              subject,
              channel,
              slotA,
              slotB,
              JSON.stringify(`t2-${round}`),
              ts,
            ],
          );
          await Promise.all([r1, r2]);
        }

        for (const s of [slotA, slotB]) {
          expect(await projectedWinner(db, subject, channel, s)).toEqual(
            await canonicalWinner(db, subject, channel, s),
          );
        }
      } finally {
        await Promise.all([setup.end(), t1.end(), t2.end()]);
      }
    });

    it("clears DecisionCurrentState completely on TRUNCATE Decision even under REPEATABLE READ", async () => {
      const subject = `product:${randomUUID()}`;
      const channel = "assignment";
      const slot = "rr-truncate-slot";
      const t1 = new Client({ connectionString: ctx.databaseUrl });
      const t2 = new Client({ connectionString: ctx.databaseUrl });
      await Promise.all([t1.connect(), t2.connect()]);
      try {
        await t1.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        // Establish T1's snapshot before T2 inserts.
        await t1.query("SELECT 1");

        // T2 inserts into a previously empty slot and commits.
        await t2.query(
          `INSERT INTO "Decision" (subject, channel, slot, field, kind, value, "actorKind", at)
           VALUES ($1, $2, $3, $3, 'set', '"from-t2"'::jsonb, 'agent', now())`,
          [subject, channel, slot],
        );

        // T1 truncates Decision under its older REPEATABLE READ snapshot.
        await t1.query(`TRUNCATE "Decision"`);
        await t1.query("COMMIT");

        const { rows } = await t2.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM "DecisionCurrentState"`,
        );
        expect(rows[0]?.cnt).toBe(0);
      } finally {
        await Promise.all([t1.end(), t2.end()]);
      }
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
