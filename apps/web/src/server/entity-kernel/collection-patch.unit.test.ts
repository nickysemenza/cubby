import { fromPartial } from "@total-typescript/shoehorn";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { resolveCollectionPatches } from "./collection-patch";
import { loadEntityReadBinding } from "./read-binding";

/** A binding over the entity's real read schema whose detail read must not run. */
async function boundedBinding(
  entity: "financialTransaction" | "product",
  row: Record<string, unknown>,
) {
  const { repository } = await loadEntityReadBinding(entity);
  const read = vi.fn(async () => ({ data: [row] }));
  const get = vi.fn(() => {
    throw new Error("A collection patch must not hydrate the whole record.");
  });
  return {
    read,
    binding: fromPartial<Parameters<typeof resolveCollectionPatches>[1]>({
      entity,
      repository: { scaffold: repository.scaffold, read, get },
    }),
  };
}

describe("resolveCollectionPatches", () => {
  // Loading the generated bindings is slow on a cold module graph.
  beforeAll(async () => {
    await loadEntityReadBinding("financialTransaction");
    await loadEntityReadBinding("product");
  }, 60_000);

  it("reads only the patched collection, then patches its whole set", async () => {
    const { binding, read } = await boundedBinding("financialTransaction", {
      id: "FIN-TSTAA",
      allocations: [
        { purchaseId: "PUR-TSTAA", amount: -6, confirmsMerchant: true },
        { purchaseId: "PUR-TSTAB", amount: -4, confirmsMerchant: false },
      ],
    });
    const patches = await resolveCollectionPatches(
      fromPartial({}),
      binding,
      "FIN-TSTAA",
      {
        allocations: [
          { op: "remove", key: { purchaseId: "PUR-TSTAB" } },
          {
            op: "add",
            key: { purchaseId: "PUR-TSTAC" },
            value: { amount: -4 },
          },
        ],
      },
      { bulk: true },
    );
    expect(read).toHaveBeenCalledWith(
      expect.anything(),
      ["FIN-TSTAA"],
      ["allocations"],
    );
    expect(patches.get("allocations")).toEqual([
      expect.objectContaining({ purchaseId: "PUR-TSTAA", amount: -6 }),
      { purchaseId: "PUR-TSTAC", amount: -4 },
    ]);
  });

  it("refuses a collection the read schema never publishes before reading", async () => {
    const { binding, read } = await boundedBinding("product", { id: "x" });
    await expect(
      resolveCollectionPatches(
        fromPartial({}),
        binding,
        "PRD-TSTAA",
        { imageOrder: [{ op: "add", key: "IMG-TSTAA" }] },
        { bulk: true },
      ),
    ).rejects.toThrow("Cannot patch product.imageOrder");
    expect(read).not.toHaveBeenCalled();
  });
});
