import type { StandingRuleDraft } from "@cubby/schemas/standing-rule";
import { describe, expect, it } from "vitest";

import {
  clusterInvestigatorSubject,
  type ClusterEvidencePacket,
  type TriageClusterInvestigation,
} from "~/server/ai/policy/triage-features";
import type { TriageFunnelPorts } from "~/server/ai/triage-funnel";
import type { Database } from "~/server/db/database";

import {
  enforceRoutineDailyInvestigatorCap,
  ESTIMATED_INVESTIGATOR_CALL_COST_MICROS,
  investigateClusters,
  investigatorFallbackKind,
} from "./cluster-investigator";

// The investigator touches the database only through its funnel ports.
const db = {} as Database;

function packet(
  clusterKey: string,
  overrides: Partial<ClusterEvidencePacket> = {},
): ClusterEvidencePacket {
  return {
    clusterKey,
    accountShortcode: "FAC-TEST",
    accountKind: "credit_card",
    accountName: "Synthetic Card",
    direction: "outflow",
    rowCount: 2,
    totalAmountMinor: 4_000n,
    sampleRows: [
      {
        shortcode: `STR-${clusterKey}-1`,
        date: "2026-03-10",
        amountMinor: 2_000n,
        merchant: "Juniper Transit",
        rawDescription: "JUNIPER TRANSIT FARE 0042",
        sourceCategory: "Travel",
        source: "synthetic-bank",
      },
      {
        shortcode: `STR-${clusterKey}-2`,
        date: "2026-03-17",
        amountMinor: 2_000n,
        merchant: "Juniper Transit",
        rawDescription: "JUNIPER TRANSIT FARE 0077",
        sourceCategory: "Travel",
        source: "synthetic-bank",
      },
    ],
    oppositeAccountTransfers: [],
    priorMerchantPurchases: [],
    matchingEmails: [
      {
        shortcode: "EML-0001",
        sentAt: "2026-03-10T08:00:00.000Z",
        sender: "Juniper Transit <noreply@example.test>",
        subject: "Your fare receipt",
        classification: "related",
      },
    ],
    matchingOrders: [],
    merchantHistory: {
      priorBookedCount: 1,
      distinctKinds: ["purchase"],
      trailingMedianMinor: 2_000n,
      priorSeriesCount: 1,
    },
    ...overrides,
  };
}

const answer = (
  overrides: Partial<TriageClusterInvestigation> = {},
): TriageClusterInvestigation => ({
  resolution: "classify",
  transactionKind: "purchase",
  confidence: 0.92,
  rationale: "Synthetic: fare receipts match every row.",
  citedShortcodes: ["EML-0001", "FTX-INVENTED"],
  inducedRule: null,
  missingFact: null,
  ...overrides,
});

/** In-memory Answer store; the model answers each cluster from `byCluster`. */
function fakePorts(
  byCluster: Record<string, TriageClusterInvestigation>,
  costMicros = 20_000,
) {
  const stored = new Map<string, unknown>();
  const calls: string[] = [];
  const ports: TriageFunnelPorts = {
    async readAnswers(hashes) {
      return new Map(
        hashes.flatMap((hash) =>
          stored.has(hash) ? [[hash, stored.get(hash)] as const] : [],
        ),
      );
    },
    async writeAnswer(row) {
      stored.set(row.inputHash, row.output);
    },
    async call(feature, subject) {
      const { clusterKey } = JSON.parse(subject) as { clusterKey: string };
      calls.push(clusterKey);
      return {
        value: feature.schema.parse(byCluster[clusterKey]),
        model: "synthetic-model",
        costMicros,
      };
    },
  };
  return { ports, calls };
}

