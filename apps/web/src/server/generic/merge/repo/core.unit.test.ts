import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Database, DrizzleTransaction } from "~/server/db";
import * as plugins from "~/server/entity-kernel/plugins";
import * as shortcodeResolver from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  assertDistinctMergeTargets,
  mergeNotes,
  repointEdge,
  resolveMergeTargets,
  suggestMergeSurvivor,
} from "./core";

describe("mergeNotes", () => {
  it("preserves original whitespace and removes only exact duplicate texts", () => {
    expect(
      mergeNotes(null, "", "  First\n", "Second  ", "  First\n", "Second"),
    ).toBe("  First\n\n\nSecond  \n\nSecond");
    expect(mergeNotes(null, "")).toBeNull();
    expect(mergeNotes("  ", null)).toBe("  ");
  });
});

describe("assertDistinctMergeTargets", () => {
  it("accepts a keeper distinct from every merge target", () => {
    expect(() =>
      assertDistinctMergeTargets("ingredient", "ING-KEEP", [
        "ING-LOSE",
        "ING-OTHER",
      ]),
    ).not.toThrow();
  });

  it("rejects naming the keeper anywhere among the merge targets", () => {
    let error: unknown;
    try {
      assertDistinctMergeTargets("ingredient", "ING-KEEP", [
        "ING-LOSE",
        "ING-KEEP",
        "ING-KEEP",
      ]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: "BAD_REQUEST",
      reason: "MERGE_SELF_REFERENCE",
    });
  });
});

describe("resolveMergeTargets", () => {
  it("rejects self-merge when different spellings resolve to the same EntityId", async () => {
    const sameId = "00000000-0000-4000-8000-000000000001";
    const resolveSpy = vi
      .spyOn(shortcodeResolver, "resolveAllOrThrow")
      .mockResolvedValueOnce([sameId, sameId] as never);
    try {
      await expect(
        resolveMergeTargets(fromPartial<Database>({}), {
          entity: "product",
          keepId: "PRD-ABCD",
          mergeIds: ["prd-abcd"],
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        reason: "MERGE_SELF_REFERENCE",
      });
    } finally {
      resolveSpy.mockRestore();
    }
  });
});

describe("suggestMergeSurvivor", () => {
  it("prefers most connections, then the oldest, then the lowest code", () => {
    const candidate = (
      id: string,
      connectionCount: number,
      createdAt: string,
    ) => ({
      id,
      connectionCount,
      createdAt,
    });
    expect(
      suggestMergeSurvivor([
        candidate("VEN-OLD", 1, "2024-01-01T00:00:00.000Z"),
        candidate("VEN-BUSY", 4, "2025-06-01T00:00:00.000Z"),
      ])?.id,
    ).toBe("VEN-BUSY");
    expect(
      suggestMergeSurvivor([
        candidate("VEN-NEW", 2, "2025-06-01T00:00:00.000Z"),
        candidate("VEN-OLD", 2, "2024-01-01T00:00:00.000Z"),
      ])?.id,
    ).toBe("VEN-OLD");
    expect(
      suggestMergeSurvivor([
        candidate("VEN-B", 0, "2024-01-01T00:00:00.000Z"),
        candidate("VEN-A", 0, "2024-01-01T00:00:00.000Z"),
      ])?.id,
    ).toBe("VEN-A");
  });
});

function mockRepointTx(returnedRows: readonly { id: string }[]) {
  const patches: Record<string, unknown>[] = [];
  const tx = fromPartial<DrizzleTransaction>({
    update: vi.fn(() => ({
      set: vi.fn((patch: Record<string, unknown>) => {
        patches.push(patch);
        return {
          where: vi.fn(() => ({
            returning: vi.fn(async () => [...returnedRows]),
          })),
        };
      }),
    })),
  });
  return { tx, patches };
}

describe("repointEdge", () => {
  const fromId = "00000000-0000-4000-8000-000000000010";
  const toId = "00000000-0000-4000-8000-000000000020";

  it("defers Purchase vendor/order identity when Purchase.vendorId rows move, and skips when empty", async () => {
    const movedPurchaseId = "00000000-0000-4000-8000-000000000031";
    const deferPurchaseVendorOrderIdentity = vi.fn(async () => undefined);
    const purchaseGuardSpy = vi
      .spyOn(plugins, "loadPurchaseOrderIdentityGuard")
      .mockResolvedValue({ deferPurchaseVendorOrderIdentity } as never);
    try {
      const moved = mockRepointTx([{ id: movedPurchaseId }]);
      const ids = await repointEdge(moved.tx, "vendor", "Purchase.vendorId", {
        from: [fromId],
        to: toId,
        liveOnly: true,
      });
      expect(ids).toEqual([movedPurchaseId]);
      expect(moved.patches).toEqual([{ vendorId: toId }]);
      expect(deferPurchaseVendorOrderIdentity).toHaveBeenCalledExactlyOnceWith(
        moved.tx,
        [
          {
            purchaseId: movedPurchaseId,
            baseline: { kind: "update", before: null },
          },
        ],
      );

      deferPurchaseVendorOrderIdentity.mockClear();
      const empty = mockRepointTx([]);
      const emptyIds = await repointEdge(
        empty.tx,
        "vendor",
        "Purchase.vendorId",
        { from: [fromId], to: toId, liveOnly: true },
      );
      expect(emptyIds).toEqual([]);
      expect(deferPurchaseVendorOrderIdentity).not.toHaveBeenCalled();
    } finally {
      purchaseGuardSpy.mockRestore();
    }
  });

  it("routes Shipment repoints through loadShipmentIdentityGuard without Purchase deferral", async () => {
    const movedShipmentId = "00000000-0000-4000-8000-000000000041";
    const writeShipmentIdentityRows = vi.fn(
      async (_tx, _table, change, write) => write(change.where),
    );
    const shipmentGuardSpy = vi
      .spyOn(plugins, "loadShipmentIdentityGuard")
      .mockResolvedValue({ writeShipmentIdentityRows } as never);
    const purchaseGuardSpy = vi.spyOn(
      plugins,
      "loadPurchaseOrderIdentityGuard",
    );
    try {
      const { tx, patches } = mockRepointTx([{ id: movedShipmentId }]);
      const ids = await repointEdge(tx, "purchase", "Shipment.purchaseId", {
        from: [fromId],
        to: toId,
        liveOnly: false,
      });
      expect(ids).toEqual([movedShipmentId]);
      expect(patches).toEqual([{ purchaseId: toId }]);
      expect(writeShipmentIdentityRows).toHaveBeenCalledWith(
        tx,
        "Shipment",
        expect.objectContaining({ op: "update", patch: { purchaseId: toId } }),
        expect.any(Function),
      );
      expect(purchaseGuardSpy).not.toHaveBeenCalled();
    } finally {
      shipmentGuardSpy.mockRestore();
      purchaseGuardSpy.mockRestore();
    }
  });
});
