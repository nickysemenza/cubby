import type { EntityGraphNode } from "@cubby/schemas/entity-graph";
import { describe, expect, it } from "vite-plus/test";

import type { GraphNodeViewModel } from "./graph-flow-types";
import {
  computeSubgraphRollup,
  compileGraphSpotlight,
  extractNodeHealth,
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
    expect(compileGraphSpotlight("is:priced")(product)).toBe(true);
    expect(compileGraphSpotlight("is:spend")(product)).toBe(false);
    const prices = summarizeSubgraphAnswer(
      "product prices",
      [product, expense],
      [],
    );
    expect(prices.matchingNodeKeys).toEqual([product.key]);
    expect(prices.bullets).toEqual(["Synthetic product (PRD-2345) — $95"]);
  });

  it("applies the complete numeric threshold", () => {
    expect(compileGraphSpotlight(">1000")(expense)).toBe(true);
    expect(compileGraphSpotlight("over 1300")(expense)).toBe(false);
  });

  it("distinguishes household due dates from instants and skips unusable preview fields", () => {
    const task = {
      entityKind: "task",
      entityId: "TSK-2345",
      label: "Synthetic task",
      preview: { dueDate: null, status: null },
      metadata: { dueDate: "2026-12-29", status: "pending" },
    } satisfies EntityGraphNode;
    const previousAfternoon = Date.parse("2026-12-29T00:30:00Z");
    const dueDay = Date.parse("2026-12-30T00:30:00Z");
    const nextDay = Date.parse("2026-12-30T08:01:00Z");
    expect(extractNodeHealth(task, previousAfternoon).status).toBe("ok");
    expect(extractNodeHealth(task, dueDay).status).toBe("ok");
    expect(extractNodeHealth(task, nextDay).label).toBe("Overdue");
    expect(
      extractNodeHealth(
        {
          ...task,
          preview: { dueAt: "2026-12-29T00:00:00Z" },
        },
        previousAfternoon,
      ).label,
    ).toBe("Overdue");
  });

  it("keeps specific health filters and answers separate from unrelated warnings", () => {
    const failed = graphNode({
      ...purchase.record,
      preview: { status: "failed" },
    });
    const overdue = graphNode({
      ...expense.record,
      preview: { status: "overdue" },
    });
    expect(compileGraphSpotlight("is:critical")(failed)).toBe(true);
    expect(compileGraphSpotlight("is:overdue")(failed)).toBe(false);
    expect(
      summarizeSubgraphAnswer("show overdue records", [failed, overdue], [])
        .matchingNodeKeys,
    ).toEqual([overdue.key]);
    expect(
      summarizeSubgraphAnswer("out of stock", [failed, overdue], [])
        .matchingNodeKeys,
    ).toEqual([]);
  });

  it("keeps quoted phrases and operators literal in search and Ask", () => {
    const literal = graphNode({
      ...purchase.record,
      label: "type:product >1000",
    });
    const separated = graphNode({
      ...expense.record,
      label: "light ceiling fixture",
    });
    const nodes = [literal, separated, expense];
    expect(nodes.filter(compileGraphSpotlight('"type:product >1000"'))).toEqual(
      [literal],
    );
    expect(
      summarizeSubgraphAnswer('find "type:product >1000"', nodes, [])
        .matchingNodeKeys,
    ).toEqual([literal.key]);
    expect(
      summarizeSubgraphAnswer('find "light fixture"', nodes, [])
        .matchingNodeKeys,
    ).toEqual([expense.key]);
  });

  it("reports no connections for a map with isolated records", () => {
    expect(
      summarizeSubgraphAnswer("top hubs", [purchase], []).matchingNodeKeys,
    ).toEqual([]);
  });
});
