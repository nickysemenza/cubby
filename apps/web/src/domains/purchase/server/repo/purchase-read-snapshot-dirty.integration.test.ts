import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { runPurpose } from "@cubby/schemas/purchase-import";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedDirtyTarget,
} from "~/server/db/derived-write-schema";
import { getDb } from "~/server/db/helpers/core";
import {
  externalSource,
  ledgerSourceClaim,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

import {
  dirtyPurchaseSnapshotIdsSql,
  purchaseReadSnapshotSink,
  purchaseSnapshotOrLiveSql,
  refreshPurchaseReadSnapshots,
} from "./purchase-read-snapshot";

describe("Purchase snapshot invalidation", () => {
  const ctx = withTestDb();

  it("reaches a claim's current and prior Purchase owners", async () => {
    const db = getDb(ctx.db);
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic claim vendor",
    });
    const current = await insert(ctx.db, "purchase", { vendorId: vendor.id });
    const prior = await insert(ctx.db, "purchase", { vendorId: vendor.id });
    const currentLine = await insert(ctx.db, "expense", {
      purchaseId: current.id,
      name: "Synthetic current line",
      costType: "materials",
    });
    const priorLine = await insert(ctx.db, "expense", {
      purchaseId: prior.id,
      name: "Synthetic prior line",
      costType: "materials",
    });
    await db
      .insert(externalSource)
      .values({ slug: "snapshot-claim", label: "Synthetic claim" });
    const [claim] = await db
      .insert(ledgerSourceClaim)
      .values({
        expenseId: currentLine.id,
        source: "snapshot-claim",
        sourceKey: "synthetic-claim",
        sourceKeyVersion: 1,
        normalizedEvidence: {
          amount: -10,
          occurredOn: "2026-02-01",
          description: "Synthetic credit",
          context: null,
          disambiguator: null,
        },
        targetAmountMinor: -1_000n,
        reconciliationDecision: "amounts_match",
      })
      .returning({ id: ledgerSourceClaim.id });
    await refreshPurchaseReadSnapshots(ctx.db, [current.id, prior.id]);
    await db.delete(derivedDirtyTarget);
    await db.insert(derivedDirtyTarget).values({
      compute: "table:LedgerSourceClaim",
      entityId: claim!.id,
      op: "update",
      columns: ["expenseId"],
      previous: { expenseId: [priorLine.id] },
    });
    const dirty = await db.execute<{ id: string }>(
      dirtyPurchaseSnapshotIdsSql(),
    );
    expect(dirty.rows.map(({ id }) => id).sort()).toEqual(
      [current.id, prior.id].sort(),
    );
  });

  it("maps capture runs and cleared assignment subjects to the original observation", async () => {
    const db = getDb(ctx.db);
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic capture vendor",
    });
    const order = await insert(ctx.db, "purchase", { vendorId: vendor.id });
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic capture member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const capture = await insert(ctx.db, "run", {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic capture member",
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "manual",
      agentSessionId: "synthetic-snapshot-run",
      purpose: runPurpose.parse("photo_inventory"),
      coordinatorModel: coordinatorModelFor("photo_inventory"),
      status: "running",
    });
    await db.insert(sourceOrderObservation).values({
      purchaseId: order.id,
      vendorId: vendor.id,
      runId: capture.id,
      orderKey: "synthetic-order",
      sourceKind: "vendor_export",
      sourceExternalKey: "synthetic-capture",
      checksum: "a".repeat(64),
      contentFingerprint: "b".repeat(64),
      extraction: {
        status: "ready",
        candidate: {
          orderId: "synthetic-order",
          currency: "USD",
          merchant: vendor.name,
          orderedAt: "2026-01-01",
          printedGrandTotal: 10,
          lines: [],
          payments: [],
        },
      },
      factKeys: ["synthetic-fact"],
      productBindings: [],
    });
    await refreshPurchaseReadSnapshots(ctx.db, [order.id]);
    const dirtyForOrder = async () =>
      (
        await db.execute<{ id: string }>(
          sql`SELECT id FROM (${dirtyPurchaseSnapshotIdsSql()}) dirty WHERE id = ${order.id}`,
        )
      ).rows;
    await db.delete(derivedDirtyTarget);
    expect(await dirtyForOrder()).toEqual([]);
    await db.insert(derivedDirtyTarget).values({
      compute: "table:Run",
      entityId: capture.id,
      op: "update",
      columns: ["vendorAccountId"],
    });
    expect(await dirtyForOrder()).toEqual([{ id: order.id }]);

    await db.delete(derivedDirtyTarget);
    const id = "a5ecfc6d-b7ad-4142-a8a1-3a062088b9a7";
    const subject = "purchaseEvent:synthetic-fact";
    await db.insert(derivedDirtyTarget).values({
      compute: "table:Decision",
      entityId: id,
      op: "delete",
      previous: { subject: [subject] },
    });
    expect(await dirtyForOrder()).toEqual([{ id: order.id }]);
    expect(
      await purchaseReadSnapshotSink.peers!(
        ctx.db,
        [
          {
            table: "Decision",
            ids: [id],
            columns: [],
            previous: { subject: [subject] },
          },
        ],
        20,
      ),
    ).toEqual([order.id]);
  });

  it("serves stored Purchase snapshots during broad/sweep markers while still falling back live for directly dirty rows", async () => {
    const db = getDb(ctx.db);
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic broad vendor",
    });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-01",
      statedTotal: 5_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      name: "Synthetic broad line",
      date: "2026-06-01",
      cost: 5_000n,
      costType: "materials",
    });
    await refreshPurchaseReadSnapshots(ctx.db, [order.id]);
    await db.delete(derivedDirtyTarget);

    // Broad/sweep markers and LedgerParty updates must NOT force full-table live recomputation.
    await db.insert(derivedDirtyTarget).values([
      {
        compute: "sweep:purchase.readSnapshot",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "sweep",
      },
      {
        compute: "table:Purchase",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "update",
      },
      {
        compute: "table:Email",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "update",
      },
      {
        compute: "table:LedgerParty",
        entityId: vendor.id,
        op: "update",
      },
    ]);

    const dirtyUnderBroad = await db.execute<{ id: string }>(
      dirtyPurchaseSnapshotIdsSql(),
    );
    expect(dirtyUnderBroad.rows).toEqual([]);

    const readSource = async () => {
      const [row] = await db
        .select({
          source: purchaseSnapshotOrLiveSql(
            sql`${purchase.id}`,
            sql`'snapshot'::text`,
            sql`'live'::text`,
          ),
        })
        .from(purchase)
        .where(sql`${purchase.id} = ${order.id}`);
      return row?.source;
    };
    expect(await readSource()).toBe("snapshot");

    // A direct narrow dirty row for this specific Purchase still falls back to live.
    await db.insert(derivedDirtyTarget).values({
      compute: "table:Purchase",
      entityId: order.id,
      op: "update",
      columns: ["statedTotalMinor"],
    });
    expect(await readSource()).toBe("live");
    const dirtyUnderNarrow = await db.execute<{ id: string }>(
      dirtyPurchaseSnapshotIdsSql(),
    );
    expect(dirtyUnderNarrow.rows).toEqual([{ id: order.id }]);
  });
});
