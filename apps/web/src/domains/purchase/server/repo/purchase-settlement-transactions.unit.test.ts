import { describe, expect, it, vi } from "vite-plus/test";

import type { EntityKernelContext } from "~/server/entity-kernel/adapter";

const scaffoldGet = vi.hoisted(() => vi.fn());

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the generated kernel bindings have no seam; the stub scaffold returns fixture rows.
vi.mock("~/server/generated/entity-kernel-runtime.gen", () => ({
  ENTITY_KERNEL_BINDINGS: {
    financialTransaction: {
      repository: { scaffold: { get: scaffoldGet } },
      schemas: { repositoryDetail: { parse: (row: unknown) => row } },
    },
  },
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the stub contract passes fixture rows through unparsed.
vi.mock("@cubby/schemas/entity-contracts/financialTransaction", () => ({
  financialTransactionRawOut: { parse: (row: unknown) => row },
}));

const { loadSettlementTransactions } =
  await import("./purchase-settlement-transactions");

const context = {
  db: {},
  actorContext: { kind: "synthetic-actor" },
  usdaClient: {},
} as unknown as EntityKernelContext;

// A settlement review reads its candidates as one set, however many it ranks,
// and evaluates their quality live exactly as the single-record read did.
describe("loadSettlementTransactions", () => {
  it("reads N candidates in one live scaffold read, keyed by the ids given", async () => {
    scaffoldGet.mockReset();
    // The scaffold returns rows in its own order.
    scaffoldGet.mockResolvedValue({
      data: [
        { id: "FTX-2347", merchant: "Synthetic third" },
        { id: "FTX-2345", merchant: "Synthetic first" },
        { id: "FTX-2346", merchant: "Synthetic second" },
      ],
    });

    const loaded = await loadSettlementTransactions(context, [
      "FTX-2345",
      "FTX-2346",
      "FTX-2347",
      "FTX-2345",
    ]);

    expect(scaffoldGet).toHaveBeenCalledTimes(1);
    expect(scaffoldGet).toHaveBeenCalledWith(
      context.db,
      ["FTX-2345", "FTX-2346", "FTX-2347"],
      undefined,
      { actor: context.actorContext, usdaClient: context.usdaClient },
      { qualitySource: "live" },
    );
    expect([...loaded.keys()]).toEqual(["FTX-2345", "FTX-2346", "FTX-2347"]);
    expect(loaded.get("FTX-2346")).toEqual({
      id: "FTX-2346",
      merchant: "Synthetic second",
    });
  });

  it("refuses a candidate the read no longer finds, as the single read did", async () => {
    scaffoldGet.mockReset();
    scaffoldGet.mockResolvedValue({
      data: [{ id: "FTX-2345", merchant: "Synthetic first" }],
    });
    await expect(
      loadSettlementTransactions(context, ["FTX-2345", "FTX-2346"]),
    ).rejects.toThrow("wrong financial transaction detail");
  });

  it("reads nothing for no candidates", async () => {
    scaffoldGet.mockReset();
    expect((await loadSettlementTransactions(context, [])).size).toBe(0);
    expect(scaffoldGet).not.toHaveBeenCalled();
  });
});
