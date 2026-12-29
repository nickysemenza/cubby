import type { EntityGraphNode } from "@cubby/schemas/entity-graph";
import { describe, expect, it } from "vite-plus/test";

import type { GraphNodeViewModel } from "./graph-flow-types";
import {
  computeSubgraphRollup,
  matchesGraphSpotlight,
  summarizeSubgraphAnswer,
} from "./graph-lenses";

function graphNode(record: EntityGraphNode): GraphNodeViewModel {
  return {
    key: `${record.entityKind}:${record.entityId}`,
    record,
    depth: 1,
    isRoot: false,
    isPinned: false,
    isExpanded: false,
    isBusy: false,
    hiddenConnections: 0,
    totalConnections: 0,
    expandableBranchCount: 0,
    facts: [],
  };
}

describe("graph spotlight", () => {
  const expense = graphNode({
    entityKind: "expense",
    entityId: "EXP-2345",
    label: "Synthetic light fixture",
    metadata: {},
    preview: { cost: 1200 },
  });
  const credit = graphNode({
    entityKind: "expense",
    entityId: "EXP-3456",
    label: "Synthetic credit",
    metadata: {},
    preview: { cost: -1500 },
  });
  const purchase = graphNode({
    entityKind: "purchase",
    entityId: "PUR-2345",
    label: "Synthetic order",
    metadata: {},
    preview: { statedTotal: 1200 },
  });

  it("counts only unique ledger expenses and includes a net credit", () => {
    expect(
      computeSubgraphRollup([purchase, expense, expense, credit], []),
    ).toMatchObject({
      spendTotal: -300,
      spendNodeCount: 2,
    });
    const answer = summarizeSubgraphAnswer(
      "total spend",
      [purchase, expense, credit],
      [],
    );
    expect(answer.headline).toContain("−$300");
    expect(answer.matchingNodeKeys).toEqual([expense.key, credit.key]);
  });

  it("keeps product pricing separate from ledger spend", () => {
    const product = graphNode({
      entityKind: "product",
      entityId: "PRD-2345",
      label: "Synthetic product",
      metadata: {},
      preview: { price: 95 },
    });
    expect(matchesGraphSpotlight(product, "is:priced")).toBe(true);
    expect(matchesGraphSpotlight(product, "is:spend")).toBe(false);
    const prices = summarizeSubgraphAnswer(
      "product prices",
      [product, expense],
      [],
    );
    expect(prices.matchingNodeKeys).toEqual([product.key]);
    expect(prices.bullets).toEqual(["Synthetic product (PRD-2345) — $95"]);
  });
});
