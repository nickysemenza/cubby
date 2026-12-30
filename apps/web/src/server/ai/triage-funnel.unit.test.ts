import { DEFAULT_TRIAGE_MAX_COST_MICROS } from "@cubby/schemas/statement-decision";
import { describe, expect, it } from "vite-plus/test";

import {
  TRIAGE_DUPLICATE_JUDGE_FEATURE,
  TRIAGE_P2P_COUNTERPARTY_FEATURE,
  TRIAGE_STATEMENT_KIND_FEATURE,
  p2pCounterpartySubject,
  statementKindSubject,
  type TriageStatementKind,
} from "~/server/ai/policy/triage-features";
import type { Database } from "~/server/db/database";
import { WorkDeferredError } from "~/server/errors/work-errors";

import {
  createBankTriageJudge,
  createTriageCallLimiter,
  DEFAULT_TRIAGE_CONCURRENCY,
  isAutoApplyEligible,
  NON_SPENDING_AUTO_APPLY_CAP_MINOR,
  previewFinanceDrainAiCost,
  resolveBankTriagePrompts,
  runAiTriageFunnel,
  SPENDING_AUTO_APPLY_CAP_MINOR,
  triageMemoKey,
  type TriageFunnelPorts,
  warmTriageQuestions,
} from "./triage-funnel";

// The funnel touches the database only through its ports.
const db = {} as Database;

const answer = (kind: TriageStatementKind["kind"]): TriageStatementKind => ({
  kind,
  confidence: 0.9,
  rationale: "Synthetic rationale.",
  suggestedRulePattern: null,
});

/** In-memory Answer store and a model that answers `purchase` at a fixed cost. */
function fakePorts(costMicros = 1_000) {
  const stored = new Map<string, unknown>();
  const calls: string[] = [];
  const reads: Array<readonly string[]> = [];
  const ports: TriageFunnelPorts = {
    async readAnswers(hashes) {
      reads.push(hashes);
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
      calls.push(subject);
      return {
        value: feature.schema.parse(
          feature.feature === TRIAGE_STATEMENT_KIND_FEATURE.feature
            ? answer("purchase")
            : feature.feature === TRIAGE_P2P_COUNTERPARTY_FEATURE.feature
              ? {
                  counterparty: "person",
                  personName: "Robin Example",
                  memo: null,
                  confidence: 0.9,
                  rationale: "Synthetic.",
                }
              : {
                  verdict: "uncertain",
                  targetTransactionId: null,
                  confidence: 0.5,
                  rationale: "Synthetic.",
                },
        ),
        model: "synthetic-model",
        costMicros,
      };
    },
  };
  return { ports, stored, calls, reads };
}

const rows = [
  { id: 1, descriptor: "SQ *MAPLE LANE CAFE 0042 SAN FRANCISCO CA" },
  { id: 2, descriptor: "SQ *MAPLE LANE CAFE 0077 SAN FRANCISCO CA" },
  { id: 3, descriptor: "CEDAR HARDWARE #12" },
];
const keyFor = (row: (typeof rows)[number]) =>
  statementKindSubject({
    rawDescription: row.descriptor,
    merchant: null,
    sourceCategory: "Shopping",
    accountKind: "credit_card",
    amountMinor: 1_250n,
  });

