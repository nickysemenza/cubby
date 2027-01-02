import { describe, expect, it } from "vite-plus/test";

import {
  priorityScore,
  workOutcome,
  workOutcomeKey,
  workPriority,
  workPriorityInput,
  workPriorityOutput,
  type PriorityScoreInput,
} from "./work-priority";

describe("work-priority schemas", () => {
  it("builds injective outcome keys for record shortcodes and check keys", () => {
    const a = workOutcome.parse({
      id: "PUR-2ABC",
      check: "purchase_itemization",
    });
    const b = workOutcome.parse({
      id: "PUR-2ABC",
      check: "paperwork_mismatch",
    });
    const c = workOutcome.parse({
      id: "PRD-2ABC",
      check: "purchase_itemization",
    });
    expect(workOutcomeKey(a)).toBe("PUR-2ABC:purchase_itemization");
    expect(
      new Set([workOutcomeKey(a), workOutcomeKey(b), workOutcomeKey(c)]).size,
    ).toBe(3);
  });

  it("keeps workPriorityInput plain (supports .omit for MCP publication) and validates fields", () => {
    // Regression guard: MCP publishMemberAction calls .omit(...) on capability inputs.
    expect(() => workPriorityInput.omit({ revision: true })).not.toThrow();

    expect(
      workPriorityInput.safeParse({
        id: "PUR-2ABC",
        check: "purchase_itemization",
        intent: "boost",
        reason: "   ",
        revision: null,
      }).success,
    ).toBe(false);

    expect(
      workPriorityInput.safeParse({
        id: "PUR-2ABC",
        check: "purchase_itemization",
        action: "boost",
        reason: "Old field name rejected by strictObject",
        revision: null,
      }).success,
    ).toBe(false);

    const parsedBoost = workPriorityInput.parse({
      id: "PUR-2ABC",
      check: "purchase_itemization",
      intent: "boost",
      reason: "  Review before the return deadline  ",
      revision: "rev-1",
    });
    expect(parsedBoost.reason).toBe("Review before the return deadline");
    expect(parsedBoost.intent).toBe("boost");

    expect(
      workPriorityInput.parse({
        id: "PUR-2ABC",
        check: "purchase_itemization",
        intent: "boost",
        revision: null,
      }).reason,
    ).toBeUndefined();

    const out = workPriorityOutput.parse({
      priority: workPriority.parse({
        mode: "boost",
        reason: "Moved up",
        revision: "rev-2",
      }),
    });
    expect(out.priority?.mode).toBe("boost");
    expect(workPriorityOutput.parse({ priority: null })).toEqual({
      priority: null,
    });
  });
});

