/** Which recorded judgment an Email's import outcome follows when a model
 * reclassification and a `target_outcome` disagree. Synthetic rows only. */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import type { Pure } from "~/server/kernel/declare";

import { emailState } from "./email-state";
import { EMAIL_IMPORT_RESEARCH } from "./import-question-policy";

type Input = Parameters<typeof emailState.reconcile>[0];
type Choice = { id: string; kind: "set" | "none"; value: unknown; at: Date };

const emailId = "00000000-0000-4000-8000-000000000001";
const partyId = "00000000-0000-4000-8000-000000000002";
const runId = "00000000-0000-4000-8000-000000000003";
const purchaseId = "00000000-0000-4000-8000-000000000004";
const vendorId = "00000000-0000-4000-8000-000000000005";
const holderRunId = "00000000-0000-4000-8000-000000000006";
const checksum = "c".repeat(64);
const minutes = (count: number) => new Date(Date.UTC(2026, 0, 1, 0, count));

const unresolved = {
  kind: "unresolved",
  reason: "Synthetic order details were not found.",
  category: "unknown",
  waitingOn: null,
} as const;

const linkedJudgment = {
  kind: "linked",
  event: "order_confirmation",
  purchases: [{ orderId: "SYNTH-1", vendor: "Synthetic Vendor" }],
} as const;
const unrelatedJudgment = {
  kind: "unrelated",
  reason: "Synthetic marketing message.",
} as const;

function targetOutcome(
  completedAt: Date,
  judgment:
    | typeof unresolved
    | typeof linkedJudgment
    | typeof unrelatedJudgment = unresolved,
) {
  return {
    id: `operation-${completedAt.getTime()}`,
    kind: "target_outcome" as const,
    runId,
    completedAt,
    result: {
      target: { entityId: emailId },
      mailOutcome: { checksum, judgment },
    },
  };
}

function unrelatedPrediction(createdAt: Date) {
  return {
    id: `prediction-${createdAt.getTime()}`,
    checksum,
    application: "applied" as const,
    classification: "unrelated" as const,
    stage: "model" as const,
    reason: "Synthetic newsletter.",
    classificationVersion: "synthetic-v2",
    createdAt,
    conflict: null,
  };
}

type Holder = {
  status: Input["runs"][number]["status"];
  failureCode?: Input["runs"][number]["failureCode"];
  createdAt?: Date;
  retiredAt?: Date | null;
};

function emailInput({
  predictions = [],
  operations = [],
  linked = false,
  status = "researching",
  holder,
}: {
  predictions?: ReturnType<typeof unrelatedPrediction>[];
  operations?: ReturnType<typeof targetOutcome>[];
  linked?: boolean;
  status?: NonNullable<Input["row"]>["status"];
  /** The Mail import Run that holds the Email (`Email.runId`), if any. */
  holder?: Holder;
}): Input {
  return fromPartial<Input>({
    key: emailId,
    row: fromPartial({
      id: emailId,
      checksum,
      ledgerPartyId: partyId,
      classification: "related",
      classificationStage: "model",
      classificationReason: "Synthetic order.",
      classificationVersion: "synthetic-v1",
      status,
      runId: holder ? holderRunId : null,
      importAttempts: null,
      orderMailId: null,
      createdAt: minutes(0),
      deletedAt: null,
    }),
    predictions: fromPartial(predictions),
    observations: [],
    events: [],
    purchases: linked
      ? [
          fromPartial({
            id: purchaseId,
            shortcode: "PUR-SYNT",
            vendorId,
            purchaserOverrideId: partyId,
            vendorAccountId: null,
            deletedAt: null,
          }),
        ]
      : [],
    accounts: [],
    owners: [],
    bindings: [],
    links: [],
    groups: new Map(),
    standingLinks: [],
    suggestions: [],
    shipmentLinks: linked ? [fromPartial({ purchaseId })] : [],
    snapshot: undefined,
    importQuestion: { reason: EMAIL_IMPORT_RESEARCH, actions: [] },
    at: minutes(60),
    operations: fromPartial(operations),
    runs: [
      fromPartial({
        id: runId,
        shortcode: "RUN-SYNT",
        purpose: "mail_import",
        status: "completed",
        createdAt: minutes(0),
        deletedAt: null,
        retiredAt: null,
      }),
      ...(holder
        ? [
            fromPartial<Input["runs"][number]>({
              id: holderRunId,
              shortcode: "RUN-HXDW",
              purpose: "mail_import",
              status: holder.status,
              failureCode: holder.failureCode ?? null,
              dispatchError: null,
              createdAt: holder.createdAt ?? minutes(0),
              endedAt: minutes(5),
              deletedAt: null,
              retiredAt: holder.retiredAt ?? null,
            }),
          ]
        : []),
    ],
  });
}