describe("auto-apply gates", () => {
  it("exposes the drain's ceilings", () => {
    expect(DEFAULT_TRIAGE_MAX_COST_MICROS).toBe(2_000_000);
    expect(SPENDING_AUTO_APPLY_CAP_MINOR).toBe(100_000n);
    expect(NON_SPENDING_AUTO_APPLY_CAP_MINOR).toBe(500_000n);
  });

  it("applies strictly under the spending cap and the non-spending cap", () => {
    const at = (
      kind: Parameters<typeof isAutoApplyEligible>[0]["kind"],
      amount: bigint,
    ) => isAutoApplyEligible({ confidence: 0.9, absAmountMinor: amount, kind });
    expect(at("purchase", 99_999n)).toBe(true);
    expect(at("purchase", 100_000n)).toBe(false);
    expect(at("p2p_outflow", -99_999n)).toBe(true);
    expect(at("duplicate_distinct", 100_000n)).toBe(false);
    expect(at("account_transfer", 499_999n)).toBe(true);
    expect(at("income", 500_000n)).toBe(false);
  });

  it("attaches a confident duplicate at any amount", () => {
    expect(
      isAutoApplyEligible({
        confidence: 0.9,
        absAmountMinor: 2_500_000n,
        kind: "duplicate_attach",
      }),
    ).toBe(true);
    expect(
      isAutoApplyEligible({
        confidence: 0.8,
        absAmountMinor: 100n,
        kind: "duplicate_attach",
      }),
    ).toBe(false);
  });

  it("lifts every dollar cap in book-always mode but keeps the confidence bar", () => {
    expect(
      isAutoApplyEligible({
        confidence: 0.9,
        absAmountMinor: 900_000n,
        kind: "purchase",
        allowAnyAmount: true,
      }),
    ).toBe(true);
    expect(
      isAutoApplyEligible({
        confidence: 0.5,
        absAmountMinor: 100n,
        kind: "purchase",
        allowAnyAmount: true,
      }),
    ).toBe(false);
  });

  it("holds low confidence at any amount", () => {
    expect(
      isAutoApplyEligible({
        confidence: 0.84,
        absAmountMinor: 100n,
        kind: "fee",
      }),
    ).toBe(false);
    expect(
      isAutoApplyEligible({
        confidence: 0.7,
        absAmountMinor: 100n,
        kind: "fee",
        threshold: 0.6,
      }),
    ).toBe(true);
  });
});

describe("runAiTriageFunnel", () => {
  it("books a completed call once even if its answer cannot be saved", async () => {
    const { ports } = fakePorts(250);
    const writing = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    ports.writeAnswer = async () => {
      writing.resolve();
      await save.promise;
    };
    const spentCostMicros = { value: 0 };
    const input = {
      feature: TRIAGE_STATEMENT_KIND_FEATURE,
      items: rows.slice(0, 1),
      keyFor,
      spentCostMicros,
      maxCostMicros: 1_250,
    };
    const first = runAiTriageFunnel(db, input, ports);
    await writing.promise;
    const second = await runAiTriageFunnel(
      db,
      { ...input, items: rows.slice(2) },
      fakePorts(250).ports,
    );
    save.reject(new Error("Synthetic answer storage failure"));
    const failed = await first;

    expect(second.items[0]?.source).toBe("model");
    expect(failed.items[0]).toMatchObject({
      source: "failed",
      error: "Synthetic answer storage failure",
    });
    expect(spentCostMicros.value).toBe(500);
  });

  it("collapses items onto canonical keys and prices a dry run without calling", async () => {
    const { ports, calls } = fakePorts();
    const result = await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        items: rows,
        keyFor,
        dryRun: true,
      },
      ports,
    );
    expect(calls).toEqual([]);
    expect(result).toMatchObject({
      uniqueKeys: 2,
      cachedCount: 0,
      uncachedCount: 2,
      paidCalls: 0,
      estimatedCostMicros: 2_000,
      spentCostMicros: 0,
      maxCostMicros: DEFAULT_TRIAGE_MAX_COST_MICROS,
      exceedsBudget: false,
    });
    expect(result.items.map((item) => item.source)).toEqual([
      "dry_run",
      "dry_run",
      "dry_run",
    ]);
  });

  it("asks once per key, stores the answer, and replays it from the cache", async () => {
    const { ports, calls } = fakePorts();
    const spent = { value: 0 };
    const first = await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        items: rows,
        keyFor,
        spentCostMicros: spent,
      },
      ports,
    );
    expect(calls).toHaveLength(2);
    expect(first.paidCalls).toBe(2);
    expect(spent.value).toBe(2_000);
    expect(first.items.map((item) => item.result?.kind)).toEqual([
      "purchase",
      "purchase",
      "purchase",
    ]);

    const replay = await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        items: rows,
        keyFor,
        dryRun: true,
      },
      ports,
    );
    expect(replay).toMatchObject({
      cachedCount: 2,
      uncachedCount: 0,
      estimatedCostMicros: 0,
    });
    expect(replay.items.map((item) => item.source)).toEqual([
      "cache",
      "cache",
      "cache",
    ]);
    expect(calls).toHaveLength(2);
  });

  it("stops before the call that would cross the ceiling", async () => {
    const { ports, calls } = fakePorts();
    const result = await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        items: rows,
        keyFor,
        maxCostMicros: 1_500,
      },
      ports,
    );
    expect(calls).toHaveLength(1);
    expect(result.items.map((item) => item.source)).toEqual([
      "model",
      "model",
      "over_budget",
    ]);
    expect(result.spentCostMicros).toBe(1_000);
  });

  it("flags a dry run whose estimate exceeds the ceiling", async () => {
    const { ports } = fakePorts();
    const result = await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        items: rows,
        keyFor,
        dryRun: true,
        maxCostMicros: 1_500,
      },
      ports,
    );
    expect(result.exceedsBudget).toBe(true);
  });

  it("holds only the key whose answer failed", async () => {
    const { ports } = fakePorts();
    const failing: TriageFunnelPorts = {
      ...ports,
      async call(feature, subject) {
        if (subject === keyFor(rows[2]!)) throw new Error("Synthetic refusal");
        return ports.call(feature, subject);
      },
    };
    const result = await runAiTriageFunnel(
      db,
      { feature: TRIAGE_STATEMENT_KIND_FEATURE, items: rows, keyFor },
      failing,
    );
    expect(result.items[0]?.source).toBe("model");
    expect(result.items[2]).toMatchObject({
      source: "failed",
      result: null,
      error: "Synthetic refusal",
    });
  });
});

