import {
  extractedPurchaseLine,
  importExtractionOutcome,
} from "@cubby/schemas/purchase-import";
import { describe, expect, it } from "vite-plus/test";

import { buildPurchaseImportPlan } from "~/server/domains/purchase-money/policy/import-plan";
import { lineExternalIdentity } from "~/server/domains/purchase-money/repo/writer-decisions";

import {
  extractApparelFields,
  missingApparelFieldsPatch,
  orderLineProductFields,
} from "./writer";

describe("purchase import line identity", () => {
  it("groups duplicate vendor SKUs before independent identity decisions", () => {
    const source = "example-store";
    expect(
      lineExternalIdentity(
        { sku: "SKU-42", productUrl: "https://shop.example.test/p/first" },
        source,
      ),
    ).toBe(
      lineExternalIdentity(
        { sku: "SKU-42", productUrl: "https://shop.example.test/p/second" },
        source,
      ),
    );
  });

  it("keeps the same SKU separate for distinct resolved issuer sources", () => {
    const line = { sku: "SHARED-17" };
    expect(lineExternalIdentity(line, "host-616c706861")).not.toBe(
      lineExternalIdentity(line, "host-62657461"),
    );
  });

  it("does not group lines that have no stable vendor SKU", () => {
    expect(
      lineExternalIdentity(
        { productUrl: "https://shop.example.test/p/first" },
        "example-store",
      ),
    ).toBeNull();
  });

  it("groups Amazon lines by canonical ASIN when no retailer SKU was extracted", () => {
    const source = "example-store";
    expect(
      lineExternalIdentity(
        { productUrl: "https://www.amazon.com/dp/B012345678?ref_=orders" },
        source,
      ),
    ).toBe(
      lineExternalIdentity(
        { productUrl: "https://amazon.com/gp/product/B012345678/" },
        source,
      ),
    );
  });
});

describe("purchase import semantic plan", () => {
  const candidate = {
    orderId: "ORDER-1",
    orderedAt: "2026-09-20T12:00:00.000Z",
    merchant: "Example",
    currency: "USD",
    printedGrandTotal: 12.34,
    lines: [
      {
        title: "Example item",
        amount: 12.34,
        lineKind: "principal" as const,
      },
    ],
    payments: [],
    allShipmentsDelivered: true,
  };

  it("books a fully priced foreign order in its source currency", () => {
    expect(
      buildPurchaseImportPlan({
        status: "ready",
        candidate: { ...candidate, currency: "EUR" },
      }).writeBlockReason,
    ).toBeNull();
  });

  it("carries the writer's foreign-currency refusal for an unrecognized code", () => {
    expect(
      buildPurchaseImportPlan({
        status: "ready",
        candidate: { ...candidate, currency: "UGC" },
      }).writeBlockReason,
    ).toBe("foreign_currency");
  });

  it("carries extraction review refusals into validation", () => {
    expect(
      buildPurchaseImportPlan({
        status: "needs_review",
        candidate,
        reason: "sum_mismatch",
        detail: "The printed total does not match the extracted lines.",
      }).writeBlockReason,
    ).toBe("sum_mismatch");
  });

  it("never writes priced lines for a total-only confirmation", () => {
    expect(
      buildPurchaseImportPlan({
        status: "needs_review",
        candidate: {
          ...candidate,
          printedGrandTotal: 5.52,
          lines: [{ ...candidate.lines[0]!, amount: null, quantity: 1 }],
        },
        reason: "unpriced_itemization",
        detail: "The confirmation prints its total but no item prices.",
      }).writeBlockReason,
    ).toBe("unpriced_itemization");
  });

  // A priced line under the total-only reason would skip the sum check.
  it("rejects printed item prices under unpriced_itemization", () => {
    expect(
      importExtractionOutcome.safeParse({
        status: "needs_review",
        candidate: {
          ...candidate,
          printedGrandTotal: 10,
          lines: [{ ...candidate.lines[0]!, amount: 40, quantity: 1 }],
        },
        reason: "unpriced_itemization",
        detail: "Synthetic priced lines disagreeing with the total.",
      }).success,
    ).toBe(false);
  });
});

describe("purchase import structured apparel fields", () => {
  it("parses optional structured apparel fields on extractedPurchaseLine", () => {
    const parsed = extractedPurchaseLine.parse({
      title: "Synthetic Trail Jacket",
      amount: 199,
      size: "M",
      sizeSystem: "Alpha",
      color: "Slate",
      fit: "Regular",
      materialComposition: "100% Recycled Nylon",
    });
    expect(extractApparelFields(parsed)).toEqual({
      size: "M",
      sizeSystem: "Alpha",
      color: "Slate",
      fit: "Regular",
      materialComposition: "100% Recycled Nylon",
    });
  });

  it("backfills only missing apparel fields without clobbering existing member-set values", () => {
    const patch = missingApparelFieldsPatch(
      {
        size: "M",
        sizeSystem: null,
        color: "Deep Slate",
        fit: "",
        materialComposition: null,
      },
      {
        size: "L",
        sizeSystem: "Alpha",
        color: "Slate",
        fit: "Regular",
        materialComposition: "100% Recycled Nylon",
      },
    );
    expect(patch).toEqual({
      sizeSystem: "Alpha",
      fit: "Regular",
      materialComposition: "100% Recycled Nylon",
    });
  });

  it("never writes title-regex guesses to Product columns when explicit fields are absent", () => {
    const noisyLine = extractedPurchaseLine.parse({
      title: "365 Small Parts Organizer Black 750 ml 3rd Edition",
      amount: 19.99,
    });
    expect(orderLineProductFields(noisyLine, { brandId: null })).toEqual({});
  });
});
