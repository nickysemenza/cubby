import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  importOrderHistory,
  memberImportWorld,
} from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { computeBatch } from "~/server/kernel/compute";
import { productionKernel } from "~/server/kernel/kernel";

// A held Drift is approved by recomputing its scope alone, so an order-backed
// purchaseEvent scope computed in a batch must hash the inputs it does alone.
describe("purchaseEvent batch inputs", () => {
  const ctx = withTestDb();

  it("hashes each batch-computed order scope's inputs as it computes alone", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: "ForgeWear",
        website: "https://shop.forgewear.example/orders",
        browserDomains: ["shop.forgewear.example"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    for (const [index, orderId] of [
      "FW-SYN-7001",
      "FW-SYN-7002",
      "FW-SYN-7003",
    ].entries())
      await importOrderHistory(ctx.db, ctx.actor, {
        ledgerPartyId: party.id,
        vendorAccountId: account.id,
        orderId,
        orderedAt: "2026-09-01T12:00:00.000Z",
        lines: [{ title: `Synthetic work glove ${index}`, amount: 20 + index }],
        revision: "a",
      });
    const q = repositoryQueries(ctx.db);
    // Each order scope owns its own Purchase, so a batchmate's RecordKeys
    // differ from its own.
    const scopes = (
      await q
        .selectDistinct({ key: recordKey.scopeKey })
        .from(recordKey)
        .where(
          and(
            eq(recordKey.scopeKind, "purchaseEvent"),
            eq(recordKey.entity, "purchase"),
          ),
        )
        .orderBy(recordKey.scopeKey)
    ).map(({ key }) => ({ kind: "purchaseEvent", key }));
    expect(scopes).toHaveLength(3);

    const { registry } = await productionKernel();
    const reconciler = registry.reconcilers.get("purchaseEvent")!;
    const mode = { db: ctx.db, locked: false, hideBaseline: false };
    const batched = await computeBatch(q, registry, reconciler, scopes, mode);
    for (const [index, scope] of scopes.entries()) {
      const [alone] = await computeBatch(
        q,
        registry,
        reconciler,
        [scope],
        mode,
      );
      expect(alone!.error).toBeNull();
      expect(batched[index]!.scope).toEqual(scope);
      expect(batched[index]!.inputsHash).toBe(alone!.inputsHash);
    }
  });
});