/** Ports whose calls wait a macrotask, recording the most calls in flight at once. */
function slowPorts(fail?: (subject: string) => Error | null) {
  const fake = fakePorts();
  let inFlight = 0;
  const seen = { maxInFlight: 0 };
  const ports: TriageFunnelPorts = {
    ...fake.ports,
    async call(feature, subject) {
      inFlight += 1;
      seen.maxInFlight = Math.max(seen.maxInFlight, inFlight);
      try {
        const error = fail?.(subject);
        if (error) throw error;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await fake.ports.call(feature, subject);
      } finally {
        inFlight -= 1;
      }
    },
  };
  return { ...fake, ports, seen };
}

const subjects = (count: number) =>
  Array.from({ length: count }, (_, index) => `synthetic-subject-${index}`);

describe("runAiTriageFunnel concurrency", () => {
  it("keeps up to `concurrency` uncached questions in flight", async () => {
    const { ports, calls, seen } = slowPorts();
    const result = await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        items: subjects(8),
        keyFor: (subject) => subject,
        concurrency: 4,
      },
      ports,
    );
    expect(calls).toHaveLength(8);
    expect(seen.maxInFlight).toBeGreaterThan(1);
    expect(seen.maxInFlight).toBeLessThanOrEqual(4);
    expect(result.paidCalls).toBe(8);
    expect(result.items.map((item) => item.key)).toEqual(subjects(8));
    expect(result.items.every((item) => item.source === "model")).toBe(true);
  });

  it("never launches past the ceiling while calls are in flight", async () => {
    const { ports, calls } = slowPorts();
    const result = await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        items: subjects(6),
        keyFor: (subject) => subject,
        maxCostMicros: 2_000,
      },
      ports,
    );
    expect(calls).toHaveLength(2);
    expect(result.paidCalls).toBe(2);
    expect(result.spentCostMicros).toBe(2_000);
    expect(result.items.map((item) => item.source)).toEqual([
      "model",
      "model",
      "over_budget",
      "over_budget",
      "over_budget",
      "over_budget",
    ]);
  });

  it("stops queued questions on a funding stop and keeps answers already paid", async () => {
    const stopAt = "synthetic-subject-1";
    const { ports, calls, stored } = slowPorts((subject) =>
      subject === stopAt
        ? new WorkDeferredError(
            "Synthetic funding stop.",
            new Date(0),
            "provider_capacity",
          )
        : null,
    );
    await expect(
      runAiTriageFunnel(
        db,
        {
          feature: TRIAGE_STATEMENT_KIND_FEATURE,
          items: subjects(6),
          keyFor: (subject) => subject,
          concurrency: 2,
        },
        ports,
      ),
    ).rejects.toBeInstanceOf(WorkDeferredError);
    // Subject 0 ran beside the stopped call and was paid; nothing queued started.
    expect(calls).toEqual(["synthetic-subject-0"]);
    expect(stored.size).toBe(1);
  });
});

