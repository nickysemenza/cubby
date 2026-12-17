import { purchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import { expect, it } from "vite-plus/test";

import { capturedLabel } from "~/lib/listing-label";

import { repairLabel } from "./captured-label";
const listing = {
  "@type": "Product",
  name: "Example flakes",
  gtin12: "012345678905",
  weight: "350 g",
  ingredients: "Oats, salt",
  nutrition: {
    servingSize: "35 g",
    calories: "120 kcal",
    sodiumContent: "5 mg",
    fatContent: "0 g",
    proteinContent: "<1 g",
    fiberContent: "1 mg",
  },
};
it("keeps only measured per-serving units from one exact package", () => {
  expect(capturedLabel([{ "@graph": [listing] }])).toEqual({
    gtin: "00012345678905",
    variant: "Example flakes",
    packageWeight: "350 g",
    ingredients: "Oats, salt",
    servingGrams: 35,
    nutrients: { kcal: 120, sodium: 5, fat: 0 },
  });
});
it("holds ambiguous variants, mismatched identifiers and unknown servings", () => {
  for (const rows of [
    [listing, listing],
    [{ ...listing, gtin: "036000291452" }],
    [{ ...listing, gtin12: "012345678901" }],
    [{ ...listing, hasVariant: [{}] }],
    [
      {
        ...listing,
        nutrition: { ...listing.nutrition, servingSize: "1 bowl" },
      },
    ],
  ])
    expect(capturedLabel(rows)).toBeUndefined();
});

it("accepts repeated authorized product reads only in a private repair and holds conflicting panels", () => {
  const target = {
    targetKind: "product",
    productName: "Example",
    productShortcode: "PRD-ABCDE",
    productId: "10000000-0000-4000-8000-000000000001",
    vendorId: null,
    initialUrl: "https://shop.example/flakes",
    allowedOrigins: ["shop.example"],
    kind: "purchase_repair",
    mode: "repair",
  };
  const input = purchaseRepairRunInput.parse(target);
  const page = {
    kind: "product" as const,
    labelEvidenceComplete: true as const,
    challenge: { detected: false },
    finalUrl: target.initialUrl,
    jsonLdSummary: JSON.stringify([listing]),
  };
  const allow = () => true;
  expect(
    repairLabel(
      input,
      [page, { ...page, labelEvidenceComplete: undefined }],
      allow,
    ),
  ).toBeUndefined();
  expect(
    repairLabel(
      input,
      [page, { ...page, jsonLdSummary: JSON.stringify([listing, listing]) }],
      allow,
    ),
  ).toBeUndefined();
  expect(
    capturedLabel([
      { ...listing, ingredients: "Oats. Account: member@example.test" },
    ])?.ingredients,
  ).toBeUndefined();
  expect(repairLabel(input, [page, page], allow)?.label.servingGrams).toBe(35);
  expect(repairLabel(input, [page], () => false)).toBeUndefined();
  expect(
    repairLabel(
      input,
      [
        page,
        {
          ...page,
          jsonLdSummary: JSON.stringify([{ ...listing, weight: "200 g" }]),
        },
      ],
      allow,
    ),
  ).toBeUndefined();
  expect(
    repairLabel(
      input,
      [
        {
          ...page,
          incomplete: {
            reason: "loading",
            textChars: 0,
            linkCount: 0,
            retryable: true,
          },
        },
      ],
      allow,
    ),
  ).toBeUndefined();
  expect(
    repairLabel(
      purchaseRepairRunInput.parse({ ...target, mode: "investigate" }),
      [page],
      allow,
    ),
  ).toBeUndefined();
});
