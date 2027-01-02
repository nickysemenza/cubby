import { describe, expect, it, vi } from "vite-plus/test";

import type { EntityKernelContext } from "~/server/entity-kernel/adapter";

const scaffoldGet = vi.hoisted(() => vi.fn());

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- stub the lazy entity binding loader so the scaffold returns fixture rows.
vi.mock("~/server/entity-kernel/plugins", () => ({
  loadEntityBinding: async () => ({
    repository: { scaffold: { get: scaffoldGet } },
    schemas: { repositoryDetail: { parse: (row: unknown) => row } },
  }),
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
  it("refuses a candidate the read no longer finds, as the single read did", async () => {
    scaffoldGet.mockReset();
    scaffoldGet.mockResolvedValue({
      data: [{ id: "FTX-2345", merchant: "Synthetic first" }],
    });
    await expect(
      loadSettlementTransactions(context, ["FTX-2345", "FTX-2346"]),
    ).rejects.toThrow("wrong financial transaction detail");
  });
});