describe("shared triage call limiter", () => {
  it("stops sibling funnels when the first call encounters a funding stop", async () => {
    const { ports } = fakePorts();
    const call = ports.call;
    const paused = new WorkDeferredError(
      "Synthetic funding stop.",
      new Date(0),
      "provider_capacity",
    );
    let attempts = 0;
    ports.call = async (feature, subject) => {
      if (++attempts === 1) throw paused;
      return call(feature, subject);
    };

    await expect(
      warmTriageQuestions(
        db,
        [
          { feature: TRIAGE_STATEMENT_KIND_FEATURE, subjects: ["kind"] },
          { feature: TRIAGE_DUPLICATE_JUDGE_FEATURE, subjects: ["duplicate"] },
        ],
        {
          concurrency: 1,
          maxCostMicros: 10_000,
          spentCostMicros: { value: 0 },
        },
        ports,
      ),
    ).rejects.toBe(paused);
    expect(attempts).toBe(1);
  });

  const features = [
    TRIAGE_STATEMENT_KIND_FEATURE,
    TRIAGE_P2P_COUNTERPARTY_FEATURE,
    TRIAGE_DUPLICATE_JUDGE_FEATURE,
  ];

  it("caps calls across parallel funnels that share one limiter", async () => {
    const { ports, calls, seen } = slowPorts();
    const limiter = createTriageCallLimiter(3);
    const runFor = <TResult>(
      feature: Parameters<
        typeof runAiTriageFunnel<string, TResult>
      >[1]["feature"],
    ) =>
      runAiTriageFunnel(
        db,
        {
          feature,
          items: subjects(6),
          keyFor: (subject) => subject,
          // Each funnel alone would keep 6 in flight; the limiter caps all three.
          concurrency: 6,
          limiter,
        },
        ports,
      );
    const results = await Promise.all([
      runFor(TRIAGE_STATEMENT_KIND_FEATURE),
      runFor(TRIAGE_P2P_COUNTERPARTY_FEATURE),
      runFor(TRIAGE_DUPLICATE_JUDGE_FEATURE),
    ]);
    expect(calls).toHaveLength(18);
    expect(seen.maxInFlight).toBe(3);
    expect(results.every((result) => result.paidCalls === 6)).toBe(true);
  });

  it("holds every warmed feature under the default cap of 5", async () => {
    const { ports, calls, seen } = slowPorts();
    const prewarmed = await warmTriageQuestions(
      db,
      features.map((feature) => ({ feature, subjects: subjects(8) })),
      { maxCostMicros: 1_000_000, spentCostMicros: { value: 0 } },
      ports,
    );
    expect(DEFAULT_TRIAGE_CONCURRENCY).toBe(5);
    expect(calls).toHaveLength(24);
    expect(seen.maxInFlight).toBe(DEFAULT_TRIAGE_CONCURRENCY);
    expect(prewarmed.size).toBe(24);
  });

  it("keeps the shared spend ceiling across warmed features", async () => {
    const { ports, calls } = slowPorts();
    const spent = { value: 0 };
    await warmTriageQuestions(
      db,
      features.map((feature) => ({ feature, subjects: subjects(4) })),
      { maxCostMicros: 5_000, spentCostMicros: spent, concurrency: 2 },
      ports,
    );
    expect(calls).toHaveLength(5);
    expect(spent.value).toBe(5_000);
  });
});

