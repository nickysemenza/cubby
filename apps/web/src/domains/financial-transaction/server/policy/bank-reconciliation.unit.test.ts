import { spendingCategoryShortcode } from "@cubby/schemas/identifiers";
import type { StandingRuleRecord } from "@cubby/schemas/standing-rule";
import { describe, expect, it } from "vite-plus/test";

import type {
  BankDedupCandidate,
  BankDedupPeer,
} from "~/domains/financial-transaction/server/policy/bank-identity";
import {
  assumedFallbackKind,
  bankAccountNames,
  canUpgradeAttachedBookingDescriptions,
  closestFungibleCandidate,
  decideAmbiguousDuplicateSettlement,
  decideBankCreateKind,
  evaluateBankAcceptedAdmission,
  evaluateBankMovementAdmission,
  evaluateBankRecordAdmission,
  evaluateBankTriageGate,
  extractBankIdentityDecisions,
  filterWindowDedupCandidates,
  findDuplicateAttachTarget,
  needsPriorMerchantPurchaseForFallback,
  otherHouseholdMemberNames,
  planAcceptedTransactionRefresh,
  planAttachedBookingUpgrade,
  planBookAlwaysFallback,
  planTwinMergeKeeperEnrichment,
  resolveBankAccountWithDecisions,
  resolveBankCreateFields,
  resolveBankDedupRoute,
  resolveCategoryBankCreatePlan,
  resolveP2pTriageOutcome,
  resolvePriorityBankCreatePlan,
  resolveStatementKindTriageOutcome,
  settleFungibleDuplicate,
  standingRuleIgnoreOutcome,
  weakerProofTier,
  type AmbiguousDuplicateDecision,
  type BankAccountPolicyInfo,
  type BankCardSuggestion,
  type BankCreateKind,
  type BankCreatePlan,
  type BankDecisionRecord,
  type BankDedupRoute,
  type BankTriageOutcome,
  type DuplicateJudgeVerdict,
  type FungibleDuplicateRow,
} from "~/domains/financial-transaction/server/policy/bank-reconciliation";

