import { systemActor } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import * as identityGuard from "~/domains/product/server/repo/identity-guard";
import * as identifierSource from "~/domains/product/server/repo/product-identifier-source";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";

import { ensureReceiptLineProducts } from "./receipt-product-auto-create";

const purchaseId = parseEntityId(
  "purchase",
  "00000000-0000-4000-8000-000000000101",
);
const vendorId = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000102",
);

function fakeDb() {
  const client = fromPartial<DatabaseClient & { rollback: () => void }>({
    rollback: () => undefined,
    execute: async () => ({ rows: [{ expectation: null }] }),
    transaction: async (run: (inner: DatabaseClient) => Promise<unknown>) =>
      run(client),
  });
  return createDatabase(() => ({
    client,
    withConnection: (run) => run(client),
  }));
}

function makeInput(productUrl?: string) {
  return {
    purchaseId,
    vendorId,
    booking: fromPartial<
      Parameters<typeof ensureReceiptLineProducts>[1]["booking"]
    >({
      observation: {
        sourceKind: "vendor_export",
        extraction: { status: "ready" },
      },
      refund: false,
      cancelled: false,
      policy: { unpriced: false },
      lines: [
        {
          lineIndex: 0,
          title: "Synthetic stainless kettle",
          lineKind: "principal",
          amountMinor: 3500n,
          costType: "materials",
          productId: null,
          sku: "SYN-KETTLE-01",
          productUrl,
        },
        {
          lineIndex: 1,
          title: "Synthetic replacement lid",
          lineKind: "principal",
          amountMinor: 900n,
          costType: "materials",
          productId: null,
          sku: "SYN-LID-01",
          productUrl,
        },
      ],
    }),
    existingMatches: new Map(),
    blockedLineIndexes: new Set<number>(),
    actor: systemActor(),
  };
}

describe("ensureReceiptLineProducts identifier-source error handling", () => {
  it("caches null on expected issuer refusals without failing settlement", async ({
    onTestFinished,
  }) => {
    const resolve = vi
      .spyOn(identifierSource, "resolveProductIdentifierSource")
      .mockRejectedValue(
        new Error(
          "Identifier issuer is unset for VND-SYN1, whose sources legacy already hold Product identifiers.",
        ),
      );
    onTestFinished(() => resolve.mockRestore());

    const result = await ensureReceiptLineProducts(
      fakeDb(),
      makeInput("https://shop.example/kettle"),
    );

    expect(result.size).toBe(0);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("abstains on malformed non-HTTP product URLs without opening a registration savepoint", async ({
    onTestFinished,
  }) => {
    const resolve = vi.spyOn(
      identifierSource,
      "resolveProductIdentifierSource",
    );
    onTestFinished(() => resolve.mockRestore());

    const result = await ensureReceiptLineProducts(
      fakeDb(),
      makeInput("ftp://shop.example/kettle"),
    );

    expect(result.size).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("propagates unexpected database timeouts and runtime failures instead of caching null", async ({
    onTestFinished,
  }) => {
    const timeout = Object.assign(
      new Error("canceling statement due to statement timeout"),
      {
        code: "57014",
      },
    );
    const resolve = vi
      .spyOn(identifierSource, "resolveProductIdentifierSource")
      .mockRejectedValueOnce(timeout)
      .mockRejectedValueOnce(new RangeError("Synthetic unexpected bug"));
    onTestFinished(() => resolve.mockRestore());

    await expect(
      ensureReceiptLineProducts(
        fakeDb(),
        makeInput("https://shop.example/kettle"),
      ),
    ).rejects.toBe(timeout);

    await expect(
      ensureReceiptLineProducts(
        fakeDb(),
        makeInput("https://shop.example/kettle"),
      ),
    ).rejects.toThrow("Synthetic unexpected bug");
  });

  it("retries once on a concurrent ExternalSource_vendor_issuer_key unique violation", async ({
    onTestFinished,
  }) => {
    const uniqueRace = Object.assign(new Error("duplicate issuer"), {
      code: "23505",
      constraint: "ExternalSource_vendor_issuer_key",
    });
    const resolve = vi
      .spyOn(identifierSource, "resolveProductIdentifierSource")
      .mockRejectedValueOnce(uniqueRace)
      .mockResolvedValueOnce("vendor-syn-issuer");
    const loadFacts = vi
      .spyOn(identityGuard, "loadProductCreationFacts")
      .mockResolvedValue(new Map());
    onTestFinished(() => {
      resolve.mockRestore();
      loadFacts.mockRestore();
    });

    const result = await ensureReceiptLineProducts(
      fakeDb(),
      makeInput("https://shop.example/kettle"),
    );

    expect(result.size).toBe(0);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(loadFacts).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining([
        expect.objectContaining({
          identifiers: expect.arrayContaining([
            expect.objectContaining({ source: "vendor-syn-issuer" }),
          ]),
        }),
      ]),
    );
  });
});