describe("priorityScore ranking policy", () => {
  it("keeps early waits gentle and reaches half the aging weight after 90 days", () => {
    const scores = [0, 30, 90, 180].map((waitingDays) =>
      priorityScore({
        urgent: false,
        boosted: false,
        waitingDays,
        ageDays: null,
        amount: null,
        fixableWeight: 0,
      }),
    );
    expect(scores).toEqual([10, 21, 65, 98]);
  });

  const rank = <T extends { label: string; input: PriorityScoreInput }>(
    items: readonly T[],
  ) =>
    [...items]
      .map((item) => ({ ...item, score: priorityScore(item.input) }))
      .sort((a, b) => b.score - a.score);

  it("replays a realistic Work ledger in expected tier and balance order", () => {
    const ordered = rank([
      {
        label: "historical-fresh",
        input: {
          urgent: false,
          waitingDays: 0,
          ageDays: 400,
          amount: 45,
          fixableWeight: 1,
          boosted: false,
        },
      },
      {
        label: "recent-small",
        input: {
          urgent: false,
          waitingDays: 1,
          ageDays: 2,
          amount: 18,
          fixableWeight: 1,
          boosted: false,
        },
      },
      {
        label: "recent-high-value",
        input: {
          urgent: false,
          waitingDays: 1,
          ageDays: 2,
          amount: 650,
          fixableWeight: 2,
          boosted: false,
        },
      },
      {
        label: "boosted-historical",
        input: {
          urgent: false,
          waitingDays: 0,
          ageDays: 500,
          amount: 20,
          fixableWeight: 1,
          boosted: true,
        },
      },
      {
        label: "urgent-deadline",
        input: {
          urgent: true,
          waitingDays: 0,
          ageDays: 30,
          amount: null,
          fixableWeight: 1,
          boosted: false,
        },
      },
      {
        label: "urgent-boosted",
        input: {
          urgent: true,
          waitingDays: 0,
          ageDays: 90,
          amount: null,
          fixableWeight: 1,
          boosted: true,
        },
      },
    ]);

    expect(ordered.map((entry) => entry.label)).toEqual([
      "urgent-boosted",
      "urgent-deadline",
      "boosted-historical",
      "recent-high-value",
      "recent-small",
      "historical-fresh",
    ]);
  });

  it("satisfies fair aging dominance against adversarial rich fresh items", () => {
    const freshRich = priorityScore({
      urgent: false,
      waitingDays: 0,
      ageDays: 0,
      amount: 10_000,
      fixableWeight: 3,
      boosted: false,
    });
    const freshTheoreticalExtreme = priorityScore({
      urgent: false,
      waitingDays: 0,
      ageDays: 0,
      amount: 1_000_000_000,
      fixableWeight: 10_000,
      boosted: false,
    });

    // Exact falsifier: 3650-day wait, $1, weight 1 beats fresh $10,000 weight 3.
    const oldDollarItem = priorityScore({
      urgent: false,
      waitingDays: 3650,
      ageDays: 3650,
      amount: 1,
      fixableWeight: 1,
      boosted: false,
    });
    expect(oldDollarItem).toBeGreaterThan(freshRich);
    expect(oldDollarItem).toBeGreaterThan(freshTheoreticalExtreme);

    // Worst-case starvation falsifier: null amount, weight 0, old record still overtakes.
    const zeroWeightNullAmountOld = priorityScore({
      urgent: false,
      waitingDays: 180,
      ageDays: 3650,
      amount: null,
      fixableWeight: 0,
      boosted: false,
    });
    expect(zeroWeightNullAmountOld).toBeGreaterThan(freshRich);
    expect(zeroWeightNullAmountOld).toBeGreaterThan(freshTheoreticalExtreme);

    // Same within boosted and urgent tiers.
    const oldBoosted = priorityScore({
      urgent: false,
      waitingDays: 365,
      ageDays: 3650,
      amount: null,
      fixableWeight: 0,
      boosted: true,
    });
    const freshRichBoosted = priorityScore({
      urgent: false,
      waitingDays: 0,
      ageDays: 0,
      amount: 10_000,
      fixableWeight: 3,
      boosted: true,
    });
    expect(oldBoosted).toBeGreaterThan(freshRichBoosted);

    const oldUrgent = priorityScore({
      urgent: true,
      waitingDays: 365,
      ageDays: 3650,
      amount: null,
      fixableWeight: 0,
      boosted: false,
    });
    const freshRichUrgent = priorityScore({
      urgent: true,
      waitingDays: 0,
      ageDays: 0,
      amount: 10_000,
      fixableWeight: 3,
      boosted: false,
    });
    expect(oldUrgent).toBeGreaterThan(freshRichUrgent);
  });

  it("preserves strict urgent and boosted tier boundaries even under extreme inputs", () => {
    const maxNormal = priorityScore({
      urgent: false,
      waitingDays: 1_000_000,
      ageDays: 0,
      amount: 1_000_000_000,
      fixableWeight: 1_000_000,
      boosted: false,
    });
    const minBoosted = priorityScore({
      urgent: false,
      waitingDays: 0,
      ageDays: 1_000_000,
      amount: null,
      fixableWeight: 0,
      boosted: true,
    });
    const maxBoosted = priorityScore({
      urgent: false,
      waitingDays: 1_000_000,
      ageDays: 0,
      amount: 1_000_000_000,
      fixableWeight: 1_000_000,
      boosted: true,
    });
    const minUrgent = priorityScore({
      urgent: true,
      waitingDays: 0,
      ageDays: 1_000_000,
      amount: null,
      fixableWeight: 0,
      boosted: false,
    });
    const maxUrgent = priorityScore({
      urgent: true,
      waitingDays: 1_000_000,
      ageDays: 0,
      amount: 1_000_000_000,
      fixableWeight: 1_000_000,
      boosted: false,
    });
    const minUrgentBoosted = priorityScore({
      urgent: true,
      waitingDays: 0,
      ageDays: 1_000_000,
      amount: null,
      fixableWeight: 0,
      boosted: true,
    });

    expect(minBoosted).toBeGreaterThan(maxNormal);
    expect(minUrgent).toBeGreaterThan(maxBoosted);
    expect(minUrgentBoosted).toBeGreaterThan(maxUrgent);
  });

  it("bounds value, recency, and invalid numeric inputs safely", () => {
    const tenK = priorityScore({
      urgent: false,
      waitingDays: 0,
      ageDays: 10,
      amount: 10_000,
      fixableWeight: 1,
      boosted: false,
    });
    const oneBillion = priorityScore({
      urgent: false,
      waitingDays: 0,
      ageDays: 10,
      amount: 1_000_000_000,
      fixableWeight: 1,
      boosted: false,
    });
    expect(oneBillion).toBe(tenK);

    const charge = priorityScore({
      urgent: false,
      waitingDays: 0,
      ageDays: 5,
      amount: 120,
      fixableWeight: 1,
      boosted: false,
    });
    const refund = priorityScore({
      urgent: false,
      waitingDays: 0,
      ageDays: 5,
      amount: -120,
      fixableWeight: 1,
      boosted: false,
    });
    expect(refund).toBe(charge);

    const sanitized = priorityScore({
      urgent: false,
      waitingDays: Number.NaN,
      ageDays: -5,
      amount: Number.POSITIVE_INFINITY,
      fixableWeight: -3,
      boosted: false,
    });
    expect(Number.isFinite(sanitized)).toBe(true);
    expect(sanitized).toBeGreaterThanOrEqual(0);
  });
});
