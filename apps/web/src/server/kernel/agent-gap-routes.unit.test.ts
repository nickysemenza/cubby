/**
 * Agent gaps must be workable: each `c.gap.agent(...)` or agent
 * `publishWorkGap(...)` in an audited producer offers at least one executable
 * action, or its cause is listed below with the non-decision route that
 * answers it. A new action-less agent gap fails here until it gains actions
 * or declares its route; a fixed one fails until its stale entry is removed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { lineRecordActions } from "~/server/domains/purchase-money/repo/order-purchase-event";
import { evaluateCarrierCorrection } from "~/server/domains/shipment/repo/evidence-intake";
import {
  SHIPMENT_CAPTURE_AMBIGUITY_CAUSE,
  SHIPMENT_CARRIER_CONFLICT_CAUSE,
} from "~/server/domains/shipment/repo/packet-gaps";

const SERVER = join(import.meta.dirname, "..");

/** Audited producer → cause → the route that answers its action-less agent gap. */
const DECLARED_ROUTES: Record<string, Record<string, string>> = {
  "domains/shipment/repo/evidence-intake.ts": {
    [SHIPMENT_CAPTURE_AMBIGUITY_CAUSE]:
      "shipments associate / merge / reassign, then record the retained source again",
  },
  "domains/purchase-money/repo/order-purchase-event.ts": {
    // Baseline: action-less before this guardrail; each still needs its
    // executable actions or a named tool route. Remove an entry once fixed.
    "purchaseEvent.order.merge-violation": "baseline",
    "purchaseEvent.order.whether-merchant-s-cancellation-retracts-rec":
      "baseline",
    "purchaseEvent.order.accounting-merchant-s-partial-cancellation":
      "baseline",
    "purchaseEvent.order.cancellation": "baseline",
    "purchaseEvent.order.which-purchase-identity-source-should-use": "baseline",
    "purchaseEvent.order.surviving-spending-reuse-when-importing-dele":
      "baseline",
    "purchaseEvent.order.another-purchase-already-owns-vendor-order-r":
      "baseline",
    "purchaseEvent.order.how-recorded-aggregate-spending-transfers-pr":
      "baseline",
    "purchaseEvent.order.how-recorded-lump-cost-product-maps-order-li":
      "baseline",
    "purchaseEvent.order.how-order-corresponds-existing-unlinked-item":
      "baseline",
    "purchaseEvent.order.reviewed-product-identity-accepted-item": "baseline",
    "purchaseEvent.order.reviewed-correspondence-independently-record":
      "baseline",
  },
};

/** The balanced-paren text of every call to `callee` in `source`. */
function calls(source: string, callee: RegExp) {
  const found: { line: number; text: string }[] = [];
  for (const match of source.matchAll(callee)) {
    let index = match.index + match[0].length;
    let depth = 1;
    while (depth && index < source.length) {
      const char = source[index++];
      if (char === "(") depth++;
      else if (char === ")") depth--;
    }
    found.push({
      line: source.slice(0, match.index).split("\n").length,
      text: source.slice(match.index, index),
    });
  }
  return found;
}

const CAUSE_CONSTANTS: Record<string, string> = {
  SHIPMENT_CAPTURE_AMBIGUITY_CAUSE,
  SHIPMENT_CARRIER_CONFLICT_CAUSE,
};

const causesOf = (text: string) => {
  const literal = /cause:\s*"([^"]+)"/u.exec(text)?.[1];
  if (literal) return [literal];
  return Object.entries(CAUSE_CONSTANTS)
    .filter(([name]) => text.includes(name))
    .map(([, value]) => value);
};

/**
 * Each agent gap that can reach the queue without an action, with the causes
 * one of which must declare its route. No roster or a literal `[]` needs its
 * cause declared. A computed `publishWorkGap` roster skips the kernel's gap
 * builder and may be empty, so one of its causes must declare the fallback
 * route. A computed `c.gap.agent` roster is the reconciler's own answer set.
 */