describe("previewFinanceDrainAiCost", () => {
  const heads = [
    {
      rawDescription: "SQ *MAPLE LANE CAFE 0042",
      merchant: "Maple Lane Cafe",
      sourceCategory: "Dining",
      outflow: true,
      accountKind: "credit_card",
      heads: "3",
    },
    {
      rawDescription: "SQ *MAPLE LANE CAFE 0077",
      merchant: "Maple  Lane Cafe",
      sourceCategory: "Coffee",
      outflow: true,
      accountKind: "credit_card",
      heads: "2",
    },
    {
      rawDescription: "CEDAR HARDWARE #12",
      merchant: "Cedar Hardware",
      sourceCategory: "Shopping",
      outflow: true,
      accountKind: "credit_card",
      heads: "4",
    },
  ];
  const headDb = {
    rollback() {
      throw new Error("rollback");
    },
    async execute() {
      return { rows: heads };
    },
  };
  // SAFETY: the preview reads the open heads through one `execute`.
  const fake = headDb as unknown as Database;
  const kindKey = (head: (typeof heads)[number]) =>
    statementKindSubject({
      rawDescription: head.rawDescription,
      merchant: head.merchant,
      sourceCategory: head.sourceCategory,
      accountKind: head.accountKind,
      amountMinor: 1n,
    });

  it("prices only the uncached fast-tier kind questions", async () => {
    const { ports, calls } = fakePorts();
    // The cafe's two kind questions are already answered and stored.
    await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        items: heads.slice(0, 2),
        keyFor: kindKey,
      },
      ports,
    );
    calls.length = 0;
    const preview = await previewFinanceDrainAiCost(
      fake,
      { maxCostMicros: 500 },
      ports,
    );
    expect(calls).toEqual([]);
    expect(preview).toEqual({
      totalOpenHeads: 9,
      uniqueKeys: 3,
      cachedCount: 2,
      uncachedCount: 1,
      estimatedCostMicros: 1_000,
      maxCostMicros: 500,
      exceedsBudget: true,
    });
  });
});

describe("triageMemoKey", () => {
  it("names a question by feature, prompt version and subject", () => {
    const feature = TRIAGE_STATEMENT_KIND_FEATURE;
    expect(triageMemoKey(feature, "kind-subject")).toBe(
      `${feature.feature}:${feature.promptVersion}:kind-subject`,
    );
  });
});

