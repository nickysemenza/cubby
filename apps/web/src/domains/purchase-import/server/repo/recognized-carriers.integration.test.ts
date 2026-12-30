/**
 * Failures: the set-based carrier fill overwrote a member's carrier decision,
 * touched a rejected Shipment, lost the AuditLog undo row, or grew statements
 * with the page.
 */
import { and, eq, inArray } from "drizzle-orm";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  shipment,
  shipmentPackageObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import { applyRecognizedCarriers } from "./recognized-carriers";

describe("applyRecognizedCarriers", () => {
  const ctx = withTestDb();

  it("fills open Shipments in one set write, honoring rejection and member carrier decisions", async () => {
    const carrier = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Parcel Express",
    });
    // The writer takes recognized ids; tracking evidence is the caller's
    // concern (a tracked Shipment needs dated observations to exist).
    const parcel = (name: string) =>
      insertFieldsFixture(ctx.db, "shipment", { name, purpose: "incoming" });
    const open = await parcel("Synthetic open parcel");
    const rejected = await parcel("Synthetic rejected parcel");
    const decided = await parcel("Synthetic decided parcel");
    const extra = await parcel("Synthetic second parcel");
    await getDb(ctx.db)
      .insert(decision)
      .values([
        {
          channel: "rejection",
          kind: "reject",
          subject: `shipment:${rejected.id}`,
          slot: "",
          field: null,
          actorKind: "member",
          actorId: ctx.actor.userId,
        },
        {
          channel: "assignment",
          kind: "none",
          subject: `shipment:${decided.id}`,
          slot: "carrierId",
          field: "carrierId",
          value: null,
          actorKind: "member",
          actorId: ctx.actor.userId,
        },
      ]);
    const ids = [open.id, rejected.id, decided.id, extra.id];

    const applied = await expectStatementBudget(
      () =>
        applyRecognizedCarriers(
          ctx.db,
          ids.map((id) => ({ id, carrierId: carrier.id })),
        ),
      // Constant O(1) across the page (includes the 4 app-owned guard statements:
      // coarse lock, FOR NO KEY UPDATE capture, ShipmentIdentityLock bump, and
      // deferred beforeCommit identity validation).
      { statements: 12, parameters: 20 },
    );

    expect(applied).toBe(2);
    const carriers = new Map(
      (
        await getDb(ctx.db)
          .select({ id: shipment.id, carrierId: shipment.carrierId })
          .from(shipment)
          .where(inArray(shipment.id, ids))
      ).map((row) => [row.id, row.carrierId]),
    );
    expect(carriers.get(open.id)).toBe(carrier.id);
    expect(carriers.get(extra.id)).toBe(carrier.id);
    expect(carriers.get(rejected.id)).toBeNull();
    expect(carriers.get(decided.id)).toBeNull();

    const observed = await getDb(ctx.db)
      .select({ scopeKey: shipmentPackageObservation.scopeKey })
      .from(shipmentPackageObservation)
      .where(
        inArray(
          shipmentPackageObservation.scopeKey,
          ids.map((id) => `shipment:${id}`),
        ),
      );
    expect(observed.map((row) => row.scopeKey).sort()).toEqual(
      [open.id, decided.id, extra.id].map((id) => `shipment:${id}`).sort(),
    );

    const audits = await getDb(ctx.db)
      .select({ entityId: auditLog.entityId, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "shipment"),
          eq(auditLog.action, "update"),
          inArray(auditLog.entityId, ids),
        ),
      );
    expect(audits.map((row) => row.entityId).sort()).toEqual(
      [open.id, extra.id].sort(),
    );
    for (const audit of audits)
      expect(audit.changes).toMatchObject({
        carrierId: { from: null, to: carrier.id },
      });

    // A second pass finds nothing left to fill.
    expect(
      await applyRecognizedCarriers(
        ctx.db,
        ids.map((id) => ({ id, carrierId: carrier.id })),
      ),
    ).toBe(0);
  });
});