describe("investigateClusters", () => {
  it("proves what the packet proves without a model call", async () => {
    const { ports, calls } = fakePorts({});
    const proven = packet("paid", {
      direction: "inflow",
      sampleRows: [
        {
          shortcode: "STR-PAID-1",
          date: "2026-03-10",
          amountMinor: -50_000n,
          merchant: null,
          rawDescription: "PAYMENT THANK YOU",
          sourceCategory: null,
          source: "synthetic-bank",
        },
      ],
      oppositeAccountTransfers: [
        {
          transactionId: "leg1",
          transactionShortcode: "FTX-LEG1",
          accountShortcode: "FAC-BANK1",
          accountKind: "bank_account",
          date: "2026-03-09",
          amountMinor: 50_000n,
          merchant: null,
        },
      ],
    });
    const run = await investigateClusters(db, [proven], { ports });
    expect(calls).toEqual([]);
    expect(run.provenCount).toBe(1);
    expect(run.results.get("paid")).toMatchObject({
      status: "proven",
      transactionKind: "credit_card_payment",
      citedShortcodes: ["FTX-LEG1"],
    });
  });

  it("drops invented citations and activates a confident rule that covers the cluster", async () => {
    const { ports, calls } = fakePorts({
      fares: answer({
        inducedRule: {
          label: "Juniper Transit fares",
          matchDescriptorContains: "juniper transit",
          matchMerchantContains: null,
          matchAccountShortcode: "FAC-TEST",
          direction: "outflow",
          transactionKind: "purchase",
          ignoreDisposition: false,
        },
      }),
      stray: answer({
        inducedRule: {
          label: "Too narrow",
          matchDescriptorContains: "juniper airport",
          matchMerchantContains: null,
          matchAccountShortcode: null,
          direction: null,
          transactionKind: "purchase",
          ignoreDisposition: false,
        },
      }),
    });
    const drafts: StandingRuleDraft[] = [];
    const run = await investigateClusters(
      db,
      [packet("fares"), packet("stray")],
      {
        ports,
        activateRule: async (draft) => {
          drafts.push(draft);
          return "RUL-TEST1";
        },
      },
    );
    expect(calls.sort()).toEqual(["fares", "stray"]);
    expect(run.results.get("fares")).toMatchObject({
      status: "inferred",
      resolution: "classify",
      transactionKind: "purchase",
      citedShortcodes: ["EML-0001"],
      activatedRuleShortcode: "RUL-TEST1",
    });
    // A pattern that misses a sample row never activates.
    expect(run.results.get("stray")).toMatchObject({
      activatedRuleShortcode: null,
    });
    expect(run.rulesActivated).toBe(1);
    expect(drafts).toEqual([
      {
        label: "Juniper Transit fares",
        match: {
          domain: "finance",
          accountId: "FAC-TEST",
          direction: "outflow",
          field: "descriptor",
          patternKind: "contains",
          pattern: "juniper transit",
        },
        outcome: { domain: "finance", kind: "purchase" },
      },
    ]);
    expect(run.paidCalls).toBe(2);
    expect(run.spentCostMicros).toBe(40_000);
  });

  it("never activates a low-confidence rule", async () => {
    const { ports } = fakePorts({
      fares: answer({
        confidence: 0.6,
        inducedRule: {
          label: "Juniper Transit fares",
          matchDescriptorContains: "juniper transit",
          matchMerchantContains: null,
          matchAccountShortcode: null,
          direction: null,
          transactionKind: "purchase",
          ignoreDisposition: false,
        },
      }),
    });
    let activations = 0;
    const run = await investigateClusters(db, [packet("fares")], {
      ports,
      activateRule: async () => {
        activations += 1;
        return "RUL-TEST1";
      },
    });
    expect(activations).toBe(0);
    expect(run.inferredCount).toBe(1);
  });

  it("names a missing fact with a safe fallback kind", async () => {
    const { ports } = fakePorts({
      check: answer({
        resolution: "missing_fact",
        transactionKind: null,
        citedShortcodes: [],
        missingFact: {
          fact: "Who the paper check was written to",
          searchesTried: ["emails within 7 days", "orders within 14 days"],
          supplier: "member",
          suggestedDrop: null,
        },
      }),
    });
    const run = await investigateClusters(db, [packet("check")], { ports });
    expect(run.missingFactCount).toBe(1);
    expect(run.results.get("check")).toMatchObject({
      status: "missing_fact",
      fallbackKind: "purchase",
      missingFact: { supplier: "member" },
    });
  });

  it("prices a dry run without calling or activating", async () => {
    const { ports, calls } = fakePorts({});
    const run = await investigateClusters(db, [packet("a"), packet("b")], {
      ports,
      dryRun: true,
      activateRule: async () => "RUL-TEST1",
    });
    expect(calls).toEqual([]);
    expect(run.estimatedCostMicros).toBe(
      2 * ESTIMATED_INVESTIGATOR_CALL_COST_MICROS,
    );
    expect(run.results.get("a")).toEqual({
      status: "dry_run",
      fallbackKind: "purchase",
    });
  });

  it("stops at the spend ceiling and still hands back a fallback kind", async () => {
    const { ports } = fakePorts({ a: answer(), b: answer() });
    const run = await investigateClusters(
      db,
      [packet("a"), packet("b", { direction: "inflow" })],
      { ports, maxCostMicros: ESTIMATED_INVESTIGATOR_CALL_COST_MICROS },
    );
    const statuses = [...run.results.values()].map((result) => result.status);
    expect(statuses.sort()).toEqual(["inferred", "over_budget"]);
    expect(run.paidCalls).toBe(1);
  });
});

describe("investigator helpers", () => {
  it("books unexplained outflows on spending accounts as purchases", () => {
    expect(
      investigatorFallbackKind({
        direction: "outflow",
        accountKind: "credit_card",
      }),
    ).toBe("purchase");
    expect(
      investigatorFallbackKind({ direction: "outflow", accountKind: "loan" }),
    ).toBe("other");
    expect(
      investigatorFallbackKind({
        direction: "inflow",
        accountKind: "bank_account",
      }),
    ).toBe("other");
  });

  it("serializes a packet canonically whatever its list order", () => {
    const base = packet("order");
    const shuffled = {
      ...base,
      sampleRows: [...base.sampleRows].reverse(),
      merchantHistory: {
        ...base.merchantHistory,
        distinctKinds: ["refund", "purchase"],
      },
    };
    const sorted = {
      ...base,
      merchantHistory: {
        ...base.merchantHistory,
        distinctKinds: ["purchase", "refund"],
      },
    };
    expect(clusterInvestigatorSubject(shuffled)).toBe(
      clusterInvestigatorSubject(sorted),
    );
  });

  it("checks today's investigator spend against the routine cap", async () => {
    const usageDb = {
      rollback() {
        throw new Error("rollback");
      },
      select() {
        return { from: () => ({ where: async () => [{ usd: 1.5 }] }) };
      },
    };
    // SAFETY: the cap reads one aggregate row through `select`.
    const fake = usageDb as unknown as Database;
    expect(await enforceRoutineDailyInvestigatorCap(fake, 400_000)).toEqual({
      allowed: true,
      spentTodayMicros: 1_500_000,
      remainingMicros: 500_000,
      capMicros: 2_000_000,
    });
    expect(
      (await enforceRoutineDailyInvestigatorCap(fake, 600_000)).allowed,
    ).toBe(false);
  });
});
