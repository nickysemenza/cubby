import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";

import type { DrizzleTransaction } from "~/server/db";
import * as plugins from "~/server/entity-kernel/plugins";
import * as kernelWrites from "~/server/generic/removal/repo/kernel-writes";

import { applyMergePolicy } from "./dispositions";

function mockMergeTx(rowsByTable: Readonly<Record<string, { id: string }[]>>) {
  const updates: { table: string; patch: Record<string, unknown> }[] = [];
  const tx = fromPartial<DrizzleTransaction>({
    update: vi.fn((table: PgTable) => ({
      set: vi.fn((patch: Record<string, unknown>) => ({
        where: vi.fn(() => ({
          returning: vi.fn(async () => {
            const name = getTableName(table);
            updates.push({ table: name, patch });
            return rowsByTable[name] ?? [];
          }),
        })),
      })),
    })),
  });
  return { tx, updates };
}

describe("applyMergePolicy", () => {
  it("guards Shipment repoints via loadShipmentIdentityGuard and counts repointed rows", async () => {
    const keepId = parseEntityId(
      "vendor",
      "00000000-0000-4000-8000-000000000101",
    );
    const loserId = parseEntityId(
      "vendor",
      "00000000-0000-4000-8000-000000000102",
    );
    const { tx, updates } = mockMergeTx({
      Shipment: [{ id: "00000000-0000-4000-8000-000000000201" }],
      Product: [
        { id: "00000000-0000-4000-8000-000000000202" },
        { id: "00000000-0000-4000-8000-000000000203" },
      ],
    });
    const gateSpy = vi
      .spyOn(kernelWrites, "enterRemovalGate")
      .mockResolvedValue(undefined);
    const writeShipmentIdentityRows = vi.fn(
      async (_tx, _table, change, write) => write(change.where),
    );
    const shipmentGuardSpy = vi
      .spyOn(plugins, "loadShipmentIdentityGuard")
      .mockResolvedValue({ writeShipmentIdentityRows } as never);
    const deferPurchaseVendorOrderIdentity = vi.fn(async () => undefined);
    const purchaseGuardSpy = vi
      .spyOn(plugins, "loadPurchaseOrderIdentityGuard")
      .mockResolvedValue({ deferPurchaseVendorOrderIdentity } as never);

    try {
      const counts = await applyMergePolicy(tx, {
        entity: "vendor",
        keepId,
        loserIds: [loserId],
        liveOnly: true,
        overrides: {
          "FinancialAccount.providerVendorId": vi.fn(async () => undefined),
          "VendorAccount.vendorId": vi.fn(async () => undefined),
          "Purchase.vendorId": vi.fn(async () => undefined),
          "Color.brandId": vi.fn(async () => undefined),
        },
      });

      expect(gateSpy).toHaveBeenCalledExactlyOnceWith(tx);
      expect(shipmentGuardSpy).toHaveBeenCalledOnce();
      expect(writeShipmentIdentityRows).toHaveBeenCalledWith(
        tx,
        "Shipment",
        expect.objectContaining({
          op: "update",
          patch: { carrierId: keepId },
        }),
        expect.any(Function),
      );
      expect(counts["Shipment.carrierId"]).toBe(1);
      expect(counts["Product.brandId"]).toBe(2);
      expect(updates).toContainEqual({
        table: "Product",
        patch: { brandId: keepId },
      });
      expect(purchaseGuardSpy).not.toHaveBeenCalled();
      expect(deferPurchaseVendorOrderIdentity).not.toHaveBeenCalled();
    } finally {
      gateSpy.mockRestore();
      shipmentGuardSpy.mockRestore();
      purchaseGuardSpy.mockRestore();
    }
  });

  it("does not defer Purchase vendor/order identity for non-identity Purchase columns", async () => {
    const keepId = parseEntityId(
      "vendorAccount",
      "00000000-0000-4000-8000-000000000301",
    );
    const loserId = parseEntityId(
      "vendorAccount",
      "00000000-0000-4000-8000-000000000302",
    );
    const { tx } = mockMergeTx({
      Purchase: [{ id: "00000000-0000-4000-8000-000000000303" }],
    });
    const gateSpy = vi
      .spyOn(kernelWrites, "enterRemovalGate")
      .mockResolvedValue(undefined);
    const purchaseGuardSpy = vi.spyOn(
      plugins,
      "loadPurchaseOrderIdentityGuard",
    );

    try {
      const counts = await applyMergePolicy(tx, {
        entity: "vendorAccount",
        keepId,
        loserIds: [loserId],
        liveOnly: true,
        overrides: {
          "ImportSourceOrder.vendorAccountId": vi.fn(async () => undefined),
        },
      });

      expect(counts["Purchase.vendorAccountId"]).toBe(1);
      expect(purchaseGuardSpy).not.toHaveBeenCalled();
    } finally {
      gateSpy.mockRestore();
      purchaseGuardSpy.mockRestore();
    }
  });
});
