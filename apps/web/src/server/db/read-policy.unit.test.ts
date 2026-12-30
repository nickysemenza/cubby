import { describe, expect, it } from "vite-plus/test";

import { declaredReadPolicy, type OperationContract } from "~/contracts/define";
import { entityDetailContract } from "~/contracts/entity-detail.contract";
import { entityGraphContract } from "~/contracts/entity-graph.contract";
import { entityReportContract } from "~/contracts/entity-report.contract";
import { aiContract } from "~/domains/ai/ai.contract";
import { dashboardContract } from "~/domains/dashboard/dashboard.contract";
import { expenseContract } from "~/domains/expense/expense.contract";
import { financialTransactionContract } from "~/domains/finance/finance.contract";
import { inventoryContract } from "~/domains/inventory/inventory.contract";
import { locationContract } from "~/domains/location/location.contract";
import { mealContract } from "~/domains/meal/meal.contract";
import { photoImportContract } from "~/domains/photo-import/photo-import.contract";
import { purchaseContract } from "~/domains/purchase/purchase.contract";
import { lexicalSearchContract } from "~/domains/search/lexical-search.contract";
import { searchContract } from "~/domains/search/search.contract";

import { inputReadPolicy } from "./read-policy";

const policy = (contract: OperationContract, member: string) =>
  declaredReadPolicy(contract, contract.ops[member]!);

describe("shared read policy", () => {
  it("allows bounded-stale reads for display workflows and Home summaries", () => {
    for (const [contract, member] of [
      [dashboardContract, "counts"],
      [expenseContract, "monthlySummary"],
      [locationContract, "valuationSummary"],
      [mealContract, "getNutrition"],
      [lexicalSearchContract, "find"],
      [lexicalSearchContract, "grouped"],
      [searchContract, "productFamily"],
      [searchContract, "similar"],
      [searchContract, "documents"],
    ] as const)
      expect(policy(contract, member)).toBeUndefined();
  });

  it("keeps money entry, settlement, receiving and Ask-writing search queries authoritative", () => {
    for (const [contract, member] of [
      [aiContract, "suggestFields"],
      [financialTransactionContract, "previewBooking"],
      [purchaseContract, "settlementCandidates"],
      [purchaseContract, "checkSplit"],
      [expenseContract, "chargeContext"],
      [inventoryContract, "receivingContext"],
      [searchContract, "related"],
      [searchContract, "relatedGrouped"],
      [searchContract, "photos"],
      [searchContract, "debug"],
      [searchContract, "global"],
    ] as const)
      expect(policy(contract, member)).toBe("strong");
  });

  // Regression: photo review compared Products on the read-only cached login,
  // so saving each new variant Answer failed and the group could not be checked.
  it("keeps every photo candidate query that saves variant Answers authoritative", () => {
    for (const member of [
      "candidates",
      "candidatesBatch",
      "productCandidates",
    ] as const)
      expect(policy(photoImportContract, member)).toBe("strong");
  });

  it("keeps generic reads of financial entities and reports authoritative", () => {
    expect(policy(entityDetailContract, "detail")).toBe("financialEntity");
    expect(policy(entityReportContract, "get")).toBe("financialEntity");
    expect(policy(entityGraphContract, "relation")).toBe("financialEntity");
    for (const entity of ["expense", "purchase", "transactionImport"])
      expect(inputReadPolicy(entity, [])).toBe("strong");
    expect(inputReadPolicy("product", [])).toBe("context");
    expect(inputReadPolicy(undefined, ["purchase.reconciliation"])).toBe(
      "strong",
    );
    expect(
      inputReadPolicy(undefined, [
        "product.pricing",
        "purchase.financial-settlement",
      ]),
    ).toBe("strong");
    expect(inputReadPolicy(undefined, ["product.pricing"])).toBe("context");
  });
});
