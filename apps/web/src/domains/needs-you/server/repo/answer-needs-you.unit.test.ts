/** Synthetic Needs you cards: per-record duplicates, bulk answers and Save-as-Rule drafts. */
import { describe, expect, it } from "vite-plus/test";

import {
  classifyKindPayloadSchema,
  financeRuleDraftForRecord,
  keepDistinctTargets,
  mergeSameTarget,
  mergesProductsDirectly,
  proposedRuleForAnswer,
  resolveClusterAction,
  uploadEvidenceRecordIds,
} from "~/domains/needs-you/server/repo/answer-needs-you";
import { machineryContract } from "~/domains/work/machinery.contract";
import type { Database } from "~/server/db/database";
import type { NeedsYouQuestionAction } from "~/server/db/tables/needs-you";

const FT1 = "00000000-0000-4000-8000-0000000000f1";
const FT2 = "00000000-0000-4000-8000-0000000000f2";

const multiCandidateRow = {
  secondaryEntity: null,
  secondaryEntityId: null,
  secondaryShortcode: null,
  metadata: {
    candidates: [
      { entity: "financialTransaction", id: FT1, shortcode: "FTX-TST01" },
      { entity: "financialTransaction", id: FT2, shortcode: "FTX-TST02" },
    ],
  },
};

const pairRow = {
  secondaryEntity: "financialTransaction",
  secondaryEntityId: FT1,
  secondaryShortcode: "FTX-TST01",
  metadata: null,
};

function action(
  id: string,
  kind: NeedsYouQuestionAction["kind"],
  payload: Record<string, unknown> = {},
): NeedsYouQuestionAction {
  return { id, kind, label: id, payload };
}

describe("duplicate card targets", () => {
  it("keeps every listed candidate distinct on a multi-candidate card", () => {
    expect(
      keepDistinctTargets(multiCandidateRow, { candidateIds: [FT1, FT2] }),
    ).toEqual([
      { entity: "financialTransaction", id: FT1, shortcode: "FTX-TST01" },
      { entity: "financialTransaction", id: FT2, shortcode: "FTX-TST02" },
    ]);
  });

  it("falls back to the row's secondary on a legacy pair card", () => {
    expect(keepDistinctTargets(pairRow, {})).toEqual([
      { entity: "financialTransaction", id: FT1, shortcode: "FTX-TST01" },
    ]);
  });

  it("merges with the payload's candidate, else the row's secondary", () => {
    expect(mergeSameTarget(multiCandidateRow, { transactionId: FT2 })).toEqual({
      entity: "financialTransaction",
      id: FT2,
      shortcode: "FTX-TST02",
    });
    expect(mergeSameTarget(pairRow, {})).toEqual({
      entity: "financialTransaction",
      id: FT1,
      shortcode: "FTX-TST01",
    });
    expect(mergeSameTarget(multiCandidateRow, {})).toBeNull();
  });

  it("refuses an unresolved explicit target instead of merging the row's secondary", () => {
    expect(mergeSameTarget(pairRow, { secondaryId: FT2 })).toBeNull();
    expect(mergeSameTarget(pairRow, { transactionId: FT2 })).toBeNull();
    expect(mergeSameTarget(pairRow, { secondaryId: FT1 })).toMatchObject({
      id: FT1,
      shortcode: "FTX-TST01",
    });
  });
});

describe("mergesProductsDirectly", () => {
  const productPair = {
    clusterKey: "photoPurchaseProductDuplicate",
    primaryEntity: "product",
    secondaryEntity: "product",
    secondaryShortcode: "PRD-TST02",
  };

  it("merges a photo <-> purchase Product card's Same answer", () => {
    expect(
      mergesProductsDirectly(productPair, {
        secondaryEntity: "product",
        secondaryShortcode: "PRD-TST02",
      }),
    ).toBe(true);
  });

  it("leaves a research card's Review merge to the merge dialog", () => {
    expect(
      mergesProductsDirectly(productPair, {
        researchMerge: { entity: "product", records: [] },
      }),
    ).toBe(false);
    expect(
      mergesProductsDirectly(
        { ...productPair, clusterKey: "researchDuplicate" },
        {},
      ),
    ).toBe(false);
  });

  it("ignores pairs that are not two Products", () => {
    expect(
      mergesProductsDirectly({ ...productPair, secondaryEntity: "vendor" }, {}),
    ).toBe(false);
  });
});

describe("resolveClusterAction", () => {
  it("takes only the exact action a row offers, never a similar one", () => {
    const ignore = action("ignore", "classify_kind", {
      disposition: "ignored",
      dispositionReason: "not_a_purchase",
    });
    const row = { kind: "triage_decision" as const, actions: [ignore] };
    expect(resolveClusterAction("ignore", row)).toBe(ignore);
    expect(resolveClusterAction("ignore:other", row)).toBeNull();
  });

  it("allows only uniform keep-distinct or dismiss on duplicate cards", () => {
    const distinct = action("distinct:all", "keep_distinct");
    const dismiss = action("dismiss", "dismiss");
    const row = {
      kind: "duplicate_or_conflict" as const,
      actions: [
        action(`same:${FT1}`, "merge_same"),
        action("upload_evidence", "upload_evidence"),
        distinct,
        dismiss,
      ],
    };
    expect(resolveClusterAction("distinct:all", row)).toBe(distinct);
    expect(resolveClusterAction("dismiss", row)).toBe(dismiss);
    expect(resolveClusterAction("distinct:x", row)).toBeNull();
    expect(resolveClusterAction(`same:${FT1}`, row)).toBeNull();
    expect(resolveClusterAction("upload_evidence", row)).toBeNull();
  });
});