const uuid = (suffix: number) =>
  `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;

const PARTY_ALEX = uuid(10);
const PARTY_JORDAN = uuid(11);
const PARTY_HOUSEHOLD = uuid(12);

const CARD_ACCOUNT: BankAccountPolicyInfo = {
  id: uuid(101),
  shortcode: "ACC-SYN01",
  name: "Pine Bank Sapphire",
  identity: { kind: "credit_card", network: null },
  cardNumbers: [
    {
      last4: "4421",
      kind: "physical_card",
      validFrom: "2024-01-01",
      validTo: null,
      note: null,
    },
  ],
  sourceAliases: [
    {
      source: "monarch",
      alias: "Pine Bank Sapphire (...4421)",
      externalAccountId: "ext-pine-4421",
    },
  ],
  ledgerPartyId: PARTY_ALEX,
  ledgerParty: { id: PARTY_ALEX, kind: "member", name: "Alex" },
  ledgerPartyFullName: "Alex Rivera",
  vendorName: null,
  vendorAliases: null,
  institutions: ["Pine Bank"],
};

const CHECKING_ACCOUNT: BankAccountPolicyInfo = {
  id: uuid(102),
  shortcode: "ACC-SYN02",
  name: "Cedar Checking",
  identity: { kind: "bank_account", accountType: "checking" },
  cardNumbers: [],
  sourceAliases: [
    {
      source: "monarch",
      alias: "Cedar Checking 9012",
      externalAccountId: "ext-cedar-9012",
    },
  ],
  ledgerPartyId: PARTY_HOUSEHOLD,
  ledgerParty: { id: PARTY_HOUSEHOLD, kind: "household", name: "Household" },
  ledgerPartyFullName: null,
  vendorName: null,
  vendorAliases: null,
  institutions: ["Cedar Credit Union"],
};

const VENMO_ACCOUNT: BankAccountPolicyInfo = {
  id: uuid(103),
  shortcode: "ACC-SYN03",
  name: "Alex Venmo",
  identity: { kind: "stored_value" },
  cardNumbers: [],
  sourceAliases: [
    {
      source: "monarch",
      alias: "Venmo Balance",
      externalAccountId: "ext-venmo-1",
    },
  ],
  ledgerPartyId: PARTY_ALEX,
  ledgerParty: { id: PARTY_ALEX, kind: "member", name: "Alex" },
  ledgerPartyFullName: "Alex Rivera",
  vendorName: null,
  vendorAliases: null,
  institutions: ["Venmo"],
};

const JORDAN_CHECKING: BankAccountPolicyInfo = {
  id: uuid(104),
  shortcode: "ACC-SYN04",
  name: "Maple Checking",
  identity: { kind: "bank_account", accountType: "checking" },
  cardNumbers: [],
  sourceAliases: [],
  ledgerPartyId: PARTY_JORDAN,
  ledgerParty: { id: PARTY_JORDAN, kind: "member", name: "Jordan" },
  ledgerPartyFullName: "Jordan Taylor",
  vendorName: null,
  vendorAliases: null,
  institutions: ["Maple Bank"],
};

const ALL_ACCOUNTS: readonly BankAccountPolicyInfo[] = [
  CARD_ACCOUNT,
  CHECKING_ACCOUNT,
  VENMO_ACCOUNT,
  JORDAN_CHECKING,
];

function makeDecision(
  overrides: Partial<BankDecisionRecord> = {},
): BankDecisionRecord {
  return {
    channel: "assignment",
    slot: "kind",
    kind: "set",
    field: null,
    other: null,
    subject: `bank:${uuid(201)}`,
    value: null,
    ...overrides,
  };
}

function makeFinanceRule(
  overrides: Partial<StandingRuleRecord> = {},
): StandingRuleRecord {
  return {
    id: "RUL-SYN01",
    shortcode: "RUL-SYN01",
    domain: "finance",
    status: "active",
    source: "member",
    priority: 100,
    label: "Synthetic finance rule",
    match: {
      domain: "finance",
      direction: "either",
      field: "descriptor",
      patternKind: "contains",
      pattern: "harbor",
    },
    outcome: { domain: "finance", kind: "purchase" },
    confidence: null,
    hitCount: 0,
    lastMatchedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeCandidate(
  suffix: number,
  overrides: Partial<BankDedupCandidate> = {},
): BankDedupCandidate {
  return {
    id: uuid(300 + suffix),
    shortcode: `FTX-SYN${String(suffix).padStart(2, "0")}`,
    accountId: CARD_ACCOUNT.id,
    amount: 2_450n,
    status: "posted",
    postedDate: "2026-05-10",
    transactionDate: "2026-05-10",
    rawDescription: "HARBOR BAKERY",
    merchant: "Harbor Bakery",
    owners: [{ source: "monarch", batchId: uuid(901), physicalImportId: null }],
    ...overrides,
  };
}

function makeFungibleRow(
  overrides: Partial<FungibleDuplicateRow> = {},
): FungibleDuplicateRow {
  return {
    id: uuid(401),
    source: "copilot",
    identityKind: "provider",
    batchId: uuid(902),
    physicalImportId: null,
    statementDate: "2026-05-10",
    providerAmount: -2_450n,
    merchant: "Harbor Bakery",
    rawDescription: "HARBOR BAKERY",
    ...overrides,
  };
}

describe("bank record admission & inspection guards", () => {
  const baseRecord = {
    id: uuid(201),
    eventId: uuid(201),
    deletedAt: null,
    disposition: "open",
    withdrawnAt: null,
    retiredAt: null,
    supersededByEventId: null,
  };
  const baseOwner = {
    id: uuid(201),
    currentObservationId: uuid(201),
    disposition: "open",
    withdrawnAt: null,
    retiredAt: null,
    supersededByEventId: null,
    reviewState: "ready",
  };

  it("admits a live, open, ready, current observation", () => {
    expect(
      evaluateBankRecordAdmission({
        record: baseRecord,
        owner: baseOwner,
        decisions: [],
      }),
    ).toEqual({ kind: "admitted" });
  });

  it("applies valid UUID currentObservationId overrides and ignores malformed ones", () => {
    const revisedId = uuid(202);
    expect(
      evaluateBankRecordAdmission({
        record: { ...baseRecord, id: revisedId },
        owner: baseOwner,
        decisions: [
          makeDecision({
            slot: "currentObservationId",
            value: revisedId,
          }),
          makeDecision({
            slot: "currentObservationId",
            value: baseRecord.id,
          }),
          makeDecision({ slot: "disposition", value: "open" }),
          makeDecision({ slot: "disposition", value: "ignored" }),
        ],
      }),
    ).toEqual({ kind: "admitted" });

    expect(
      evaluateBankRecordAdmission({
        record: baseRecord,
        owner: baseOwner,
        decisions: [
          makeDecision({
            slot: "currentObservationId",
            value: revisedId,
          }),
        ],
      }),
    ).toEqual({ kind: "skip", reason: "not_current" });

    expect(
      evaluateBankRecordAdmission({
        record: baseRecord,
        owner: baseOwner,
        decisions: [
          makeDecision({
            slot: "currentObservationId",
            value: "not-a-uuid",
          }),
        ],
      }),
    ).toEqual({ kind: "admitted" });
  });

  it("enforces admission precedence: not_current > rejected > review_state_not_ready", () => {
    expect(
      evaluateBankRecordAdmission({
        record: null,
        owner: baseOwner,
        decisions: [makeDecision({ channel: "rejection", kind: "reject" })],
      }),
    ).toEqual({ kind: "skip", reason: "not_current" });

    expect(
      evaluateBankRecordAdmission({
        record: baseRecord,
        owner: { ...baseOwner, reviewState: "pending" },
        decisions: [
          makeDecision({ slot: "disposition", value: "ignored" }),
          makeDecision({ slot: "disposition", value: "open" }),
          makeDecision({ channel: "rejection", kind: "reject" }),
        ],
      }),
    ).toEqual({ kind: "skip", reason: "not_current" });

    expect(
      evaluateBankRecordAdmission({
        record: baseRecord,
        owner: { ...baseOwner, reviewState: "pending" },
        decisions: [makeDecision({ channel: "rejection", kind: "reject" })],
      }),
    ).toEqual({ kind: "skip", reason: "rejected" });

    expect(
      evaluateBankRecordAdmission({
        record: baseRecord,
        owner: { ...baseOwner, reviewState: "pending" },
        decisions: [],
      }),
    ).toEqual({ kind: "skip", reason: "review_state_not_ready" });
  });

  it("blocks recreating tombstoned, missing, or voided accepted transactions", () => {
    const txId = uuid(301);
    for (const acceptedTx of [
      undefined,
      null,
      { deletedAt: new Date("2026-05-01T00:00:00Z"), status: "posted" },
      { deletedAt: null, status: "void" },
    ]) {
      expect(
        evaluateBankAcceptedAdmission({
          ownerAcceptedTransactionId: txId,
          acceptedTx,
          providerAmount: -1_500n,
          decisions: [],
        }),
      ).toEqual({ kind: "skip", reason: "accepted_transaction_inactive" });
    }

    expect(
      evaluateBankAcceptedAdmission({
        ownerAcceptedTransactionId: txId,
        acceptedTx: { deletedAt: null, status: "posted" },
        providerAmount: 0n,
        decisions: [],
      }),
    ).toEqual({ kind: "continue" });
  });

  it("ignores unbooked $0.00 rows unless a member explicitly chose to book them", () => {
    expect(
      evaluateBankAcceptedAdmission({
        ownerAcceptedTransactionId: null,
        acceptedTx: undefined,
        providerAmount: 0n,
        decisions: [],
      }),
    ).toEqual({ kind: "ignore_zero_amount" });

    for (const override of [
      { kindHint: "adjustment" as const },
      { allowSignKind: true },
      { decisions: [makeDecision({ slot: "kind", kind: "none" })] },
    ]) {
      expect(
        evaluateBankAcceptedAdmission({
          ownerAcceptedTransactionId: null,
          acceptedTx: undefined,
          providerAmount: 0n,
          decisions: [],
          ...override,
        }),
      ).toEqual({ kind: "continue" });
    }
  });

  it("resolves accounts via decisions (including explicit clear) before aliases", () => {
    const statementRow = {
      source: "monarch",
      descriptor: "Pine Bank Sapphire (...4421)",
      providerAccountId: "ext-pine-4421",
      date: "2026-05-10",
    };
    expect(
      resolveBankAccountWithDecisions({
        decisions: [
          makeDecision({
            slot: "accountId",
            kind: "set",
            value: CHECKING_ACCOUNT.shortcode,
          }),
          makeDecision({ slot: "accountId", kind: "none" }),
        ],
        existingTransactionAccountId: CARD_ACCOUNT.id,
        ownerAccountId: CARD_ACCOUNT.id,
        statementRow,
        accounts: ALL_ACCOUNTS,
      }),
    ).toEqual({
      kind: "resolved",
      account: CHECKING_ACCOUNT,
      source: "decision",
    });

    expect(
      resolveBankAccountWithDecisions({
        decisions: [
          makeDecision({ slot: "accountId", kind: "none" }),
          makeDecision({
            slot: "accountId",
            kind: "set",
            value: CHECKING_ACCOUNT.shortcode,
          }),
        ],
        existingTransactionAccountId: CARD_ACCOUNT.id,
        ownerAccountId: CARD_ACCOUNT.id,
        statementRow,
        accounts: ALL_ACCOUNTS,
      }),
    ).toEqual({ kind: "unmapped", ambiguousCandidates: [] });
  });

  it("holds movement review reasons ahead of post-movement zero-amount skips", () => {
    expect(
      evaluateBankMovementAdmission({
        effectiveAmountMinor: 0n,
        movementClass: "loan_unknown",
        reviewReason: "unverified_loan_component",
      }),
    ).toEqual({ kind: "needs_review", reason: "unverified_loan_component" });

    expect(
      evaluateBankMovementAdmission({
        effectiveAmountMinor: 0n,
        movementClass: "standard",
        reviewReason: null,
      }),
    ).toEqual({ kind: "skip", reason: "zero_amount" });

    expect(
      evaluateBankMovementAdmission({
        effectiveAmountMinor: -4_500n,
        movementClass: "standard",
        reviewReason: null,
      }),
    ).toEqual({
      kind: "admitted",
      effectiveAmount: -4_500n,
      movementClass: "standard",
    });
  });
});

describe("identity decision extraction and dedup candidate windowing", () => {
  it("extracts latest-first same/distinct identity decisions across field, other, and subject", () => {
    const txA = uuid(501);
    const txB = uuid(502);
    const txC = uuid(503);
    const result = extractBankIdentityDecisions([
      // Newer distinct overrides older same for txA.
      makeDecision({
        channel: "identity",
        kind: "distinct",
        field: `financialTransaction:${txA}`,
      }),
      makeDecision({
        channel: "identity",
        kind: "same",
        field: `financialTransaction:${txA}`,
      }),
      // Target in `other`.
      makeDecision({
        channel: "identity",
        kind: "same",
        field: null,
        other: `financialTransaction:${txB}`,
      }),
      // Target in `subject`.
      makeDecision({
        channel: "identity",
        kind: "distinct",
        field: null,
        other: null,
        subject: `financialTransaction:${txC}`,
      }),
      // Non-identity channel and non-transaction target are ignored.
      makeDecision({
        channel: "assignment",
        kind: "same",
        field: `financialTransaction:${uuid(504)}`,
      }),
      makeDecision({
        channel: "identity",
        kind: "same",
        field: `purchase:${uuid(505)}`,
      }),
    ]);

    expect([...result.sameDecisionTxIds]).toEqual([txB]);
    expect([...result.distinctDecisionTxIds]).toEqual([txA, txC]);
  });

  it("filters candidates within the posting window and reports out-of-window member-same IDs", () => {
    const nearTx = makeCandidate(1, {
      transactionDate: "2026-05-11",
      postedDate: null,
    });
    const postedOnlyTx = makeCandidate(2, {
      transactionDate: null,
      postedDate: "2026-05-08",
    });
    const farTx = makeCandidate(3, {
      transactionDate: "2026-04-01",
      postedDate: "2026-04-02",
    });
    const undatedTx = makeCandidate(4, {
      transactionDate: null,
      postedDate: null,
    });
    const mergedTargetId = uuid(599);

    const { inWindow, missingSameTargetIds } = filterWindowDedupCandidates({
      candidates: [nearTx, postedOnlyTx, farTx, undatedTx],
      statementDate: "2026-05-10",
      sameDecisionTxIds: new Set([nearTx.id, farTx.id, mergedTargetId]),
    });

    expect(inWindow.map((c) => c.id)).toEqual([nearTx.id, postedOnlyTx.id]);
    expect(missingSameTargetIds).toEqual([farTx.id, mergedTargetId]);
  });
});

describe("settlement refresh, attached booking upgrade, and twin merge enrichment", () => {
  it("refreshes accepted transactions with monotonic settlement, member kind pin, and non-clobbering metadata", () => {
    const promoted = planAcceptedTransactionRefresh({
      acceptedTx: {
        amount: 2_500n,
        kind: "other",
        proofTier: "assumed",
        status: "pending",
        transactionDate: "2026-05-09",
        postedDate: null,
        merchant: "Harbor Bakery",
        rawDescription: null,
        sourceCategory: null,
      },
      record: {
        providerStatus: "posted",
        statementDate: "2026-05-11",
        merchant: "HARBOR BAKERY #12",
        sourceCategory: "Dining",
      },
      effectiveAmount: 2_500n,
      observationDescription: "HARBOR BAKERY #12",
      dateKind: "posted",
      decisions: [
        makeDecision({
          channel: "assignment",
          slot: "kind",
          kind: "set",
          value: "purchase",
        }),
        makeDecision({
          channel: "assignment",
          slot: "kind",
          kind: "set",
          value: "refund",
        }),
      ],
    });

    expect(promoted).toEqual({
      patchValues: {
        kind: "purchase",
        proofTier: "member_pinned",
        status: "posted",
        transactionDate: "2026-05-09",
        postedDate: "2026-05-11",
        merchant: "Harbor Bakery",
        rawDescription: "HARBOR BAKERY #12",
        sourceCategory: "Dining",
      },
      promotedToPosted: true,
      amountMismatch: false,
      kindSignConflict: false,
    });

    // Wrong-sign member kind decision (refund on positive amount) flags kindSignConflict and keeps kind/tier unchanged.
    const wrongSignKind = planAcceptedTransactionRefresh({
      acceptedTx: {
        amount: 2_500n,
        kind: "purchase",
        proofTier: "proven",
        status: "pending",
        transactionDate: "2026-05-09",
        postedDate: null,
        merchant: "Harbor Bakery",
        rawDescription: null,
        sourceCategory: null,
      },
      record: {
        providerStatus: "posted",
        statementDate: "2026-05-11",
        merchant: "HARBOR BAKERY #12",
        sourceCategory: "Dining",
      },
      effectiveAmount: 2_500n,
      observationDescription: "HARBOR BAKERY #12",
      dateKind: "posted",
      decisions: [
        makeDecision({
          channel: "assignment",
          slot: "kind",
          kind: "set",
          value: "refund",
        }),
      ],
    });
    expect(wrongSignKind).toMatchObject({
      kindSignConflict: true,
      patchValues: { kind: "purchase", proofTier: "proven" },
    });

    // Replay with pending observation never downgrades status or postedDate, even with invalid/cleared kind decisions.
    const postedAcceptedTx = {
      amount: 2_500n,
      kind: "purchase" as const,
      proofTier: "proven" as const,
      status: "posted" as const,
      transactionDate: "2026-05-09",
      postedDate: "2026-05-11",
      merchant: "Harbor Bakery",
      rawDescription: "HARBOR BAKERY #12",
      sourceCategory: "Dining",
    };
    const { amount: _ignoredAmount, ...postedAcceptedPatch } = postedAcceptedTx;
    const pendingRefreshRecord = {
      providerStatus: "pending" as const,
      statementDate: "2026-05-10",
      merchant: "New Name",
      sourceCategory: "Other",
    };
    const replayed = planAcceptedTransactionRefresh({
      acceptedTx: postedAcceptedTx,
      record: pendingRefreshRecord,
      effectiveAmount: 2_500n,
      observationDescription: "",
      dateKind: "transaction",
      decisions: [
        makeDecision({ slot: "kind", kind: "set", value: "not_a_real_kind" }),
        makeDecision({ slot: "kind", kind: "set", value: "refund" }),
      ],
    });
    expect(replayed).toEqual({
      patchValues: { ...postedAcceptedPatch, transactionDate: "2026-05-10" },
      promotedToPosted: false,
      amountMismatch: false,
      kindSignConflict: false,
    });

    expect(
      planAcceptedTransactionRefresh({
        acceptedTx: postedAcceptedTx,
        record: pendingRefreshRecord,
        effectiveAmount: 2_500n,
        observationDescription: "IGNORED",
        dateKind: "posted",
        decisions: [
          makeDecision({ slot: "kind", kind: "none" }),
          makeDecision({ slot: "kind", kind: "set", value: "refund" }),
        ],
      }),
    ).toEqual({
      patchValues: postedAcceptedPatch,
      promotedToPosted: false,
      amountMismatch: false,
      kindSignConflict: false,
    });
  });

  it("refuses to promote status or postedDate when the observation's signed effective amount differs from the accepted transaction", () => {
    const baseTx = {
      amount: 4_500n,
      kind: "purchase" as const,
      proofTier: "proven" as const,
      status: "pending" as const,
      transactionDate: "2026-05-09",
      postedDate: null,
      merchant: "Synthetic Cafe",
      rawDescription: "SYNTHETIC CAFE",
      sourceCategory: "Dining",
    };
    const postedRecord = {
      providerStatus: "posted" as const,
      statementDate: "2026-05-12",
      merchant: "Synthetic Cafe",
      sourceCategory: "Dining",
    };

    const magnitudeMismatch = planAcceptedTransactionRefresh({
      acceptedTx: baseTx,
      record: postedRecord,
      effectiveAmount: 4_000n,
      observationDescription: "SYNTHETIC CAFE",
      dateKind: "posted",
      decisions: [],
    });
    expect(magnitudeMismatch).toMatchObject({
      amountMismatch: true,
      promotedToPosted: false,
      patchValues: {
        status: "pending",
        postedDate: null,
      },
    });

    const signMismatch = planAcceptedTransactionRefresh({
      acceptedTx: baseTx,
      record: postedRecord,
      effectiveAmount: -4_500n,
      observationDescription: "SYNTHETIC CAFE",
      dateKind: "posted",
      decisions: [],
    });
    expect(signMismatch).toMatchObject({
      amountMismatch: true,
      promotedToPosted: false,
      patchValues: {
        status: "pending",
        postedDate: null,
      },
    });
  });

  it("upgrades settlement on attach regardless of pin, but upgrades descriptions only on higher authority", () => {
    expect(
      canUpgradeAttachedBookingDescriptions({
        proofTier: "member_pinned",
        memberDecided: false,
      }),
    ).toBe(false);
    expect(
      canUpgradeAttachedBookingDescriptions({
        proofTier: "proven",
        memberDecided: true,
      }),
    ).toBe(false);
    expect(
      canUpgradeAttachedBookingDescriptions({
        proofTier: "inferred",
        memberDecided: false,
      }),
    ).toBe(true);

    const pendingTarget = {
      status: "pending" as const,
      postedDate: null,
      proofTier: "member_pinned" as const,
      memberDecided: false,
      merchant: "Harbor",
      rawDescription: "HARBOR",
      sourceCategory: "Food",
    };
    const postedTarget = {
      status: "posted" as const,
      postedDate: "2026-05-12",
      proofTier: "proven" as const,
      memberDecided: false,
      merchant: "Harbor",
      rawDescription: "HARBOR",
      sourceCategory: "Food",
    };
    const issuerRecord = {
      source: "apple-card",
      providerStatus: "posted" as const,
      statementDate: "2026-05-12",
      merchant: "Harbor Bakery",
      rawDescription: "HARBOR BAKERY SEATTLE",
      sourceCategory: "Bakery",
    };

    // Member pin or manual member decision blocks description upgrades while still promoting settlement.
    for (const target of [
      pendingTarget,
      { ...pendingTarget, proofTier: "proven" as const, memberDecided: true },
    ]) {
      expect(
        planAttachedBookingUpgrade({
          target,
          record: issuerRecord,
          dateKind: "posted",
          existingSourceTier: 1,
          isPaymentApp: false,
        }),
      ).toEqual({
        patch: { status: "posted", postedDate: "2026-05-12" },
        promotedToPosted: true,
      });
    }

    // Issuer export (tier 3) supersedes aggregator CSV (tier 1) and prefers non-empty observationDescription.
    expect(
      planAttachedBookingUpgrade({
        target: postedTarget,
        record: issuerRecord,
        observationDescription: "HARBOR BAKERY #12",
        dateKind: "posted",
        existingSourceTier: 1,
        isPaymentApp: false,
      }),
    ).toEqual({
      patch: {
        merchant: "Harbor Bakery",
        rawDescription: "HARBOR BAKERY #12",
        sourceCategory: "Bakery",
      },
      promotedToPosted: false,
    });

    // Payment-app accounts never overwrite merchant with a person's name; empty observationDescription falls back.
    expect(
      planAttachedBookingUpgrade({
        target: {
          ...postedTarget,
          proofTier: "inferred",
          merchant: "Venmo",
          rawDescription: "VENMO PAYMENT",
          sourceCategory: null,
        },
        record: {
          source: "monarch",
          providerStatus: "posted",
          statementDate: "2026-05-12",
          merchant: "Sam Rivera",
          rawDescription: 'Sam Rivera "Dinner"',
          sourceCategory: "Dining",
        },
        observationDescription: "",
        dateKind: "posted",
        isLiveSync: true,
        existingSourceTier: 1,
        isPaymentApp: true,
      }),
    ).toEqual({
      patch: {
        rawDescription: 'Sam Rivera "Dinner"',
        sourceCategory: "Dining",
      },
      promotedToPosted: false,
    });

    // Missing existingSourceTier blocks description upgrades; pending incoming never downgrades posted.
    expect(
      planAttachedBookingUpgrade({
        target: postedTarget,
        record: {
          ...issuerRecord,
          providerStatus: "pending",
          statementDate: "2026-05-10",
        },
        observationDescription: "HARBOR BAKERY #12",
        dateKind: "posted",
        isPaymentApp: false,
      }),
    ).toEqual({ patch: {}, promotedToPosted: false });

    // Equal authority tier never churns descriptive fields.
    expect(
      planAttachedBookingUpgrade({
        target: postedTarget,
        record: { ...issuerRecord, source: "copilot" },
        dateKind: "posted",
        existingSourceTier: 1,
        isPaymentApp: false,
      }),
    ).toEqual({ patch: {}, promotedToPosted: false });
  });

  it("enriches twin-merge keeper from loser while preserving keeper postedDate on equal status", () => {
    expect(
      planTwinMergeKeeperEnrichment({
        keeper: {
          status: "pending",
          transactionDate: "2026-05-09",
          postedDate: null,
          merchant: "Harbor Bakery",
          rawDescription: null,
          sourceCategory: null,
        },
        loser: {
          status: "posted",
          transactionDate: "2026-05-10",
          postedDate: "2026-05-11",
          merchant: "Other Label",
          rawDescription: "HARBOR BAKERY #1",
          sourceCategory: "Bakery",
        },
      }),
    ).toEqual({
      enrichedKeeper: {
        status: "posted",
        transactionDate: "2026-05-09",
        postedDate: "2026-05-11",
        merchant: "Harbor Bakery",
        rawDescription: "HARBOR BAKERY #1",
        sourceCategory: "Bakery",
      },
      promotedToPosted: true,
    });

    const postedKeeper = {
      status: "posted" as const,
      transactionDate: "2026-05-09",
      postedDate: "2026-05-10",
      merchant: "Harbor Bakery",
      rawDescription: "HARBOR",
      sourceCategory: "Food",
    };
    const postedLoser = {
      status: "posted" as const,
      transactionDate: "2026-05-09",
      postedDate: "2026-05-12",
      merchant: "Different",
      rawDescription: "DIFFERENT",
      sourceCategory: "Other",
    };
    expect(
      planTwinMergeKeeperEnrichment({
        keeper: postedKeeper,
        loser: postedLoser,
      }),
    ).toEqual({ enrichedKeeper: postedKeeper, promotedToPosted: false });

    // Pending loser never downgrades a posted keeper, while missing dates inherit from loser.
    expect(
      planTwinMergeKeeperEnrichment({
        keeper: { ...postedKeeper, transactionDate: null },
        loser: { ...postedLoser, status: "pending" },
      }),
    ).toEqual({ enrichedKeeper: postedKeeper, promotedToPosted: false });

    expect(
      planTwinMergeKeeperEnrichment({
        keeper: {
          status: "posted",
          transactionDate: null,
          postedDate: null,
          merchant: null,
          rawDescription: null,
          sourceCategory: null,
        },
        loser: postedLoser,
      }),
    ).toEqual({ enrichedKeeper: postedLoser, promotedToPosted: false });
  });
});

describe("triage gate, standing-rule ignore, and post-dedup routing", () => {
  it("computes account names and other household members excluding self and non-member parties", () => {
    expect(bankAccountNames(VENMO_ACCOUNT)).toEqual([
      "Alex Venmo",
      "Venmo",
      "Venmo Balance",
    ]);
    expect(otherHouseholdMemberNames(ALL_ACCOUNTS, VENMO_ACCOUNT)).toEqual({
      fullNames: ["Jordan Taylor"],
      shortNames: ["Jordan"],
      allNames: ["Jordan", "Jordan Taylor"],
    });
  });

  it("gates automatic triage off on member kind, caller options, historical attach, or loan movement", () => {
    const baseGate = {
      decisions: [] as readonly BankDecisionRecord[],
      resolvedAccount: VENMO_ACCOUNT,
      merchant: "Sam Rivera",
      observationDescription: 'Sam Rivera "Dinner"',
      effectiveAmount: 4_200n,
      movementClass: "standard" as const,
    };

    expect(evaluateBankTriageGate(baseGate)).toEqual({
      direction: "outflow",
      automatic: true,
      clusterKey: "finance:acc-syn03:sam-rivera:outflow",
      p2pApp: "Venmo",
    });

    // Cleared or invalid latest kind decision overrides older valid ones and keeps automatic triage on.
    for (const decisions of [
      [
        makeDecision({ slot: "kind", value: "invalid_kind" }),
        makeDecision({ slot: "kind", value: "purchase" }),
      ],
      [
        makeDecision({ slot: "kind", kind: "none" }),
        makeDecision({ slot: "kind", value: "purchase" }),
      ],
    ]) {
      expect(evaluateBankTriageGate({ ...baseGate, decisions }).automatic).toBe(
        true,
      );
    }

    for (const disabled of [
      {
        decisions: [
          makeDecision({ slot: "kind", value: "purchase" }),
          makeDecision({ slot: "kind", kind: "none" }),
        ],
      },
      { kindHint: "purchase" as const },
      { allowSignKind: true },
      { requireHistoricalAttach: true },
      { movementClass: "loan_payment" as const },
    ]) {
      const gate = evaluateBankTriageGate({ ...baseGate, ...disabled });
      expect(gate.automatic).toBe(false);
      expect(gate.p2pApp).toBeNull();
    }
  });

  it("extracts standing-rule ignore disposition with default reason fallback", () => {
    expect(standingRuleIgnoreOutcome(null)).toBeNull();
    expect(standingRuleIgnoreOutcome(makeFinanceRule())).toBeNull();

    const ignoreRule = makeFinanceRule({
      outcome: { domain: "finance", disposition: "ignored" },
    });
    expect(standingRuleIgnoreOutcome(ignoreRule)).toEqual({
      rule: ignoreRule,
      reason: "not_a_purchase",
    });

    const dupRule = makeFinanceRule({
      outcome: {
        domain: "finance",
        disposition: "ignored",
        dispositionReason: "duplicate_of_other_source",
      },
    });
    expect(standingRuleIgnoreOutcome(dupRule)).toEqual({
      rule: dupRule,
      reason: "duplicate_of_other_source",
    });
  });

  it("enforces requireHistoricalAttach and Tier 1 fungible settlement in resolveBankDedupRoute", () => {
    const tx1 = makeCandidate(1);
    const row = makeFungibleRow();

    const conflictOnCreate: BankDedupRoute = resolveBankDedupRoute({
      dedup: { kind: "create_new" },
      requireHistoricalAttach: true,
      fungibleRow: row,
      ownerId: row.id,
      peers: [],
    });
    expect(conflictOnCreate).toEqual({ route: "ownership_conflict" });

    // requireHistoricalAttach blocks Tier 1 fungible fallback on ambiguous sets.
    expect(
      resolveBankDedupRoute({
        dedup: { kind: "ambiguous", candidates: [tx1] },
        requireHistoricalAttach: true,
        fungibleRow: row,
        ownerId: row.id,
        peers: [],
      }),
    ).toEqual({ route: "ownership_conflict" });

    // requireHistoricalAttach blocks attach when unresolved history remains.
    expect(
      resolveBankDedupRoute({
        dedup: { kind: "attach", candidate: tx1, rule: "one_to_one_copy" },
        requireHistoricalAttach: true,
        hasUnresolvedHistory: true,
        fungibleRow: row,
        ownerId: row.id,
        peers: [],
      }),
    ).toEqual({ route: "ownership_conflict" });

    // Proven attach clearing history passes through; without requireHistoricalAttach, create_new and attach pass through.
    expect(
      resolveBankDedupRoute({
        dedup: { kind: "attach", candidate: tx1, rule: "one_to_one_copy" },
        requireHistoricalAttach: true,
        hasUnresolvedHistory: false,
        fungibleRow: row,
        ownerId: row.id,
        peers: [],
      }),
    ).toEqual({ route: "attach", candidate: tx1, rule: "one_to_one_copy" });
    expect(
      resolveBankDedupRoute({
        dedup: { kind: "create_new" },
        fungibleRow: row,
        ownerId: row.id,
        peers: [],
      }),
    ).toEqual({ route: "continue", ambiguous: null });
    expect(
      resolveBankDedupRoute({
        dedup: { kind: "attach", candidate: tx1, rule: "one_to_one_copy" },
        fungibleRow: row,
        ownerId: row.id,
        peers: [],
      }),
    ).toEqual({ route: "attach", candidate: tx1, rule: "one_to_one_copy" });

    // Without requireHistoricalAttach, Tier 1 fungible match attaches cross-snapshot twin.
    expect(
      resolveBankDedupRoute({
        dedup: { kind: "ambiguous", candidates: [tx1] },
        fungibleRow: row,
        ownerId: row.id,
        peers: [],
      }),
    ).toEqual({
      route: "attach",
      candidate: tx1,
      rule: "fungible_snapshot_match",
    });

    // When the row's own snapshot already booked every fungible candidate, clears ambiguous.
    const ownBooked = makeCandidate(2, {
      owners: [
        { source: "copilot", batchId: row.batchId, physicalImportId: null },
      ],
    });
    expect(
      resolveBankDedupRoute({
        dedup: { kind: "ambiguous", candidates: [ownBooked] },
        fungibleRow: row,
        ownerId: row.id,
        peers: [],
      }),
    ).toEqual({ route: "continue", ambiguous: null });

    // Non-fungible merchant stays ambiguous for the duplicate judge.
    const differentMerchant = makeCandidate(3, {
      merchant: "Oak Roasters",
      rawDescription: "OAK ROASTERS",
    });
    expect(
      resolveBankDedupRoute({
        dedup: { kind: "ambiguous", candidates: [tx1, differentMerchant] },
        fungibleRow: row,
        ownerId: row.id,
        peers: [],
      }),
    ).toEqual({ route: "continue", ambiguous: [tx1, differentMerchant] });

    // Verify direct exports of fungible helpers remain consistent.
    const peer: BankDedupPeer = {
      occurrenceId: uuid(499),
      source: "copilot",
      identityKind: "provider",
      reviewState: "ready",
      disposition: "open",
      statementDate: "2026-05-11",
      providerAmount: -2_450n,
      rawDescription: "HARBOR BAKERY",
      merchant: "Harbor Bakery",
      accountDescriptor: "Pine Bank Sapphire",
      batchId: row.batchId,
      transactionId: null,
      onSameAccount: true,
      deferredToProviderId: null,
    };
    const farTwin = makeCandidate(4, {
      transactionDate: "2026-05-11",
      postedDate: "2026-05-11",
    });
    expect(
      settleFungibleDuplicate({
        row,
        ownerId: row.id,
        candidates: [tx1, farTwin],
        peers: [peer],
      }),
    ).toEqual({ kind: "ask" });
    expect(closestFungibleCandidate(row, [farTwin, tx1])).toBe(tx1);
  });
});

describe("ambiguous duplicate settlement", () => {
  const row = makeFungibleRow();
  const crossSourceTx = makeCandidate(1);
  const sameSourceTx = makeCandidate(2, {
    owners: [{ source: "copilot", batchId: uuid(909), physicalImportId: null }],
  });

  it("attaches on a gate-admitted cross-source attach verdict and blocks same-source attach", () => {
    const attachVerdict: DuplicateJudgeVerdict = {
      verdict: "attach",
      targetTransactionId: crossSourceTx.id,
      confidence: 0.92,
      rationale: "Same merchant and day across exports.",
    };
    expect(findDuplicateAttachTarget(attachVerdict, [crossSourceTx])).toBe(
      crossSourceTx,
    );

    const decision: AmbiguousDuplicateDecision =
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 2_450n,
        candidates: [crossSourceTx],
        verdict: attachVerdict,
        sameAmountCountOnAccountIn30d: 4,
        bookAlways: false,
      });
    expect(decision).toEqual({
      kind: "attach",
      candidate: crossSourceTx,
      rule: "ai_duplicate_judge",
    });

    // Missing same-amount count withholds auto-attach and returns an attach suggestion.
    expect(
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 2_450n,
        candidates: [crossSourceTx],
        verdict: attachVerdict,
        bookAlways: false,
      }),
    ).toEqual({
      kind: "ask",
      suggestion: {
        actionId: `same:${crossSourceTx.id}`,
        confidence: 0.92,
        rationale: "Same merchant and day across exports.",
      },
    });

    // Same-source attach fails collision gate and returns ask with suggestion when not bookAlways.
    const sameSourceVerdict: DuplicateJudgeVerdict = {
      verdict: "attach",
      targetTransactionId: sameSourceTx.id,
      confidence: 0.99,
      rationale: "Same export source.",
    };
    const askSuggestion: BankCardSuggestion = {
      actionId: `same:${sameSourceTx.id}`,
      confidence: 0.99,
      rationale: "Same export source.",
    };
    expect(
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 2_450n,
        candidates: [sameSourceTx],
        verdict: sameSourceVerdict,
        sameAmountCountOnAccountIn30d: 1,
        bookAlways: false,
      }),
    ).toEqual({ kind: "ask", suggestion: askSuggestion });
  });

  it("auto-applies confident distinct under the spending cap and holds over-cap distinct", () => {
    const distinctVerdict: DuplicateJudgeVerdict = {
      verdict: "distinct",
      targetTransactionId: null,
      confidence: 0.95,
      rationale: "Two separate visits.",
    };
    expect(
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 2_450n,
        candidates: [crossSourceTx],
        verdict: distinctVerdict,
        bookAlways: false,
      }),
    ).toEqual({ kind: "create", existenceTier: "inferred" });

    // At or above $1,000.00 spending cap -> held with distinct suggestion.
    expect(
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 100_000n,
        candidates: [crossSourceTx],
        verdict: distinctVerdict,
        bookAlways: false,
      }),
    ).toEqual({
      kind: "ask",
      suggestion: {
        actionId: "distinct",
        confidence: 0.95,
        rationale: "Two separate visits.",
      },
    });
  });

  it("applies bookAlways cross-source fallback and inferred vs assumed existence tiers", () => {
    expect(
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 2_450n,
        candidates: [sameSourceTx, crossSourceTx],
        verdict: null,
        bookAlways: true,
      }),
    ).toEqual({
      kind: "attach",
      candidate: crossSourceTx,
      rule: "book_always_fallback",
    });

    // Same-source candidates only -> inferred (separate real charges in one source).
    expect(
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 2_450n,
        candidates: [sameSourceTx],
        verdict: null,
        bookAlways: true,
      }),
    ).toEqual({ kind: "create", existenceTier: "inferred" });

    // Unmatched unowned or cross-source candidate -> assumed existence.
    const unownedOtherMerchant = makeCandidate(3, {
      merchant: "Maple Market",
      rawDescription: "MAPLE MARKET",
      owners: [],
    });
    expect(
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 2_450n,
        candidates: [sameSourceTx, unownedOtherMerchant],
        verdict: null,
        bookAlways: true,
      }),
    ).toEqual({ kind: "create", existenceTier: "assumed" });

    // Uncertain or unknown target produces null suggestion when asking.
    expect(
      decideAmbiguousDuplicateSettlement({
        row,
        effectiveAmount: 2_450n,
        candidates: [crossSourceTx],
        verdict: {
          verdict: "attach",
          targetTransactionId: uuid(999),
          confidence: 0.9,
          rationale: "Missing target.",
        },
        bookAlways: false,
      }),
    ).toEqual({ kind: "ask", suggestion: null });
  });
});

describe("classification plans, AI triage outcomes, book-always fallback, and create fields", () => {
  it("resolves priority create plans in strict precedence: member Decision > StandingRule > P2P member > null", () => {
    const categoryCode = spendingCategoryShortcode.parse("SPC-AA22");
    const rule = makeFinanceRule({
      outcome: {
        domain: "finance",
        kind: "fee",
        spendingCategoryId: categoryCode,
      },
    });

    const basePriority = {
      record: { merchant: "Jordan Taylor" },
      observationDescription: 'Jordan Taylor "Shared groceries"',
      effectiveAmount: 5_000n,
      resolvedAccount: VENMO_ACCOUNT,
      accounts: ALL_ACCOUNTS,
      movementClass: "standard" as const,
    };

    // 1. Member Decision (latest-first) outranks StandingRule and P2P member match when sign-compatible.
    expect(
      resolvePriorityBankCreatePlan({
        ...basePriority,
        effectiveAmount: -5_000n,
        decisions: [
          makeDecision({ slot: "kind", value: "refund" }),
          makeDecision({ slot: "kind", value: "fee" }),
        ],
        rule,
      }),
    ).toEqual({
      createKind: { kind: "create", transactionKind: "refund" },
      proofTier: "member_pinned",
      kindSource: null,
      notes: null,
    });

    // Wrong-sign StandingRule (fee on negative amount) or wrong-sign Decision (refund on positive amount)
    // is skipped rather than applied.
    expect(
      resolvePriorityBankCreatePlan({
        ...basePriority,
        effectiveAmount: -5_000n,
        decisions: [],
        rule,
        record: { merchant: "Sam Outside" },
        observationDescription: 'Sam Outside "Credit"',
      }),
    ).toBeNull();
    expect(
      resolvePriorityBankCreatePlan({
        ...basePriority,
        effectiveAmount: 5_000n,
        decisions: [makeDecision({ slot: "kind", value: "refund" })],
        rule: null,
        record: { merchant: "Sam Outside" },
        observationDescription: 'Sam Outside "Charge"',
      }),
    ).toBeNull();
    expect(
      resolvePriorityBankCreatePlan({
        ...basePriority,
        effectiveAmount: -5_000n,
        decisions: [makeDecision({ slot: "kind", value: "purchase" })],
        rule: null,
        record: { merchant: "Sam Outside" },
        observationDescription: 'Sam Outside "Credit"',
      }),
    ).toBeNull();

    // 2. StandingRule outranks P2P member match, including after cleared/invalid latest kind decisions.
    for (const decisions of [
      [],
      [
        makeDecision({ slot: "kind", kind: "none" }),
        makeDecision({ slot: "kind", value: "refund" }),
      ],
      [
        makeDecision({ slot: "kind", value: "invalid_kind" }),
        makeDecision({ slot: "kind", value: "refund" }),
      ],
    ]) {
      expect(
        resolvePriorityBankCreatePlan({ ...basePriority, decisions, rule }),
      ).toEqual({
        createKind: { kind: "create", transactionKind: "fee" },
        proofTier: "inferred",
        kindSource: "standing_rule:RUL-SYN01",
        notes: null,
        spendingCategoryShortcode: categoryCode,
      });
    }

    // 3. Household member P2P match books as proven account_transfer with app merchant override.
    expect(
      resolvePriorityBankCreatePlan({
        ...basePriority,
        decisions: [],
        rule: null,
      }),
    ).toEqual({
      createKind: { kind: "create", transactionKind: "account_transfer" },
      proofTier: "proven",
      kindSource: "p2p_member_match",
      notes: "Jordan Taylor — Shared groceries",
      merchantOverride: "Venmo",
    });

    // Caller options or loan movement gate automatic P2P member matching off.
    for (const gated of [
      { kindHint: "purchase" as const },
      { allowSignKind: true },
      { movementClass: "loan_payment" as const },
    ]) {
      expect(
        resolvePriorityBankCreatePlan({
          ...basePriority,
          decisions: [],
          rule: null,
          ...gated,
        }),
      ).toBeNull();
    }

    // 4. Non-member returns null so category/history rules run.
    expect(
      resolvePriorityBankCreatePlan({
        decisions: [],
        rule: null,
        record: { merchant: "Sam Outside" },
        observationDescription: 'Sam Outside "Concert"',
        effectiveAmount: 5_000n,
        resolvedAccount: VENMO_ACCOUNT,
        accounts: ALL_ACCOUNTS,
        movementClass: "standard",
      }),
    ).toBeNull();
  });

  it("resolves category, own-account transfer, and sign-hold plans with appropriate proof tier", () => {
    const transferPlan: BankCreatePlan = resolveCategoryBankCreatePlan({
      record: { merchant: null, sourceCategory: null },
      observationDescription: "Transfer to Cedar Checking",
      effectiveAmount: 15_000n,
      movementClass: "standard",
      resolvedAccount: VENMO_ACCOUNT,
      accounts: ALL_ACCOUNTS,
      historyKind: null,
    });
    expect(transferPlan).toEqual({
      createKind: { kind: "create", transactionKind: "account_transfer" },
      proofTier: "proven",
      kindSource: null,
      notes: null,
    });

    const signHoldPlan = resolveCategoryBankCreatePlan({
      record: { merchant: "Unknown Shop", sourceCategory: null },
      observationDescription: "UNKNOWN SHOP",
      effectiveAmount: 3_000n,
      movementClass: "standard",
      resolvedAccount: CHECKING_ACCOUNT,
      accounts: ALL_ACCOUNTS,
      historyKind: null,
    });
    expect(signHoldPlan).toEqual({
      createKind: { kind: "hold", reason: "unclassified_statement_kind" },
      proofTier: "proven",
      kindSource: null,
      notes: null,
    });

    const hintedKind: BankCreateKind = decideBankCreateKind({
      explicitKind: null,
      amountMinor: 3_000n,
      sourceCategory: null,
      rawDescription: "UNKNOWN SHOP",
      merchant: "Unknown Shop",
      accountKind: "bank_account",
      movementClass: "standard",
      historyKind: null,
      transfer: null,
      options: { allowSignKind: true },
    });
    expect(hintedKind).toEqual({ kind: "create", transactionKind: "purchase" });
    expect(
      decideBankCreateKind({
        explicitKind: "fee",
        amountMinor: 3_000n,
        sourceCategory: null,
        rawDescription: "UNKNOWN SHOP",
        merchant: "Unknown Shop",
        accountKind: "bank_account",
        movementClass: "standard",
        historyKind: null,
        transfer: null,
      }),
    ).toEqual({ kind: "create", transactionKind: "fee" });

    expect(
      resolveCategoryBankCreatePlan({
        record: { merchant: "Unknown Shop", sourceCategory: null },
        observationDescription: "UNKNOWN SHOP",
        effectiveAmount: 3_000n,
        movementClass: "standard",
        resolvedAccount: CHECKING_ACCOUNT,
        accounts: ALL_ACCOUNTS,
        historyKind: null,
        options: { allowSignKind: true },
      }).proofTier,
    ).toBe("member_pinned");
  });

  it("translates P2P and statement-kind model answers into booking plans or holds", () => {
    expect(
      resolveP2pTriageOutcome({
        amountMinor: 5_000n,
        p2pApp: "Venmo",
        classification: null,
      }),
    ).toEqual({ kind: "no_answer" });

    // Person outflow keeps payment app as merchantOverride so person never becomes Vendor.
    const p2pOutflow: BankTriageOutcome = resolveP2pTriageOutcome({
      amountMinor: 5_000n,
      p2pApp: "Venmo",
      classification: {
        counterparty: "person",
        personName: "Casey Friend",
        memo: "Pizza",
        confidence: 0.94,
        rationale: "Friend split.",
      },
    });
    expect(p2pOutflow).toEqual({
      kind: "plan",
      plan: {
        createKind: { kind: "create", transactionKind: "purchase" },
        proofTier: "inferred",
        kindSource: "p2p_triage:person_settle_up_expense",
        notes: "Casey Friend — Pizza",
        merchantOverride: "Venmo",
      },
    });

    // Person inflow reversal books as reimbursement income with Venmo merchantOverride.
    expect(
      resolveP2pTriageOutcome({
        amountMinor: -5_000n,
        p2pApp: "Venmo",
        classification: {
          counterparty: "person",
          personName: "Casey Friend",
          memo: "Concert ticket",
          confidence: 0.94,
          rationale: "Reimbursement from friend.",
        },
      }),
    ).toEqual({
      kind: "plan",
      plan: {
        createKind: { kind: "create", transactionKind: "income" },
        proofTier: "inferred",
        kindSource: "p2p_triage:person_reimbursement_credit",
        notes: "Casey Friend — Concert ticket",
        merchantOverride: "Venmo",
      },
    });

    // Confident business merchant keeps its own merchant (merchantOverride: null).
    expect(
      resolveP2pTriageOutcome({
        amountMinor: 5_000n,
        p2pApp: "Venmo",
        classification: {
          counterparty: "business",
          personName: null,
          memo: null,
          confidence: 0.94,
          rationale: "Retail merchant paid via app.",
        },
      }),
    ).toEqual({
      kind: "plan",
      plan: {
        createKind: { kind: "create", transactionKind: "purchase" },
        proofTier: "inferred",
        kindSource: "p2p_triage:business_purchase",
        notes: null,
        merchantOverride: null,
      },
    });
    expect(
      resolveP2pTriageOutcome({
        amountMinor: -5_000n,
        p2pApp: "Venmo",
        classification: {
          counterparty: "business",
          personName: null,
          memo: null,
          confidence: 0.94,
          rationale: "Merchant refund via app.",
        },
      }),
    ).toEqual({
      kind: "plan",
      plan: {
        createKind: { kind: "create", transactionKind: "refund" },
        proofTier: "inferred",
        kindSource: "p2p_triage:business_purchase",
        notes: null,
        merchantOverride: null,
      },
    });

    // Low-confidence P2P answer holds with recommendation metadata.
    expect(
      resolveP2pTriageOutcome({
        amountMinor: 5_000n,
        p2pApp: "Venmo",
        classification: {
          counterparty: "business",
          personName: null,
          memo: null,
          confidence: 0.6,
          rationale: "Not certain.",
        },
      }),
    ).toMatchObject({
      kind: "hold",
      suggestedKind: "purchase",
      suggestion: { confidence: 0.6, rationale: "Not certain." },
      metadata: {
        p2pPlan: { kind: "hold_for_review", reason: "low_confidence" },
      },
    });

    // Statement-kind auto-apply respects cap unless bookAlways is enabled.
    expect(
      resolveStatementKindTriageOutcome({
        answer: null,
        effectiveAmount: 150_000n,
        bookAlways: false,
        accountShortcode: CARD_ACCOUNT.shortcode,
        direction: "outflow",
      }),
    ).toEqual({ kind: "no_answer" });

    const overCapAnswer = {
      kind: "purchase" as const,
      confidence: 0.95,
      rationale: "Large retail charge.",
      suggestedRulePattern: "  harbor hardware  ",
    };
    expect(
      resolveStatementKindTriageOutcome({
        answer: overCapAnswer,
        effectiveAmount: 150_000n,
        bookAlways: false,
        accountShortcode: CARD_ACCOUNT.shortcode,
        direction: "outflow",
      }),
    ).toEqual({
      kind: "hold",
      suggestedKind: "purchase",
      suggestion: {
        confidence: 0.95,
        rationale: "Large retail charge.",
        proposedRule: {
          label: "harbor hardware → purchase",
          match: {
            domain: "finance",
            accountId: CARD_ACCOUNT.shortcode,
            direction: "outflow",
            field: "descriptor",
            patternKind: "contains",
            pattern: "harbor hardware",
          },
          outcome: { domain: "finance", kind: "purchase" },
        },
      },
    });

    expect(
      resolveStatementKindTriageOutcome({
        answer: overCapAnswer,
        effectiveAmount: 150_000n,
        bookAlways: true,
        accountShortcode: CARD_ACCOUNT.shortcode,
        direction: "outflow",
      }),
    ).toEqual({
      kind: "plan",
      plan: {
        createKind: { kind: "create", transactionKind: "purchase" },
        proofTier: "inferred",
        kindSource: "ai_triage",
        notes: null,
      },
    });

    expect(
      resolveStatementKindTriageOutcome({
        answer: {
          kind: "uncertain",
          confidence: 0.4,
          rationale: "Ambiguous.",
          suggestedRulePattern: "ignored",
        },
        effectiveAmount: 2_000n,
        bookAlways: false,
        accountShortcode: CARD_ACCOUNT.shortcode,
        direction: "outflow",
      }),
    ).toEqual({
      kind: "hold",
      suggestedKind: null,
      suggestion: { confidence: 0.4, rationale: "Ambiguous." },
    });

    // Wrong-sign model answers (purchase/fee on negative, refund on positive) never auto-apply
    // even with high confidence and bookAlways, and never propose a wrong-sign standing rule.
    for (const bad of [
      {
        kind: "purchase" as const,
        effectiveAmount: -2_000n,
        direction: "inflow" as const,
      },
      {
        kind: "fee" as const,
        effectiveAmount: -2_000n,
        direction: "inflow" as const,
      },
      {
        kind: "refund" as const,
        effectiveAmount: 2_000n,
        direction: "outflow" as const,
      },
    ]) {
      expect(
        resolveStatementKindTriageOutcome({
          answer: {
            kind: bad.kind,
            confidence: 0.99,
            rationale: "Wrong sign guess.",
            suggestedRulePattern: "harbor",
          },
          effectiveAmount: bad.effectiveAmount,
          bookAlways: true,
          accountShortcode: CARD_ACCOUNT.shortcode,
          direction: bad.direction,
        }),
      ).toEqual({
        kind: "hold",
        suggestedKind: null,
        suggestion: { confidence: 0.99, rationale: "Wrong sign guess." },
      });
    }
  });

  it("plans book-always fallback, proof-tier weakening, and initial create fields", () => {
    expect(
      needsPriorMerchantPurchaseForFallback({
        effectiveAmount: -4_500n,
        accountKind: "credit_card",
        movementClass: "standard",
        p2pApp: null,
      }),
    ).toBe(true);
    expect(
      needsPriorMerchantPurchaseForFallback({
        effectiveAmount: 4_500n,
        accountKind: "credit_card",
        movementClass: "standard",
        p2pApp: null,
      }),
    ).toBe(false);
    expect(
      needsPriorMerchantPurchaseForFallback({
        effectiveAmount: -4_500n,
        accountKind: "bank_account",
        movementClass: "standard",
        p2pApp: null,
      }),
    ).toBe(false);
    expect(
      needsPriorMerchantPurchaseForFallback({
        effectiveAmount: -4_500n,
        accountKind: "credit_card",
        movementClass: "loan_payment",
        p2pApp: null,
      }),
    ).toBe(false);
    expect(
      needsPriorMerchantPurchaseForFallback({
        effectiveAmount: -4_500n,
        accountKind: "credit_card",
        movementClass: "standard",
        p2pApp: "Venmo",
      }),
    ).toBe(false);

    expect(
      planBookAlwaysFallback({
        p2pApp: null,
        effectiveAmount: -4_500n,
        accountKind: "credit_card",
        movementClass: "standard",
        hasPriorMerchantPurchase: true,
      }),
    ).toEqual({
      createKind: { kind: "create", transactionKind: "refund" },
      proofTier: "assumed",
      kindSource: "assumed_fallback",
      notes: null,
    });

    expect(
      planBookAlwaysFallback({
        p2pApp: "Venmo",
        effectiveAmount: 4_500n,
        accountKind: "stored_value",
        movementClass: "standard",
        hasPriorMerchantPurchase: false,
      }),
    ).toEqual({
      createKind: { kind: "create", transactionKind: "other" },
      proofTier: "assumed",
      kindSource: "assumed_fallback",
      notes: null,
      merchantOverride: "Venmo",
    });

    // Loan movement fallback never books as spending or refund.
    expect(
      planBookAlwaysFallback({
        p2pApp: null,
        effectiveAmount: 4_500n,
        accountKind: "bank_account",
        movementClass: "loan_payment",
        hasPriorMerchantPurchase: false,
      }),
    ).toEqual({
      createKind: { kind: "create", transactionKind: "other" },
      proofTier: "assumed",
      kindSource: "assumed_fallback",
      notes: null,
    });

    expect(
      assumedFallbackKind({
        p2pApp: null,
        effectiveAmount: 4_500n,
        accountKind: "other",
        loanMovement: false,
        hasPriorMerchantPurchase: false,
      }),
    ).toBe("other");
    expect(
      assumedFallbackKind({
        p2pApp: null,
        effectiveAmount: -4_500n,
        accountKind: "credit_card",
        loanMovement: true,
        hasPriorMerchantPurchase: true,
      }),
    ).toBe("other");
    expect(
      assumedFallbackKind({
        p2pApp: null,
        effectiveAmount: 4_500n,
        accountKind: "credit_card",
        loanMovement: false,
        hasPriorMerchantPurchase: false,
      }),
    ).toBe("purchase");
    expect(
      assumedFallbackKind({
        p2pApp: null,
        effectiveAmount: -4_500n,
        accountKind: "credit_card",
        loanMovement: false,
        hasPriorMerchantPurchase: false,
      }),
    ).toBe("other");

    expect(weakerProofTier("member_pinned", "inferred")).toBe("inferred");
    expect(weakerProofTier("assumed", "proven")).toBe("assumed");
    expect(weakerProofTier("proven", "proven")).toBe("proven");

    expect(
      resolveBankCreateFields({
        dateKind: "posted",
        statementDate: "2026-05-12",
        providerStatus: null,
        merchant: "Sam Friend",
        merchantOverride: "Venmo",
        observationDescription: "",
        sourceCategory: null,
      }),
    ).toEqual({
      status: "observed",
      transactionDate: null,
      postedDate: "2026-05-12",
      merchant: "Venmo",
      rawDescription: null,
      sourceCategory: null,
    });

    expect(
      resolveBankCreateFields({
        dateKind: "transaction",
        statementDate: "2026-05-10",
        providerStatus: "pending",
        merchant: "Harbor Bakery",
        merchantOverride: null,
        observationDescription: "HARBOR BAKERY",
        sourceCategory: "Dining",
      }),
    ).toEqual({
      status: "pending",
      transactionDate: "2026-05-10",
      postedDate: null,
      merchant: "Harbor Bakery",
      rawDescription: "HARBOR BAKERY",
      sourceCategory: "Dining",
    });
  });
});