describe("createBankTriageJudge", () => {
  it("serves preloaded answers from memory with no query and no call", async () => {
    const { ports, calls, reads } = fakePorts();
    const feature = TRIAGE_STATEMENT_KIND_FEATURE;
    const preloaded = new Map<string, unknown>([
      [
        `${feature.feature}:${feature.promptVersion}:kind-subject`,
        answer("fee"),
      ],
    ]);
    const judge = createBankTriageJudge(db, { ports, preloaded });
    const budget = { maxCostMicros: 0, spentCostMicros: { value: 0 } };
    expect((await judge.statementKind("kind-subject", budget))?.kind).toBe(
      "fee",
    );
    expect(reads).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(budget.spentCostMicros.value).toBe(0);
  });

  it("remembers its own answers for the rest of the page", async () => {
    const { ports, calls, reads } = fakePorts();
    const judge = createBankTriageJudge(db, { ports });
    const budget = { spentCostMicros: { value: 0 } };
    await judge.statementKind("kind-subject", budget);
    await judge.statementKind("kind-subject", budget);
    expect(reads).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("answers each question through the shared budget until it is spent", async () => {
    const { ports } = fakePorts(700);
    const judge = createBankTriageJudge(db, { ports });
    // Each call reserves the 1,000-micro estimate: the third would pass 2,000.
    const budget = { maxCostMicros: 2_000, spentCostMicros: { value: 0 } };
    expect((await judge.statementKind("kind-subject", budget))?.kind).toBe(
      "purchase",
    );
    expect(
      (await judge.p2pCounterparty("p2p-subject", budget))?.counterparty,
    ).toBe("person");
    expect(budget.spentCostMicros.value).toBe(1_400);
    expect(await judge.duplicate("duplicate-subject", budget)).toBeNull();
    expect(TRIAGE_DUPLICATE_JUDGE_FEATURE.tier).toBe("fast");
  });
});

describe("p2pCounterpartySubject", () => {
  it("keeps the stored Answer key's exact JSON shape", () => {
    expect(
      p2pCounterpartySubject({
        app: "Venmo",
        direction: "outflow",
        amountMinor: 4_250n,
        description: "Venmo payment to Robin Example",
        merchant: null,
        category: "Transfer",
      }),
    ).toBe(
      '{"app":"Venmo","direction":"outflow","amountMinor":"4250","description":"Venmo payment to Robin Example","merchant":null,"category":"Transfer"}',
    );
    expect(
      p2pCounterpartySubject({
        app: "Venmo",
        direction: "inflow",
        amountMinor: -4_250n,
        description: "Dinner from Taylor Example",
        merchant: "Venmo",
        category: "Transfer",
        householdMembers: ["Taylor Example", "Taylor"],
      }),
    ).toBe(
      '{"app":"Venmo","direction":"inflow","amountMinor":"-4250","description":"Dinner from Taylor Example","merchant":"Venmo","category":"Transfer","householdMembers":["Taylor","Taylor Example"]}',
    );
  });
});

describe("resolveBankTriagePrompts", () => {
  const memoKey = (
    feature: { feature: string; promptVersion: string },
    subject: string,
  ) => `${feature.feature}:${feature.promptVersion}:${subject}`;

  it("runs all three funnels at once and preloads every answer for the judge", async () => {
    const { ports, calls, seen } = slowPorts();
    const spent = { value: 0 };
    const preloaded = await resolveBankTriagePrompts(
      db,
      {
        kindSubjects: ["kind-subject"],
        p2pSubjects: ["p2p-subject"],
        duplicateSubjects: ["duplicate-subject"],
      },
      {
        maxCostMicros: 10_000,
        spentCostMicros: spent,
        concurrency: 3,
        ports,
      },
    );
    // All three funnels share the 3-slot limiter and overlap in flight.
    expect(seen.maxInFlight).toBe(3);
    expect(calls).toHaveLength(3);
    expect(spent.value).toBe(3_000);
    expect([...preloaded.keys()].sort()).toEqual(
      [
        memoKey(TRIAGE_STATEMENT_KIND_FEATURE, "kind-subject"),
        memoKey(TRIAGE_P2P_COUNTERPARTY_FEATURE, "p2p-subject"),
        memoKey(TRIAGE_DUPLICATE_JUDGE_FEATURE, "duplicate-subject"),
      ].sort(),
    );

    // The judge then answers every planned question from memory.
    const judge = createBankTriageJudge(db, { ports, preloaded });
    const budget = { maxCostMicros: 0, spentCostMicros: { value: 0 } };
    expect((await judge.statementKind("kind-subject", budget))?.kind).toBe(
      "purchase",
    );
    expect(
      (await judge.p2pCounterparty("p2p-subject", budget))?.counterparty,
    ).toBe("person");
    expect((await judge.duplicate("duplicate-subject", budget))?.verdict).toBe(
      "uncertain",
    );
    expect(calls).toHaveLength(3);
  });

  it("shares one budget's reservations across the three funnels", async () => {
    const { ports, calls } = slowPorts();
    const spent = { value: 0 };
    const preloaded = await resolveBankTriagePrompts(
      db,
      {
        kindSubjects: ["kind-subject"],
        p2pSubjects: ["p2p-subject"],
        duplicateSubjects: ["duplicate-subject"],
      },
      { maxCostMicros: 2_000, spentCostMicros: spent, ports },
    );
    // Two launches reserve the whole ceiling; the third stays over budget.
    expect(calls).toHaveLength(2);
    expect(spent.value).toBe(2_000);
    expect(preloaded.size).toBe(2);
  });

  it("rethrows a funding stop after in-flight answers are stored", async () => {
    const { ports: fake, stored } = fakePorts();
    const launched = Promise.withResolvers<void>();
    const ports: TriageFunnelPorts = {
      ...fake,
      async call(feature, subject) {
        if (subject === "p2p-subject") {
          await launched.promise;
          throw new WorkDeferredError(
            "Synthetic funding stop.",
            new Date(0),
            "provider_capacity",
          );
        }
        launched.resolve();
        return fake.call(feature, subject);
      },
    };
    await expect(
      resolveBankTriagePrompts(
        db,
        {
          kindSubjects: ["kind-subject"],
          p2pSubjects: ["p2p-subject"],
          duplicateSubjects: [],
        },
        { maxCostMicros: 10_000, spentCostMicros: { value: 0 }, ports },
      ),
    ).rejects.toBeInstanceOf(WorkDeferredError);
    expect(stored.size).toBe(1);
  });
});