function unactionable(file: string) {
  const source = readFileSync(join(SERVER, file), "utf8");
  const agentGaps = [
    ...calls(source, /\bc\.gap\.agent\(/gu).map((call) => ({
      ...call,
      published: false,
    })),
    ...calls(source, /\bpublishWorkGap\(/gu)
      .filter(({ text }) => /actor:\s*"agent"/u.test(text))
      .map((call) => ({ ...call, published: true })),
  ];
  return agentGaps.flatMap(({ line, text, published }) => {
    const roster = /\bactions(?::\s*([^,\n}]+))?/u.exec(text);
    const empty = !roster || roster[1]?.trim() === "[]";
    if (!empty && !published) return [];
    const causes = causesOf(text);
    return empty
      ? causes.map((cause) => ({ line, anyOf: [cause] }))
      : [{ line, anyOf: causes }];
  });
}

describe("agent gap routes", () => {
  for (const [file, routes] of Object.entries(DECLARED_ROUTES)) {
    it(`${file} offers actions or declares a route for every agent gap`, () => {
      const found = unactionable(file);
      const undeclared = found.filter(
        ({ anyOf }) => !anyOf.some((cause) => routes[cause]),
      );
      expect(undeclared, "add actions or declare the route").toEqual([]);
      const stale = Object.keys(routes).filter(
        (cause) => !found.some(({ anyOf }) => anyOf.includes(cause)),
      );
      expect(stale, "remove routes for gaps that now offer actions").toEqual(
        [],
      );
    });
  }
});

describe("line-record correspondence actions", () => {
  const subject = "purchaseEvent:order:synthetic";
  const recorded = [
    { id: "expense-a", name: "Synthetic widget", cost: 1200n },
    { id: "expense-b", name: "Synthetic gadget", cost: 800n },
  ];

  it("offers every recorded item and new spending for each source line", () => {
    const actions = lineRecordActions(
      subject,
      [
        {
          lineIndex: 0,
          title: "Widget",
          amountMinor: 800n,
          binding: { stableLineId: "s-0" },
        },
        { lineIndex: 1, title: "Gadget", amountMinor: null },
      ],
      recorded,
    );
    expect(
      actions.map(({ field, kind, value }) => [field, kind, value]),
    ).toEqual([
      ["line-record:s-0", "set", "expense-b"],
      ["line-record:s-0", "set", "expense-a"],
      ["line-record:s-0", "none", undefined],
      ["line-record:1", "set", "expense-a"],
      ["line-record:1", "set", "expense-b"],
      ["line-record:1", "none", undefined],
    ]);
    expect(
      actions.every(
        (action) =>
          action.channel === "assignment" &&
          action.subject === subject &&
          action.label.length > 0,
      ),
    ).toBe(true);
  });

  it("bounds a large roster", () => {
    const many = Array.from({ length: 30 }, (_, index) => ({
      id: `expense-${index}`,
      name: `Synthetic item ${index}`,
      cost: BigInt(index),
    }));
    const lines = Array.from({ length: 5 }, (_, lineIndex) => ({
      lineIndex,
      title: `Line ${lineIndex}`,
      amountMinor: null,
    }));
    const actions = lineRecordActions(subject, lines, many);
    expect(actions.length).toBeLessThanOrEqual(40);
    expect(actions.length).toBeGreaterThan(0);
  });
});

describe("Shipment carrier conflicts", () => {
  const row = {
    id: "00000000-0000-4000-8000-000000000001",
    carrierId: "00000000-0000-4000-8000-0000000000aa",
    trackingNumber: "SYNTH0001",
  } as Parameters<typeof evaluateCarrierCorrection>[0]["row"];
  const base = {
    row,
    carrierId: row!.carrierId,
    number: "SYNTH0001",
    sourceBindingAmbiguous: false,
    explicitConflict: false,
    historyTruncated: false,
    historyConflict: true,
    supported: true,
    candidates: [],
    carrierRuled: false,
  };

  it("raises a carrier conflict on conflicting history", () => {
    expect(evaluateCarrierCorrection(base)).toMatchObject({
      carrierConflict: true,
      correctingCarrier: false,
    });
  });

  it("treats a ruled carrier as settled", () => {
    expect(evaluateCarrierCorrection({ ...base, carrierRuled: true })).toEqual({
      carrierIssue: null,
      correctingCarrier: false,
      carrierConflict: false,
    });
  });

  it("keeps a source-binding ambiguity out of the carrier decision", () => {
    const result = evaluateCarrierCorrection({
      ...base,
      historyConflict: false,
      sourceBindingAmbiguous: true,
      carrierRuled: true,
    });
    expect(result.carrierIssue).not.toBeNull();
    expect(result.carrierConflict).toBe(false);
  });
});