describe("decideCluster input", () => {
  it("rejects a request that names no questions", () => {
    const { input } = machineryContract.ops.decideCluster;
    const group = { clusterKey: "synthetic", actionId: "dismiss" };
    expect(input.safeParse(group).success).toBe(false);
    expect(input.safeParse({ ...group, questionIds: [] }).success).toBe(false);
    expect(
      input.safeParse({ ...group, questionIds: [FT1], domain: "finance" })
        .success,
    ).toBe(true);
  });
});

describe("classifyKindPayloadSchema", () => {
  it("requires exactly one of kind or disposition", () => {
    expect(
      classifyKindPayloadSchema.safeParse({ kind: "income" }).success,
    ).toBe(true);
    expect(classifyKindPayloadSchema.safeParse({}).success).toBe(false);
    expect(
      classifyKindPayloadSchema.safeParse({
        kind: "income",
        disposition: "ignored",
      }).success,
    ).toBe(false);
  });
});

describe("proposedRuleForAnswer", () => {
  it("uses the AI's rule only when the member chose the AI's answer", () => {
    const proposedRule = {
      label: "Synthetic transfer rule",
      match: {
        domain: "finance",
        direction: "outflow",
        field: "descriptor",
        patternKind: "contains",
        pattern: "synthetic transfer",
      },
      outcome: { domain: "finance", kind: "account_transfer" },
    };
    const metadata = { aiSuggestion: { actionId: "transfer", proposedRule } };
    expect(proposedRuleForAnswer(metadata, "transfer")).toMatchObject({
      label: "Synthetic transfer rule",
    });
    expect(proposedRuleForAnswer(metadata, "purchase")).toBeNull();
    expect(
      proposedRuleForAnswer({ aiSuggestion: { proposedRule } }, "transfer"),
    ).toBeNull();
    expect(proposedRuleForAnswer(null, "transfer")).toBeNull();
  });
});

describe("financeRuleDraftForRecord", () => {
  const record = {
    accountId: "FAC-AA22",
    direction: "outflow" as const,
    merchant: "Example Coffee",
    descriptor: "EXAMPLE COFFEE #0042",
  };

  it("scopes an exact merchant match to the record's account and direction", () => {
    const draft = financeRuleDraftForRecord({
      classification: { kind: "purchase" },
      record,
    });
    expect(draft.match).toEqual({
      domain: "finance",
      accountId: record.accountId,
      direction: "outflow",
      field: "merchant",
      patternKind: "exact",
      pattern: "Example Coffee",
    });
    expect(draft.outcome).toEqual({ domain: "finance", kind: "purchase" });
  });

  it("prefers the AI's proposed match and the member's label", () => {
    const draft = financeRuleDraftForRecord({
      label: "Coffee is noise",
      classification: { disposition: "ignored" },
      proposedRule: {
        label: "AI label",
        match: {
          domain: "finance",
          direction: "either",
          field: "descriptor",
          patternKind: "contains",
          pattern: "example coffee",
        },
        outcome: { domain: "finance", kind: "purchase" },
      },
      record: { ...record, direction: "inflow" },
    });
    expect(draft.label).toBe("Coffee is noise");
    expect(draft.match).toMatchObject({ patternKind: "contains" });
    expect(draft.outcome).toEqual({
      domain: "finance",
      disposition: "ignored",
      dispositionReason: "not_a_purchase",
    });
  });

  it.each(["", "123", " • "])(
    "refuses an unusable fallback pattern %j",
    (text) => {
      expect(() =>
        financeRuleDraftForRecord({
          classification: { disposition: "ignored" },
          record: { ...record, merchant: text, descriptor: text },
        }),
      ).toThrow(/usable merchant or statement description/i);
    },
  );

  it("uses the statement description when the merchant cannot form a pattern", () => {
    expect(
      financeRuleDraftForRecord({
        classification: { kind: "purchase" },
        record: { ...record, merchant: "123" },
      }).match,
    ).toMatchObject({
      field: "descriptor",
      patternKind: "exact",
      pattern: record.descriptor,
    });
  });
});

describe("uploadEvidenceRecordIds", () => {
  const STR1 = "00000000-0000-4000-8000-0000000000a1";
  const STR2 = "00000000-0000-4000-8000-0000000000a2";

  /** Answers the accepted-occurrence lookup with `found`, counting reads. */
  function occurrenceDb(found: { currentObservationId: string | null }[]) {
    const reads = { count: 0 };
    const db = {
      rollback() {
        throw new Error("rollback");
      },
      select() {
        reads.count += 1;
        return {
          from: () => ({ where: () => ({ orderBy: async () => found }) }),
        };
      },
    };
    // SAFETY: the lookup reads one select chain.
    return { db: db as unknown as Database, reads };
  }

  it("re-checks a statement record directly without a query", async () => {
    const { db, reads } = occurrenceDb([]);
    expect(
      await uploadEvidenceRecordIds(db, {
        primaryEntity: "sourceTransactionRecord",
        primaryEntityId: STR1,
      }),
    ).toEqual([STR1]);
    expect(reads.count).toBe(0);
  });

  it("re-checks every statement record booked onto a transaction card", async () => {
    const { db } = occurrenceDb([
      { currentObservationId: STR1 },
      { currentObservationId: STR2 },
      { currentObservationId: STR1 },
      { currentObservationId: null },
    ]);
    expect(
      await uploadEvidenceRecordIds(db, {
        primaryEntity: "financialTransaction",
        primaryEntityId: FT1,
      }),
    ).toEqual([STR1, STR2]);
  });

  it("has nothing to re-check for other entities", async () => {
    const { db, reads } = occurrenceDb([]);
    expect(
      await uploadEvidenceRecordIds(db, {
        primaryEntity: "email",
        primaryEntityId: FT2,
      }),
    ).toEqual([]);
    expect(reads.count).toBe(0);
  });
});