function reconcile(input: Input, choices: Record<string, Choice> = {}) {
  const causes: string[] = [];
  const gaps: { cause: string; actions?: unknown[] }[] = [];
  const patches: { values: Record<string, unknown> }[] = [];
  const gap = (...args: readonly unknown[]) => {
    const options = args.at(-1) as { cause: string; actions?: unknown[] };
    causes.push(options.cause);
    gaps.push(options);
  };
  const pure = fromPartial<Pure>({
    assignments: () => new Map(Object.entries(choices)),
    reference: (_entity: string, ref: string) =>
      ref === runId ? "RUN-SYNT" : ref === holderRunId ? "RUN-HXDW" : ref,
    existingBindings: () => [],
    bind: () => {},
    decision: () => null,
    patch: (_target: unknown, _id: string, values: Record<string, unknown>) => {
      patches.push({ values });
    },
    gap: {
      evidence: gap,
      agent: gap,
      hold: gap,
      choose: gap,
      unsupported: gap,
    },
    done: () => fromPartial({}),
  });
  emailState.reconcile(input, pure);
  const facts = patches.find((patch) => "relationshipFacts" in patch.values)
    ?.values.relationshipFacts as {
    outcome: { outcome: string; category: string | null; reason: unknown };
  };
  return { outcome: facts.outcome, causes, gaps };
}

const importGaps = [
  "emailState.import-research",
  "emailState.unresolved-mail-import",
];

describe("emailState outcome after a model reclassification", () => {
  it("settles a stale unresolved outcome as unrelated after a newer unrelated prediction", () => {
    const { outcome, causes } = reconcile(
      emailInput({
        operations: [targetOutcome(minutes(1))],
        predictions: [unrelatedPrediction(minutes(2))],
      }),
    );
    expect(outcome).toMatchObject({
      outcome: "unrelated",
      category: null,
      reason: null,
      waitingOn: null,
      executor: null,
    });
    expect(causes.filter((cause) => importGaps.includes(cause))).toEqual([]);
  });

  it("keeps an unresolved outcome recorded after the unrelated prediction", () => {
    const { outcome, causes } = reconcile(
      emailInput({
        predictions: [unrelatedPrediction(minutes(1))],
        operations: [targetOutcome(minutes(2))],
      }),
    );
    expect(outcome).toMatchObject({
      outcome: "needs_research",
      category: "unknown",
    });
    expect(causes).toContain("emailState.import-research");
  });

  it("follows a member's outcome choice over a newer unrelated prediction", () => {
    const { outcome, causes } = reconcile(
      emailInput({
        operations: [targetOutcome(minutes(1))],
        predictions: [unrelatedPrediction(minutes(3))],
      }),
      {
        [`outcome:${checksum}`]: {
          id: "decision-outcome",
          kind: "set",
          value: { ...unresolved, category: "member_decision" },
          at: minutes(2),
        },
      },
    );
    expect(outcome).toMatchObject({
      outcome: "needs_member",
      category: "member_decision",
    });
    expect(causes).toContain("emailState.import-research");
  });

  it("keeps a linked Email linked after a newer unrelated prediction", () => {
    const { outcome, causes } = reconcile(
      emailInput({
        operations: [targetOutcome(minutes(1))],
        predictions: [unrelatedPrediction(minutes(2))],
        linked: true,
      }),
    );
    expect(outcome).toMatchObject({ outcome: "linked", category: null });
    expect(causes.filter((cause) => importGaps.includes(cause))).toEqual([]);
  });
});

