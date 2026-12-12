/** Synthetic Needs you cards: per-record duplicates, bulk answers and Save-as-Rule drafts. */
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db/database";
import type { NeedsYouQuestionAction } from "~/server/db/tables/needs-you";
import {
  classifyKindPayloadSchema,
  financeRuleDraftForRecord,
  keepDistinctTargets,
  mergeSameTarget,
  mergesProductsDirectly,
  resolveClusterAction,
  uploadEvidenceRecordIds,
} from "~/server/domains/needs-you/repo/answer-needs-you";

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
      mergesProductsDirectly(
        { ...productPair, clusterKey: "researchDuplicate" },
        {
          researchMerge: { entity: "product", records: [] },
        },
      ),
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
  const ignore = action("ignore", "classify_kind", {
    disposition: "ignored",
    dispositionReason: "not_a_purchase",
  });

  it("matches a classification by payload when ids differ", () => {
    const sibling = action("ignore:other", "classify_kind", {
      disposition: "ignored",
      dispositionReason: "not_a_purchase",
    });
    expect(
      resolveClusterAction(ignore, {
        kind: "triage_decision",
        actions: [
          action("kind:purchase", "classify_kind", { kind: "purchase" }),
          sibling,
        ],
      }),
    ).toBe(sibling);
  });

  it("allows only uniform keep-distinct or dismiss on duplicate cards", () => {
    const distinct = action("distinct:all", "keep_distinct");
    const row = {
      kind: "duplicate_or_conflict" as const,
      actions: [action(`same:${FT1}`, "merge_same"), distinct],
    };
    expect(
      resolveClusterAction(action("distinct:x", "keep_distinct"), row),
    ).toBe(distinct);
    expect(
      resolveClusterAction(action(`same:${FT1}`, "merge_same"), row),
    ).toBeNull();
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

describe("financeRuleDraftForRecord", () => {
  const record = {
    accountId: "FAC-AA22",
    source: "synthetic-bank",
    amountMinor: 1250n,
    merchant: "Example Coffee",
    rawDescription: "EXAMPLE COFFEE #0042",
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
      record: { ...record, amountMinor: -1250n },
    });
    expect(draft.label).toBe("Coffee is noise");
    expect(draft.match).toMatchObject({ patternKind: "contains" });
    expect(draft.outcome).toEqual({
      domain: "finance",
      disposition: "ignored",
      dispositionReason: "not_a_purchase",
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
