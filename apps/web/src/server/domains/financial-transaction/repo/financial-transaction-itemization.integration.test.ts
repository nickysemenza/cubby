import type { FinancialTransactionFilters } from "@cubby/schemas/financial-transaction";
import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  findOrCreateVendor,
  readVendorById,
} from "~/server/domains/vendor/repo/vendor";
import {
  createProductIdentityFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { financialTransactionScaffold } from "./financial-transaction";

// Failure modes this guards:
//  - a charge that is one of several on a purchase (installments, combined
//    orders) compared against the whole purchase's lines;
//  - a purchase booked as productless lump rows read as "itemized";
//  - a void sibling charge turning a solo charge into a shared one;
//  - a charge split across purchases losing its per-purchase comparison;
//  - a charge split across an itemized and a lump purchase read as itemized,
//    or as a mismatch when the itemized one disagrees with its lines;
//  - the verdict filter compiling on the rows leg but not the count leg.
describe("financial transaction itemization verdict", () => {
  const ctx = withTestDb();
  const page = { pageIndex: 0, pageSize: 100 };

  const seed = async () => {
    const accountId = (
      await createRepoEntity(ctx, "financialAccount", {
        name: "Itemization Visa",
        identity: { kind: "credit_card", network: "visa" },
        cardNumbers: [],
        sourceAliases: [],
      })
    ).output.id;
    const vendor = await readVendorById(
      ctx.db,
      await findOrCreateVendor(ctx.db, "Itemization Vendor"),
    );
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Itemization test good" }),
      ctx.actor,
    );

    const purchase = async (orderId: string) =>
      (
        await createRepoEntity(ctx, "purchase", {
          date: "2024-01-15",
          vendorId: vendor.id,
          orderId,
        })
      ).output.id;

    const line = (
      purchaseId: PurchaseShortcode,
      cost: number,
      itemized: boolean,
    ) =>
      createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: `line ${cost}`,
          cost,
          purchaseId,
          ...(itemized
            ? { productId: product.id, productQuantity: 1 }
            : { lineBasis: "allocation" }),
        }),
      );

    const charge = async (
      amount: number,
      allocations: { purchaseId: PurchaseShortcode; amount: number }[],
      status: "posted" | "void" = "posted",
    ) =>
      (
        await createRepoEntity(ctx, "financialTransaction", {
          accountId,
          kind: "purchase",
          status,
          postedDate: status === "posted" ? "2026-01-01" : null,
          amount,
          merchant: `charge ${amount} ${allocations.length} ${status}`,
          allocations,
        })
      ).output.id;

    return { purchase, line, charge };
  };

  const verdicts = async (filters: FinancialTransactionFilters = {}) => {
    const listed = await financialTransactionScaffold.read(ctx.db, {
      filters,
      sorts: [],
      pagination: page,
    });
    return new Map(
      listed.data.map((row) => [
        z.string().nullish().parse(row.merchant),
        row.itemization,
      ]),
    );
  };

  // Seeds ~a dozen purchases, lines, and charges serially; ~9s on CI already.
  it(
    "classifies each charge and filters by verdict",
    { timeout: 30_000 },
    async () => {
      const { purchase, line, charge } = await seed();

      const lump = await purchase("lump");
      await line(lump, 100, false);
      await charge(100, [{ purchaseId: lump, amount: 100 }]);

      const matched = await purchase("matched");
      await line(matched, 30, true);
      await line(matched, 20, true);
      await charge(50, [{ purchaseId: matched, amount: 50 }]);

      const short = await purchase("short");
      await line(short, 30, true);
      await charge(45, [{ purchaseId: short, amount: 45 }]);

      // Two installments against one itemized purchase: neither charge is
      // compared to the full set of lines on its own.
      const shared = await purchase("shared");
      await line(shared, 60, true);
      await line(shared, 40, true);
      await charge(60, [{ purchaseId: shared, amount: 60 }]);
      await charge(40, [{ purchaseId: shared, amount: 40 }]);

      // A voided sibling does not make the live charge shared.
      const voided = await purchase("voided");
      await line(voided, 21, true);
      await charge(21, [{ purchaseId: voided, amount: 21 }]);
      await charge(21, [{ purchaseId: voided, amount: 21 }], "void");

      // One charge split across two solo-charged purchases.
      const splitA = await purchase("split-a");
      const splitB = await purchase("split-b");
      await line(splitA, 10, true);
      await line(splitB, 15, true);
      await charge(25, [
        { purchaseId: splitA, amount: 10 },
        { purchaseId: splitB, amount: 15 },
      ]);

      // One itemized purchase cannot vouch for a lump one on the same charge.
      const mixedItemized = await purchase("mixed-itemized");
      const mixedLump = await purchase("mixed-lump");
      await line(mixedItemized, 11, true);
      await line(mixedLump, 13, false);
      await charge(24, [
        { purchaseId: mixedItemized, amount: 11 },
        { purchaseId: mixedLump, amount: 13 },
      ]);

      // A lump Purchase decides the verdict before an itemized mismatch does.
      const mismatchItemized = await purchase("mixed-mismatch-itemized");
      const mismatchLump = await purchase("mixed-mismatch-lump");
      await line(mismatchItemized, 12, true);
      await line(mismatchLump, 13, false);
      await charge(30, [
        { purchaseId: mismatchItemized, amount: 17 },
        { purchaseId: mismatchLump, amount: 13 },
      ]);

      await charge(7, []);

      // Verdicts are live: no quality publication precedes this read.
      const all = await verdicts();
      expect(all.get("charge 7 0 posted")).toBe("bare");
      expect(all.get("charge 100 1 posted")).toBe("lump");
      expect(all.get("charge 50 1 posted")).toBe("itemized_match");
      expect(all.get("charge 45 1 posted")).toBe("itemized_mismatch");
      expect(all.get("charge 60 1 posted")).toBe("shared");
      expect(all.get("charge 40 1 posted")).toBe("shared");
      expect(all.get("charge 21 1 posted")).toBe("itemized_match");
      expect(all.get("charge 25 2 posted")).toBe("itemized_match");
      expect(all.get("charge 24 2 posted")).toBe("lump");
      expect(all.get("charge 30 2 posted")).toBe("lump");

      const only = async (
        itemization: FinancialTransactionFilters["itemization"],
      ) =>
        [...(await verdicts({ itemization })).keys()]
          .filter((merchant): merchant is string =>
            Boolean(merchant?.endsWith("posted")),
          )
          .sort();
      expect(await only("shared")).toEqual([
        "charge 40 1 posted",
        "charge 60 1 posted",
      ]);
      expect(await only("bare")).toEqual(["charge 7 0 posted"]);
      expect(await only("itemized_mismatch")).toEqual(["charge 45 1 posted"]);
      expect(await only("lump")).toEqual([
        "charge 100 1 posted",
        "charge 24 2 posted",
        "charge 30 2 posted",
      ]);
    },
  );
});