const RECOVER = "emailState.recover-mail-import-ended-without-email-outcome";
const READMIT = "emailState.next-mail-admission-after-recovery";

describe("emailState outcome while an ended Mail import holds the Email", () => {
  it.each([
    ["linked", linkedJudgment],
    ["unrelated", unrelatedJudgment],
  ] as const)(
    "keeps another Run's settled %s judgment over an ended holder that never judged it",
    (kind, judgment) => {
      const { outcome, causes } = reconcile(
        emailInput({
          status: "completed",
          holder: { status: "completed" },
          operations: [targetOutcome(minutes(10), judgment)],
        }),
      );
      expect(outcome).toMatchObject({ outcome: kind, category: null });
      expect(causes).not.toContain(RECOVER);
    },
  );

  it("still reads importing while the holder is active", () => {
    const { outcome, causes } = reconcile(
      emailInput({
        status: "researching",
        holder: { status: "running" },
        operations: [targetOutcome(minutes(10), linkedJudgment)],
      }),
    );
    expect(outcome).toMatchObject({ outcome: "importing", runId: "RUN-HXDW" });
    expect(causes).not.toContain(RECOVER);
  });

  it("settles an ended holder's Email as unrelated after an applied reclassification", () => {
    const { outcome, causes } = reconcile(
      emailInput({
        status: "completed",
        holder: { status: "failed", createdAt: minutes(1) },
        predictions: [unrelatedPrediction(minutes(7))],
      }),
    );
    expect(outcome).toMatchObject({ outcome: "unrelated", category: null });
    expect(causes).not.toContain(RECOVER);
  });

  it("still fails an ended holder admitted after the unrelated reclassification", () => {
    const { outcome } = reconcile(
      emailInput({
        status: "unsettled",
        holder: { status: "failed", createdAt: minutes(3) },
        predictions: [unrelatedPrediction(minutes(2))],
      }),
    );
    expect(outcome).toMatchObject({ outcome: "failed" });
  });

  it("offers recovery for a genuine ended-run failure", () => {
    const { outcome, gaps } = reconcile(
      emailInput({ status: "unsettled", holder: { status: "completed" } }),
    );
    expect(outcome).toMatchObject({ outcome: "failed", runId: "RUN-HXDW" });
    expect(gaps.find((gap) => gap.cause === RECOVER)?.actions).toHaveLength(2);
  });

  it("offers recovery for a pending Email a dispatch-failed holder never judged", () => {
    const { outcome, gaps } = reconcile(
      emailInput({ status: "pending", holder: { status: "dispatch_failed" } }),
    );
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(gaps.find((gap) => gap.cause === RECOVER)?.actions).toHaveLength(2);
  });

  it("offers recovery for a completed Email an ended needs-review holder never judged", () => {
    const { outcome, gaps } = reconcile(
      emailInput({ status: "completed", holder: { status: "needs_review" } }),
    );
    expect(outcome).toMatchObject({ outcome: "failed", runId: "RUN-HXDW" });
    expect(gaps.find((gap) => gap.cause === RECOVER)?.actions).toHaveLength(2);
  });

  it("readmits a pending Email a transiently failed holder never judged", () => {
    const { outcome, causes } = reconcile(
      emailInput({
        status: "pending",
        holder: { status: "failed", failureCode: "agent_transient" },
      }),
    );
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(causes).toContain(READMIT);
    expect(causes).not.toContain(RECOVER);
  });
});
