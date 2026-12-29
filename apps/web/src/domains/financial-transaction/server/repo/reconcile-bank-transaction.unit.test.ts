import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import {
  computeObservationAliasKey,
  evaluateBankDedup,
  evaluateBankRecordCurrentGuard,
  resolveDeterministicBankAccount,
  validateTwinTransactionMerge,
  type BankAccountCandidate,
  type BankDedupCandidate,
  type BankDedupInput,
  type BankDedupPeer,
} from "~/domains/financial-transaction/server/policy/bank-identity";
import type { Database } from "~/server/db/database";

import {
  assumedBookingSignal,
  assumedFallbackKind,
  assumedSignalDescriptor,
  bankPurchaseReconcileNeeded,
  buildBankReconcilePageCache,
  closestFungibleCandidate,
  collectBankReconcileAiPrompts,
  decideBankCreateKind,
  dismissOpenNeedsYou,
  merchantHistoryKind,
  p2pRowHasCounterpartyAndMemo,
  pageCacheAcceptingOwners,
  pageCacheCandidates,
  pageCacheNearby,
  settleAmbiguousDuplicate,
  settleFungibleDuplicate,
  syncPageCacheAttached,
  syncPageCacheCreated,
  syncPageCacheRecord,
  type FungibleDuplicateRow,
} from "./reconcile-bank-transaction";

const ACCOUNT_A: BankAccountCandidate = {
  id: "00000000-0000-4000-8000-000000000101",
  shortcode: "ACC-AAA01",
  name: "Pine Bank Sapphire",
  identity: { kind: "credit_card", network: "visa" },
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
  institutions: ["Pine Bank"],
};

const ACCOUNT_B: BankAccountCandidate = {
  id: "00000000-0000-4000-8000-000000000102",
  shortcode: "ACC-BBB02",
  name: "Cedar Credit Gold",
  identity: { kind: "credit_card", network: "amex" },
  cardNumbers: [
    {
      last4: "8812",
      kind: "physical_card",
      validFrom: "2024-01-01",
      validTo: null,
      note: null,
    },
  ],
  sourceAliases: [
    {
      source: "copilot",
      alias: "Cedar Gold 8812",
      externalAccountId: null,
    },
  ],
  institutions: ["Cedar Credit"],
};

describe("evaluateBankRecordCurrentGuard", () => {
  const baseRecord = {
    id: "00000000-0000-4000-8000-000000000201",
    eventId: "00000000-0000-4000-8000-000000000201",
    deletedAt: null,
    disposition: "open",
    withdrawnAt: null,
    retiredAt: null,
    supersededByEventId: null,
  };
  const baseOwner = {
    id: "00000000-0000-4000-8000-000000000201",
    currentObservationId: "00000000-0000-4000-8000-000000000201",
    disposition: "open",
    withdrawnAt: null,
    retiredAt: null,
    supersededByEventId: null,
  };

  it("allows a live, open, current observation row", () => {
    expect(
      evaluateBankRecordCurrentGuard({
        record: baseRecord,
        owner: baseOwner,
        effectiveCurrentObservationId: baseRecord.id,
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: true });
  });

  it("allows a revised non-anchor observation when it is the event's currentObservationId", () => {
    const revisedId = "00000000-0000-4000-8000-000000000202";
    expect(
      evaluateBankRecordCurrentGuard({
        record: { ...baseRecord, id: revisedId },
        owner: { ...baseOwner, currentObservationId: revisedId },
        effectiveCurrentObservationId: revisedId,
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: true });
  });

  it("skips when record is missing, deleted, withdrawn, retired, superseded, or ignored", () => {
    expect(
      evaluateBankRecordCurrentGuard({
        record: null,
        owner: baseOwner,
        effectiveCurrentObservationId: baseRecord.id,
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: false, reason: "missing_record" });

    expect(
      evaluateBankRecordCurrentGuard({
        record: { ...baseRecord, deletedAt: new Date("2026-01-01T00:00:00Z") },
        owner: baseOwner,
        effectiveCurrentObservationId: baseRecord.id,
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: false, reason: "deleted" });

    expect(
      evaluateBankRecordCurrentGuard({
        record: baseRecord,
        owner: { ...baseOwner, withdrawnAt: new Date("2026-01-02T00:00:00Z") },
        effectiveCurrentObservationId: baseRecord.id,
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: false, reason: "withdrawn" });

    expect(
      evaluateBankRecordCurrentGuard({
        record: baseRecord,
        owner: { ...baseOwner, retiredAt: new Date("2026-01-02T00:00:00Z") },
        effectiveCurrentObservationId: baseRecord.id,
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: false, reason: "retired" });

    expect(
      evaluateBankRecordCurrentGuard({
        record: baseRecord,
        owner: {
          ...baseOwner,
          supersededByEventId: "00000000-0000-4000-8000-000000000299",
        },
        effectiveCurrentObservationId: baseRecord.id,
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: false, reason: "superseded" });

    expect(
      evaluateBankRecordCurrentGuard({
        record: baseRecord,
        owner: baseOwner,
        effectiveCurrentObservationId: baseRecord.id,
        effectiveDisposition: "ignored",
      }),
    ).toEqual({ current: false, reason: "not_open" });
  });

  it("skips non-current rows (null currentObservationId or superseded by newer observation)", () => {
    expect(
      evaluateBankRecordCurrentGuard({
        record: baseRecord,
        owner: { ...baseOwner, currentObservationId: null },
        effectiveCurrentObservationId: null,
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: false, reason: "not_current_observation" });

    expect(
      evaluateBankRecordCurrentGuard({
        record: baseRecord,
        owner: {
          ...baseOwner,
          currentObservationId: "00000000-0000-4000-8000-000000000202",
        },
        effectiveCurrentObservationId: "00000000-0000-4000-8000-000000000202",
        effectiveDisposition: "open",
      }),
    ).toEqual({ current: false, reason: "not_current_observation" });
  });
});

describe("resolveDeterministicBankAccount and computeObservationAliasKey", () => {
  const accounts = [ACCOUNT_A, ACCOUNT_B];

  it("prefers explicit Decision over existing transaction and source aliases", () => {
    const result = resolveDeterministicBankAccount({
      decidedAccountIdOrCode: ACCOUNT_B.shortcode,
      decisionCleared: false,
      existingTransactionAccountId: ACCOUNT_A.id,
      ownerAccountId: ACCOUNT_A.id,
      statementRow: {
        source: "monarch",
        descriptor: "Pine Bank Sapphire (...4421)",
        providerAccountId: "ext-pine-4421",
        date: "2026-03-10",
      },
      accounts,
    });
    expect(result).toEqual({
      kind: "resolved",
      account: ACCOUNT_B,
      source: "decision",
    });
  });

  it("resolves via existing FinancialTransaction.accountId before alias fallback", () => {
    const result = resolveDeterministicBankAccount({
      decidedAccountIdOrCode: null,
      decisionCleared: false,
      existingTransactionAccountId: ACCOUNT_B.id,
      ownerAccountId: null,
      statementRow: {
        source: "monarch",
        descriptor: "Unrelated Label",
        providerAccountId: null,
        date: "2026-03-10",
      },
      accounts,
    });
    expect(result).toEqual({
      kind: "resolved",
      account: ACCOUNT_B,
      source: "existing_transaction",
    });
  });

  it("resolves via FinancialAccount.sourceAliases and card last-4s", () => {
    const byAlias = resolveDeterministicBankAccount({
      decidedAccountIdOrCode: null,
      decisionCleared: false,
      existingTransactionAccountId: null,
      ownerAccountId: null,
      statementRow: {
        source: "monarch",
        descriptor: "Renamed Label",
        providerAccountId: "ext-pine-4421",
        date: "2026-03-10",
      },
      accounts,
    });
    expect(byAlias).toEqual({
      kind: "resolved",
      account: ACCOUNT_A,
      source: "account_alias",
    });

    const byLast4 = resolveDeterministicBankAccount({
      decidedAccountIdOrCode: null,
      decisionCleared: false,
      existingTransactionAccountId: null,
      ownerAccountId: null,
      statementRow: {
        source: "mint",
        descriptor: "Pine Bank Visa 4421",
        providerAccountId: null,
        date: "2026-03-10",
      },
      accounts,
    });
    expect(byLast4).toEqual({
      kind: "resolved",
      account: ACCOUNT_A,
      source: "card_last_four",
    });
  });

  it("returns unmapped only when genuinely unknown and computes deterministic alias keys", () => {
    const row = {
      source: "monarch",
      descriptor: "Brand New Checking 9012",
      providerAccountId: "ext-new-9012",
      date: "2026-03-10",
    };
    const result = resolveDeterministicBankAccount({
      decidedAccountIdOrCode: null,
      decisionCleared: false,
      existingTransactionAccountId: null,
      ownerAccountId: null,
      statementRow: row,
      accounts,
    });
    expect(result).toEqual({ kind: "unmapped", ambiguousCandidates: [] });
    expect(computeObservationAliasKey(row)).toBe(
      JSON.stringify(["external", "monarch", "ext-new-9012"]),
    );
    expect(
      computeObservationAliasKey({
        source: "monarch",
        descriptor: "  Brand New Checking 9012  ",
        providerAccountId: null,
      }),
    ).toBe(
      JSON.stringify(["descriptor", "monarch", "brand new checking 9012"]),
    );
  });
});

describe("evaluateBankDedup", () => {
  const tx1: BankDedupCandidate = {
    id: "00000000-0000-4000-8000-000000000301",
    shortcode: "TXN-AAA01",
    accountId: ACCOUNT_A.id,
    amount: 2450n,
    status: "posted",
    postedDate: "2026-03-10",
    transactionDate: "2026-03-09",
    rawDescription: "PINECONE COFFEE #12",
    merchant: "Pinecone Coffee",
    owners: [],
  };
  const tx2: BankDedupCandidate = {
    id: "00000000-0000-4000-8000-000000000302",
    shortcode: "TXN-BBB02",
    accountId: ACCOUNT_A.id,
    amount: 2450n,
    status: "posted",
    postedDate: "2026-03-10",
    transactionDate: "2026-03-10",
    rawDescription: "OAK BAKERY",
    merchant: "Oak Bakery",
    owners: [],
  };

  const baseInput = (): BankDedupInput => ({
    owner: {
      id: "00000000-0000-4000-8000-000000000401",
      source: "copilot",
      identityKind: "provider",
      reviewState: "ready",
      disposition: "open",
    },
    observation: {
      statementDate: "2026-03-10",
      providerAmount: -2450n,
      rawDescription: "PINECONE COFFEE #12",
      merchant: "Pinecone Coffee",
      accountDescriptor: "Pine Bank Sapphire 4421",
      batchId: "00000000-0000-4000-8000-000000000501",
      physicalImportId: null,
    },
    candidates: [tx1],
    peers: [],
    sameSourceTargetIds: new Set(),
    independentTargetIds: new Set(),
    acceptedCandidateIds: new Set(),
    historicalTargetIds: new Set(),
    legacyProviderPartner: null,
    sameDecisionTxIds: new Set(),
    distinctDecisionTxIds: new Set(),
  });

  it("auto-attaches proven 1:1 cross-source copy", () => {
    const monarchPeer: BankDedupPeer = {
      occurrenceId: "00000000-0000-4000-8000-000000000402",
      source: "monarch",
      identityKind: "provider",
      reviewState: "ready",
      disposition: "open",
      statementDate: "2026-03-10",
      providerAmount: -2450n,
      rawDescription: "PINECONE COFFEE #12",
      merchant: "Pinecone Coffee",
      accountDescriptor: "Pine Bank Sapphire (...4421)",
      batchId: "00000000-0000-4000-8000-000000000502",
      transactionId: tx1.id,
      onSameAccount: true,
      deferredToProviderId: null,
    };
    const input = baseInput();
    input.peers = [monarchPeer];
    input.acceptedCandidateIds = new Set([tx1.id]);

    expect(evaluateBankDedup(input)).toEqual({
      kind: "attach",
      candidate: tx1,
      rule: "one_to_one_copy",
    });
  });

  it("auto-attaches #2809 legacy/positioned upgrade to provider partner", () => {
    const input = baseInput();
    input.owner.source = "monarch";
    input.owner.identityKind = "legacy";
    input.acceptedCandidateIds = new Set([tx1.id]);
    input.sameSourceTargetIds = new Set([tx1.id]);
    input.legacyProviderPartner = {
      occurrenceId: "00000000-0000-4000-8000-000000000409",
      transactionId: tx1.id,
    };

    expect(evaluateBankDedup(input)).toEqual({
      kind: "attach",
      candidate: tx1,
      rule: "legacy_provider_upgrade",
    });
  });

  it("auto-attaches renamed-account same-source positional re-export", () => {
    const input = baseInput();
    input.owner.source = "monarch";
    input.owner.identityKind = "positioned";
    input.acceptedCandidateIds = new Set([tx1.id]);
    input.sameSourceTargetIds = new Set([tx1.id]);
    input.peers = [
      {
        occurrenceId: "00000000-0000-4000-8000-000000000403",
        source: "monarch",
        identityKind: "positioned",
        reviewState: "ready",
        disposition: "open",
        statementDate: "2026-03-10",
        providerAmount: -2450n,
        rawDescription: "PINECONE COFFEE #12",
        merchant: "Pinecone Coffee",
        accountDescriptor: "Old Card Name (...4421)",
        batchId: "00000000-0000-4000-8000-000000000503",
        transactionId: tx1.id,
        onSameAccount: true,
        deferredToProviderId: null,
      },
    ];

    expect(evaluateBankDedup(input)).toEqual({
      kind: "attach",
      candidate: tx1,
      rule: "renamed_account_reexport",
    });
  });

  it("auto-attaches exact unowned manual twin matching date and descriptor", () => {
    const input = baseInput();
    expect(evaluateBankDedup(input)).toEqual({
      kind: "attach",
      candidate: tx1,
      rule: "exact_twin",
    });
  });

  it("returns ambiguous on multi-candidate overlap instead of auto-attaching", () => {
    const input = baseInput();
    input.candidates = [tx1, tx2];
    input.observation.rawDescription = "UNKNOWN MERCHANT";
    input.observation.merchant = null;

    expect(evaluateBankDedup(input)).toEqual({
      kind: "ambiguous",
      candidates: [tx1, tx2],
    });
  });

  it("creates new when candidates are independent or explicitly distinct", () => {
    const input = baseInput();
    input.independentTargetIds = new Set([tx1.id]);
    expect(evaluateBankDedup(input)).toEqual({ kind: "create_new" });

    const distinctInput = baseInput();
    distinctInput.distinctDecisionTxIds = new Set([tx1.id]);
    expect(evaluateBankDedup(distinctInput)).toEqual({ kind: "create_new" });
  });

  describe("sole statement copy", () => {
    const BATCH_CSV = "00000000-0000-4000-8000-000000000511";
    const BATCH_API = "00000000-0000-4000-8000-000000000512";
    const BATCH_OTHER = "00000000-0000-4000-8000-000000000513";

    const peer = (overrides: Partial<BankDedupPeer>): BankDedupPeer => ({
      occurrenceId: "00000000-0000-4000-8000-000000000420",
      source: "monarch",
      identityKind: "provider",
      reviewState: "ready",
      disposition: "open",
      statementDate: "2026-03-10",
      providerAmount: -2450n,
      rawDescription: "PINECONE COFFEE #12",
      merchant: "Pinecone Coffee",
      accountDescriptor: "Pine Bank Sapphire 4421",
      batchId: BATCH_API,
      transactionId: null,
      onSameAccount: true,
      deferredToProviderId: null,
      ...overrides,
    });

    /** A CSV row whose API twin (its strict v1 partner) is still unbooked. */
    const csvWithUnbookedApiTwin = (): BankDedupInput => {
      const input = baseInput();
      input.owner.source = "monarch";
      input.owner.identityKind = "legacy";
      input.observation.batchId = BATCH_CSV;
      const apiTwin = peer({});
      input.peers = [apiTwin];
      input.legacyProviderPartner = {
        occurrenceId: apiTwin.occurrenceId,
        transactionId: null,
      };
      return input;
    };

    it("attaches an unowned transaction its CSV and API twins both copy", () => {
      expect(evaluateBankDedup(csvWithUnbookedApiTwin())).toEqual({
        kind: "attach",
        candidate: tx1,
        rule: "unowned_copy",
      });
    });

    it("attaches an unowned transaction when each other export holds one copy", () => {
      const input = baseInput();
      input.owner.source = "copilot";
      input.owner.identityKind = "legacy";
      input.peers = [
        peer({ statementDate: "2026-03-11" }),
        peer({
          occurrenceId: "00000000-0000-4000-8000-000000000421",
          source: "apple-card",
          identityKind: "positioned",
          statementDate: "2026-03-11",
          rawDescription: "PINECONE COFFEE 12 SEATTLE WA",
          merchant: null,
          batchId: BATCH_OTHER,
        }),
      ];

      expect(evaluateBankDedup(input)).toEqual({
        kind: "attach",
        candidate: tx1,
        rule: "unowned_copy",
      });
    });

    it("attaches an API row to its CSV re-export from another import", () => {
      const booked: BankDedupCandidate = {
        ...tx1,
        owners: [
          {
            source: "monarch",
            batchId: BATCH_CSV,
            physicalImportId: null,
          },
        ],
      };
      const input = baseInput();
      input.owner.source = "monarch";
      input.owner.identityKind = "provider";
      input.observation.batchId = BATCH_API;
      input.candidates = [booked];
      input.sameSourceTargetIds = new Set([tx1.id]);
      input.acceptedCandidateIds = new Set([tx1.id]);
      input.peers = [
        peer({
          identityKind: "legacy",
          batchId: BATCH_CSV,
          transactionId: tx1.id,
        }),
      ];

      expect(evaluateBankDedup(input)).toEqual({
        kind: "attach",
        candidate: booked,
        rule: "same_source_reexport",
      });
    });

    it("attaches a cross-source copy past an unrelated charge booked elsewhere", () => {
      const booked: BankDedupCandidate = {
        ...tx1,
        owners: [
          {
            source: "apple-card",
            batchId: BATCH_CSV,
            physicalImportId: null,
          },
          {
            source: "apple-card",
            batchId: BATCH_OTHER,
            physicalImportId: null,
          },
        ],
      };
      const input = baseInput();
      input.owner.source = "monarch";
      input.owner.identityKind = "provider";
      input.observation.batchId = BATCH_API;
      input.candidates = [booked];
      input.acceptedCandidateIds = new Set([tx1.id]);
      input.peers = [
        peer({
          occurrenceId: "00000000-0000-4000-8000-000000000422",
          source: "apple-card",
          identityKind: "positioned",
          batchId: BATCH_CSV,
          transactionId: tx1.id,
        }),
        peer({
          occurrenceId: "00000000-0000-4000-8000-000000000423",
          source: "apple-card",
          identityKind: "positioned",
          batchId: BATCH_OTHER,
          transactionId: tx1.id,
        }),
        peer({
          occurrenceId: "00000000-0000-4000-8000-000000000424",
          statementDate: "2026-03-08",
          rawDescription: "CEDAR STREAMING",
          merchant: "Cedar Streaming",
          transactionId: "00000000-0000-4000-8000-000000000399",
        }),
      ];

      expect(evaluateBankDedup(input)).toEqual({
        kind: "attach",
        candidate: booked,
        rule: "one_to_one_copy",
      });
    });

    it("never collapses two same-amount charges from one import", () => {
      const booked: BankDedupCandidate = {
        ...tx1,
        owners: [
          {
            source: "copilot",
            batchId: BATCH_CSV,
            physicalImportId: null,
          },
        ],
      };
      const sameBatch = baseInput();
      sameBatch.owner.identityKind = "legacy";
      sameBatch.observation.batchId = BATCH_CSV;
      sameBatch.candidates = [booked];
      sameBatch.sameSourceTargetIds = new Set([tx1.id]);
      sameBatch.acceptedCandidateIds = new Set([tx1.id]);
      expect(evaluateBankDedup(sameBatch)).toEqual({
        kind: "ambiguous",
        candidates: [booked],
      });

      const sameFile = baseInput();
      sameFile.owner.identityKind = "positioned";
      sameFile.observation.batchId = BATCH_OTHER;
      sameFile.observation.physicalImportId = "file-1";
      sameFile.candidates = [
        {
          ...booked,
          owners: [{ ...booked.owners[0]!, physicalImportId: "file-1" }],
        },
      ];
      sameFile.sameSourceTargetIds = new Set([tx1.id]);
      expect(evaluateBankDedup(sameFile).kind).toBe("ambiguous");

      const repeatedPurchase = baseInput();
      repeatedPurchase.owner.identityKind = "legacy";
      repeatedPurchase.peers = [
        peer({
          source: "copilot",
          identityKind: "legacy",
          batchId: repeatedPurchase.observation.batchId,
        }),
      ];
      expect(evaluateBankDedup(repeatedPurchase).kind).toBe("ambiguous");
    });

    it("keeps two candidate transactions ambiguous", () => {
      const input = csvWithUnbookedApiTwin();
      const twin = { ...tx2, rawDescription: tx1.rawDescription };
      input.candidates = [tx1, twin];

      expect(evaluateBankDedup(input)).toEqual({
        kind: "ambiguous",
        candidates: [tx1, twin],
      });
    });

    it("keeps a candidate naming another merchant ambiguous", () => {
      const input = csvWithUnbookedApiTwin();
      const other = { ...tx1, rawDescription: "OAK BAKERY", merchant: "Oak" };
      input.candidates = [other];

      expect(evaluateBankDedup(input)).toEqual({
        kind: "ambiguous",
        candidates: [other],
      });
    });

    it("keeps a copy ambiguous when its API twin booked another transaction", () => {
      const input = csvWithUnbookedApiTwin();
      input.legacyProviderPartner = {
        occurrenceId: input.peers[0]!.occurrenceId,
        transactionId: "00000000-0000-4000-8000-000000000399",
      };

      expect(evaluateBankDedup(input).kind).toBe("ambiguous");
    });

    it("keeps two copies from one other export ambiguous", () => {
      const input = baseInput();
      input.owner.source = "copilot";
      input.owner.identityKind = "legacy";
      input.peers = [
        peer({}),
        peer({ occurrenceId: "00000000-0000-4000-8000-000000000425" }),
      ];

      expect(evaluateBankDedup(input).kind).toBe("ambiguous");
    });

    it("honors an explicit distinct decision", () => {
      const input = csvWithUnbookedApiTwin();
      input.distinctDecisionTxIds = new Set([tx1.id]);

      expect(evaluateBankDedup(input)).toEqual({ kind: "create_new" });
    });
  });
});

describe("validateTwinTransactionMerge (#2655)", () => {
  const keeper = {
    id: "00000000-0000-4000-8000-000000000601",
    accountId: ACCOUNT_A.id,
    amount: 5500n,
    kind: "purchase",
    ledgerTransferId: null,
    deletedAt: null,
  };
  const loser = {
    id: "00000000-0000-4000-8000-000000000602",
    accountId: ACCOUNT_A.id,
    amount: 5500n,
    kind: "purchase",
    ledgerTransferId: null,
    deletedAt: null,
  };

  it("allows valid twin merge when at most one side holds allocations", () => {
    expect(
      validateTwinTransactionMerge({
        keeper,
        loser,
        keeperAllocationCount: 0,
        loserAllocationCount: 1,
      }),
    ).toEqual({ ok: true });
  });

  it("rejects self-merge, transfer links, mismatched amounts, and dual allocations", () => {
    expect(
      validateTwinTransactionMerge({
        keeper,
        loser: keeper,
        keeperAllocationCount: 0,
        loserAllocationCount: 0,
      }),
    ).toMatchObject({ ok: false, code: "MERGE_SELF_REFERENCE" });

    expect(
      validateTwinTransactionMerge({
        keeper,
        loser: {
          ...loser,
          ledgerTransferId: "00000000-0000-4000-8000-000000000701",
        },
        keeperAllocationCount: 0,
        loserAllocationCount: 0,
      }),
    ).toMatchObject({ ok: false, code: "CONSTRAINT_VIOLATION" });

    expect(
      validateTwinTransactionMerge({
        keeper,
        loser: { ...loser, amount: 5501n },
        keeperAllocationCount: 0,
        loserAllocationCount: 0,
      }),
    ).toMatchObject({ ok: false, code: "CONSTRAINT_VIOLATION" });

    expect(
      validateTwinTransactionMerge({
        keeper,
        loser,
        keeperAllocationCount: 1,
        loserAllocationCount: 1,
      }),
    ).toMatchObject({ ok: false, code: "CONSTRAINT_VIOLATION" });
  });
});

describe("decideBankCreateKind (#4870)", () => {
  const base: Parameters<typeof decideBankCreateKind>[0] = {
    explicitKind: null,
    amountMinor: 185_000n,
    sourceCategory: null,
    rawDescription: "SYNTHETIC LENDER AUTOPAY",
    merchant: "Synthetic Lender",
    accountKind: "bank_account",
    movementClass: "standard",
    historyKind: null,
    transfer: null,
  };

  it.each([
    ["PAYMENT", "Loan Repayment"],
    ["PAYMENT", null],
  ])(
    "books a loan statement's %s entry (%s) as an account transfer",
    (rawDescription, sourceCategory) => {
      expect(
        decideBankCreateKind({
          ...base,
          accountKind: "loan",
          movementClass: "loan_payment",
          amountMinor: -185_000n,
          rawDescription,
          sourceCategory,
          merchant: null,
        }),
      ).toEqual({ kind: "create", transactionKind: "account_transfer" });
    },
  );

  it("books a checking mortgage autopay as an account transfer, not spending", () => {
    expect(
      decideBankCreateKind({
        ...base,
        sourceCategory: "Mortgage",
        historyKind: "purchase",
      }),
    ).toEqual({ kind: "create", transactionKind: "account_transfer" });
  });

  it.each([
    ["escrow_interest", -312n, "interest"],
    ["escrow_refund", -22_000n, "adjustment"],
    ["escrow_disbursement", 240_000n, "purchase"],
  ] as const)(
    "books a loan's %s movement as %s",
    (movementClass, amountMinor, transactionKind) => {
      expect(
        decideBankCreateKind({
          ...base,
          accountKind: "loan",
          movementClass,
          amountMinor,
          merchant: null,
        }),
      ).toEqual({ kind: "create", transactionKind });
    },
  );

  it.each([
    ["Cash & ATM", 40_000n],
    ["Mortgage & Rent", 185_000n],
    [null, 2_500n],
    [null, -2_500n],
  ])(
    "holds a sign-only %s row at %d for review instead of booking it",
    (sourceCategory, amountMinor) => {
      expect(
        decideBankCreateKind({ ...base, sourceCategory, amountMinor }),
      ).toEqual({ kind: "hold", reason: "unclassified_statement_kind" });
    },
  );

  it("holds an unclassified loan movement even when merchant history says purchase", () => {
    expect(
      decideBankCreateKind({
        ...base,
        accountKind: "loan",
        movementClass: "loan_unknown",
        sourceCategory: "Groceries",
        historyKind: "purchase",
      }),
    ).toEqual({ kind: "hold", reason: "unclassified_statement_kind" });
  });

  it("books a sign-only row when a member chose its kind or allowed it", () => {
    const ambiguous = { ...base, sourceCategory: "Cash & ATM" };
    expect(
      decideBankCreateKind({ ...ambiguous, explicitKind: "account_transfer" }),
    ).toEqual({ kind: "create", transactionKind: "account_transfer" });
    expect(
      decideBankCreateKind({
        ...ambiguous,
        options: { kindHint: "purchase" },
      }),
    ).toEqual({ kind: "create", transactionKind: "purchase" });
    expect(
      decideBankCreateKind({
        ...ambiguous,
        options: { allowSignKind: true },
      }),
    ).toEqual({ kind: "create", transactionKind: "purchase" });
  });

  it("still books a categorized card purchase", () => {
    expect(
      decideBankCreateKind({
        ...base,
        accountKind: "credit_card",
        sourceCategory: "Groceries",
        amountMinor: 4_210n,
      }),
    ).toEqual({ kind: "create", transactionKind: "purchase" });
  });
});

describe("bankPurchaseReconcileNeeded", () => {
  const open = {
    kind: "purchase" as const,
    status: "posted",
    ledgerTransferId: null,
    amount: 4_210n,
    hasAllocation: false,
    hasBookedExpense: false,
    hasOpenQuestion: false,
  };

  it("runs for an unallocated, unbooked spending transaction", () => {
    expect(bankPurchaseReconcileNeeded(open)).toBe(true);
  });

  it("skips the purchase reconciler's no-op exits", () => {
    for (const over of [
      { kind: "credit_card_payment" as const },
      { kind: "income" as const },
      { status: "void" },
      { status: "expected" },
      { ledgerTransferId: "00000000-0000-4000-8000-000000000301" },
      { amount: 0n },
      { hasBookedExpense: true },
      { hasAllocation: true },
    ])
      expect(bankPurchaseReconcileNeeded({ ...open, ...over })).toBe(false);
  });

  it("still runs for an allocated transaction an open question names", () => {
    expect(
      bankPurchaseReconcileNeeded({
        ...open,
        hasAllocation: true,
        hasOpenQuestion: true,
      }),
    ).toBe(true);
  });
});

describe("evaluateBankDedup deterministic upgrades", () => {
  const tap = (suffix: string): BankDedupCandidate => ({
    id: `00000000-0000-4000-8000-0000000006${suffix}`,
    shortcode: `TXN-TAP${suffix}`,
    accountId: ACCOUNT_A.id,
    amount: 290n,
    status: "posted",
    postedDate: "2026-03-04",
    transactionDate: "2026-03-04",
    rawDescription: "METRO TRANSIT TAP",
    merchant: "Metro Transit",
    owners: [{ source: "monarch", batchId: null, physicalImportId: null }],
  });
  const peer = (
    suffix: string,
    source: string,
    transactionId: string | null,
  ): BankDedupPeer => ({
    occurrenceId: `00000000-0000-4000-8000-0000000007${suffix}`,
    source,
    identityKind: "provider",
    reviewState: "ready",
    disposition: "open",
    statementDate: "2026-03-04",
    providerAmount: -290n,
    rawDescription: "METRO TRANSIT TAP",
    merchant: "Metro Transit",
    accountDescriptor: "Pine Bank Sapphire 4421",
    batchId: "00000000-0000-4000-8000-000000000502",
    transactionId,
    onSameAccount: true,
    deferredToProviderId: null,
  });
  const tapInput = (
    candidates: BankDedupCandidate[],
    peers: BankDedupPeer[],
  ): BankDedupInput => ({
    owner: {
      id: "00000000-0000-4000-8000-000000000701",
      source: "copilot",
      identityKind: "provider",
      reviewState: "ready",
      disposition: "open",
    },
    observation: {
      statementDate: "2026-03-04",
      providerAmount: -290n,
      rawDescription: "METRO TRANSIT TAP",
      merchant: "Metro Transit",
      accountDescriptor: "Pine Bank Sapphire 4421",
      batchId: "00000000-0000-4000-8000-000000000501",
      physicalImportId: null,
    },
    candidates,
    peers,
    sameSourceTargetIds: new Set(),
    independentTargetIds: new Set(),
    acceptedCandidateIds: new Set(candidates.map((c) => c.id)),
    historicalTargetIds: new Set(),
    legacyProviderPartner: null,
    sameDecisionTxIds: new Set(),
    distinctDecisionTxIds: new Set(),
  });

  it("pairs two same-day taps 1:1 with another export's two booked taps", () => {
    const [first, second] = [tap("01"), tap("02")];
    expect(
      evaluateBankDedup(
        tapInput(
          [first, second],
          [
            peer("02", "copilot", null),
            peer("11", "monarch", first.id),
            peer("12", "monarch", second.id),
          ],
        ),
      ),
    ).toEqual({ kind: "attach", candidate: first, rule: "bipartite_copy" });
  });

  it("still asks when the exports list different tap counts", () => {
    const taps = [tap("01"), tap("02"), tap("03")];
    expect(
      evaluateBankDedup(
        tapInput(taps, [
          peer("02", "copilot", null),
          peer("11", "monarch", taps[0]!.id),
          peer("12", "monarch", taps[1]!.id),
          peer("13", "monarch", taps[2]!.id),
        ]),
      ),
    ).toMatchObject({ kind: "ambiguous" });
  });

  it("pairs N identical same-day rows across overlapping same-source CSV exports in order", () => {
    const fileA = "00000000-0000-4000-8000-00000000a001";
    const fileB = "00000000-0000-4000-8000-00000000b002";
    const batchA = "00000000-0000-4000-8000-00000000a101";
    const batchB = "00000000-0000-4000-8000-00000000b102";
    const tx = (suffix: string): BankDedupCandidate => ({
      ...tap(suffix),
      owners: [
        {
          source: "copilot",
          identityKind: "positioned",
          batchId: batchA,
          physicalImportId: fileA,
        },
      ],
    });
    const [tx1, tx2, tx3] = [tx("01"), tx("02"), tx("03")];
    const csvPeer = (
      suffix: string,
      batchId: string,
      physicalImportId: string,
      transactionId: string | null,
    ): BankDedupPeer => ({
      ...peer(suffix, "copilot", transactionId),
      identityKind: "positioned",
      batchId,
      physicalImportId,
    });
    const input = tapInput(
      [tx1, tx2, tx3],
      [
        csvPeer("02", batchB, fileB, null),
        csvPeer("03", batchB, fileB, null),
        csvPeer("11", batchA, fileA, tx1.id),
        csvPeer("12", batchA, fileA, tx2.id),
        csvPeer("13", batchA, fileA, tx3.id),
      ],
    );
    input.owner = { ...input.owner, identityKind: "positioned" };
    input.observation = {
      ...input.observation,
      batchId: batchB,
      physicalImportId: fileB,
    };
    input.sameSourceTargetIds = new Set([tx1.id, tx2.id, tx3.id]);

    expect(evaluateBankDedup(input)).toEqual({
      kind: "attach",
      candidate: tx1,
      rule: "bipartite_copy",
    });

    // Once the first row of file B attaches to tx1, the second pairs to tx2.
    const secondInput: BankDedupInput = {
      ...input,
      owner: {
        ...input.owner,
        id: "00000000-0000-4000-8000-000000000702",
      },
      peers: [
        csvPeer("01", batchB, fileB, tx1.id),
        csvPeer("03", batchB, fileB, null),
        csvPeer("11", batchA, fileA, tx1.id),
        csvPeer("12", batchA, fileA, tx2.id),
        csvPeer("13", batchA, fileA, tx3.id),
      ],
      candidates: [
        {
          ...tx1,
          owners: [
            ...tx1.owners,
            {
              source: "copilot",
              identityKind: "positioned",
              batchId: batchB,
              physicalImportId: fileB,
            },
          ],
        },
        tx2,
        tx3,
      ],
    };
    expect(evaluateBankDedup(secondInput)).toEqual({
      kind: "attach",
      candidate: tx2,
      rule: "bipartite_copy",
    });
  });

  it("keeps two identical same-day rows in the same physical file as separate charges", () => {
    const sameFile = "00000000-0000-4000-8000-00000000a001";
    const sameBatch = "00000000-0000-4000-8000-00000000a101";
    const tx1: BankDedupCandidate = {
      ...tap("01"),
      owners: [
        {
          source: "copilot",
          identityKind: "positioned",
          batchId: sameBatch,
          physicalImportId: sameFile,
        },
      ],
    };
    const input = tapInput(
      [tx1],
      [
        {
          ...peer("11", "copilot", tx1.id),
          identityKind: "positioned",
          batchId: sameBatch,
          physicalImportId: sameFile,
        },
      ],
    );
    input.owner = { ...input.owner, identityKind: "positioned" };
    input.observation = {
      ...input.observation,
      batchId: sameBatch,
      physicalImportId: sameFile,
    };
    input.sameSourceTargetIds = new Set([tx1.id]);
    input.independentTargetIds = new Set([tx1.id]);

    expect(evaluateBankDedup(input)).toEqual({ kind: "create_new" });
  });

  it("links a positioned re-import to an older legacy row from the same file", () => {
    const sameFile = "00000000-0000-4000-8000-00000000a001";
    const legacyBatch = "00000000-0000-4000-8000-00000000a101";
    const positionedBatch = "00000000-0000-4000-8000-00000000b102";
    const legacyTx = (suffix: string): BankDedupCandidate => ({
      ...tap(suffix),
      owners: [
        {
          source: "mint",
          identityKind: "legacy",
          batchId: legacyBatch,
          physicalImportId: sameFile,
        },
      ],
    });
    const [tx1, tx2] = [legacyTx("01"), legacyTx("02")];
    const input = tapInput(
      [tx1, tx2],
      [
        {
          ...peer("02", "mint", null),
          identityKind: "positioned",
          batchId: positionedBatch,
          physicalImportId: sameFile,
        },
        {
          ...peer("11", "mint", tx1.id),
          identityKind: "legacy",
          batchId: legacyBatch,
          physicalImportId: sameFile,
        },
        {
          ...peer("12", "mint", tx2.id),
          identityKind: "legacy",
          batchId: legacyBatch,
          physicalImportId: sameFile,
        },
      ],
    );
    input.owner = {
      ...input.owner,
      source: "mint",
      identityKind: "positioned",
    };
    input.observation = {
      ...input.observation,
      batchId: positionedBatch,
      physicalImportId: sameFile,
    };
    input.sameSourceTargetIds = new Set([tx1.id, tx2.id]);

    expect(evaluateBankDedup(input)).toEqual({
      kind: "attach",
      candidate: tx1,
      rule: "bipartite_copy",
    });

    // Also works when falling through to fungible snapshot matching.
    expect(
      settleFungibleDuplicate({
        row: {
          id: input.owner.id,
          source: "mint",
          identityKind: "positioned",
          batchId: positionedBatch,
          physicalImportId: sameFile,
          statementDate: "2026-03-04",
          providerAmount: -290n,
          merchant: "Metro Transit",
          rawDescription: "METRO TRANSIT TAP",
        },
        ownerId: input.owner.id,
        candidates: [tx1, tx2],
        peers: input.peers,
      }),
    ).toEqual({ kind: "attach", candidate: tx1 });
  });

  it("matches a raw wallet descriptor to a cleaned merchant as an exact twin", () => {
    const twin: BankDedupCandidate = {
      id: "00000000-0000-4000-8000-000000000611",
      shortcode: "TXN-TWN11",
      accountId: ACCOUNT_A.id,
      amount: 2450n,
      status: "posted",
      postedDate: "2026-03-10",
      transactionDate: "2026-03-10",
      rawDescription: null,
      merchant: "Pinecone Coffee",
      owners: [],
    };
    const input = tapInput([twin], []);
    input.acceptedCandidateIds = new Set();
    input.observation = {
      ...input.observation,
      statementDate: "2026-03-10",
      providerAmount: -2450n,
      rawDescription: "APLPAY PINECONE COFFEE 0012 SAN FRANCISCO CA",
      merchant: null,
    };
    expect(evaluateBankDedup(input)).toEqual({
      kind: "attach",
      candidate: twin,
      rule: "exact_twin",
    });
  });
});

type PageHead = Parameters<typeof buildBankReconcilePageCache>[0][number];
type RecordRow = Parameters<typeof syncPageCacheRecord>[1];
type TransactionRow = Parameters<typeof syncPageCacheCreated>[2];

describe("BankReconcilePageCache", () => {
  const accountId = ACCOUNT_A.id;
  const id = (n: number) =>
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const head = (n: number, date: string): PageHead => ({
    occurrenceId: id(n),
    observationId: id(n),
    accountId,
    date,
    amount: "2450",
  });
  /** A live, open, unbooked anchor observation that is its own event. */
  const anchor = (n: number, date: string): RecordRow =>
    fromPartial<RecordRow>({
      id: id(n),
      eventId: id(n),
      currentObservationId: id(n),
      source: "monarch",
      statementDate: date,
      providerAmount: -2450n,
      batchId: id(900),
      accountId: null,
      acceptedTransactionId: null,
      disposition: "open",
      deletedAt: null,
      retiredAt: null,
      withdrawnAt: null,
      supersededByEventId: null,
    });
  const transaction = (
    n: number,
    over: Partial<TransactionRow> = {},
  ): TransactionRow =>
    fromPartial<TransactionRow>({
      id: id(n),
      accountId,
      amount: 2450n,
      kind: "purchase",
      status: "observed",
      transactionDate: "2026-03-10",
      postedDate: null,
      merchant: null,
      deletedAt: null,
      ...over,
    });
  const book = (owner: RecordRow, tx: TransactionRow): RecordRow => ({
    ...owner,
    acceptedTransactionId: tx.id,
    accountId: accountId as RecordRow["accountId"],
  });

  it("shows a transaction created for one head to the next head as a candidate", () => {
    const first = anchor(1, "2026-03-10");
    const second = anchor(2, "2026-03-11");
    const cache = buildBankReconcilePageCache(
      [head(1, "2026-03-10"), head(2, "2026-03-11")],
      { records: [first, second], nearbyObs: [first, second] },
    );
    const lookup = { accountId, amount: 2450n, date: "2026-03-11" };
    expect(pageCacheCandidates(cache, lookup)).toEqual([]);

    const created = transaction(101);
    syncPageCacheCreated(cache, book(first, created), created);

    expect(pageCacheCandidates(cache, lookup)).toEqual([created]);
    expect(pageCacheAcceptingOwners(cache, [created.id])).toEqual([
      book(first, created),
    ]);
    expect(cache.acceptingHeadsById.get(first.id)).toEqual(
      book(first, created),
    );
    expect(cache.recordsById.get(first.id)?.acceptedTransactionId).toBe(
      created.id,
    );
    expect(
      pageCacheNearby(cache, {
        ownerId: second.id,
        providerAmount: second.providerAmount,
        date: second.statementDate,
      })?.observations.map((r) => r.acceptedTransactionId),
    ).toEqual([created.id]);
    // A key the page never read still goes to the database.
    expect(
      pageCacheCandidates(cache, { ...lookup, date: "2026-04-01" }),
    ).toBeNull();
    expect(pageCacheCandidates(cache, { ...lookup, amount: -2450n })).toEqual(
      [],
    );
  });

  it("books an attached owner on a prefetched candidate only", () => {
    const owner = anchor(1, "2026-03-10");
    const existing = transaction(101);
    const cache = buildBankReconcilePageCache([head(1, "2026-03-10")], {
      records: [owner],
      candidateTxs: [existing],
    });
    expect(pageCacheAcceptingOwners(cache, [existing.id])).toEqual([]);

    syncPageCacheAttached(cache, book(owner, existing), existing.id);
    expect(pageCacheAcceptingOwners(cache, [existing.id])).toEqual([
      book(owner, existing),
    ]);

    const unread = transaction(102);
    syncPageCacheAttached(cache, book(owner, unread), unread.id);
    expect(pageCacheAcceptingOwners(cache, [unread.id])).toBeNull();
  });

  it("drops an ignored event from later heads' nearby peers", () => {
    const own = anchor(1, "2026-03-10");
    const peer = anchor(2, "2026-03-11");
    const cache = buildBankReconcilePageCache([head(1, "2026-03-10")], {
      records: [own],
      nearbyObs: [own, peer],
      nearbyOwners: [own, peer],
    });
    const nearby = () =>
      pageCacheNearby(cache, {
        ownerId: own.id,
        providerAmount: own.providerAmount,
        date: own.statementDate,
      });
    expect(nearby()?.owners).toEqual([peer]);

    syncPageCacheRecord(cache, { ...peer, disposition: "ignored" });
    expect(nearby()).toEqual({
      observations: [{ ...peer, disposition: "ignored" }],
      owners: [],
    });
  });

  it("skips the NeedsYou UPDATE for a page record with no open question", async () => {
    const dismissed: string[] = [];
    const dismiss = async (_db: Database, entity: string, recordId: string) => {
      dismissed.push(`${entity}:${recordId}`);
      return 1;
    };
    const db = fromPartial<Database>({});
    const cache = buildBankReconcilePageCache(
      [head(1, "2026-03-10"), head(2, "2026-03-11")],
      { openNeedsYouRecordIds: [id(1)] },
    );

    await dismissOpenNeedsYou(db, id(2), cache, dismiss);
    expect(dismissed).toEqual([]);

    await dismissOpenNeedsYou(db, id(1), cache, dismiss);
    expect(dismissed).toEqual([`sourceTransactionRecord:${id(1)}`]);
    expect(cache.openNeedsYouRecordIds.has(id(1))).toBe(false);
    await dismissOpenNeedsYou(db, id(1), cache, dismiss);
    expect(dismissed).toHaveLength(1);

    // Outside the page, or without a page, the UPDATE always runs.
    await dismissOpenNeedsYou(db, id(3), cache, dismiss);
    await dismissOpenNeedsYou(db, id(2), undefined, dismiss);
    expect(dismissed).toEqual([
      `sourceTransactionRecord:${id(1)}`,
      `sourceTransactionRecord:${id(3)}`,
      `sourceTransactionRecord:${id(2)}`,
    ]);
  });

  it("aggregates merchant history by kind and direction", () => {
    expect(merchantHistoryKind([], 2450n)).toBeNull();
    expect(
      merchantHistoryKind([{ kind: "purchase", direction: 1 }], 2450n),
    ).toBe("purchase");
    expect(
      merchantHistoryKind(
        [
          { kind: "purchase", direction: 1 },
          { kind: "fee", direction: 1 },
        ],
        2450n,
      ),
    ).toBe("mixed");
    const purchaseAndRefund = [
      { kind: "purchase", direction: 1 },
      { kind: "refund", direction: -1 },
    ] as const;
    expect(merchantHistoryKind(purchaseAndRefund, 2450n)).toBe("purchase");
    expect(merchantHistoryKind(purchaseAndRefund, -2450n)).toBe("refund");
    expect(merchantHistoryKind(purchaseAndRefund, 0n)).toBe("mixed");
    expect(merchantHistoryKind([{ kind: "fee", direction: 0 }], -2450n)).toBe(
      "fee",
    );
  });

  it("adds a created transaction to merchant history the page already read", () => {
    const owner = anchor(1, "2026-03-10");
    const cache = buildBankReconcilePageCache([head(1, "2026-03-10")], {
      records: [owner],
      merchantHistory: new Map([
        ["pinecone coffee", [{ kind: "purchase", direction: 1 }]],
      ]),
    });
    const refund = transaction(101, {
      merchant: "  Pinecone   COFFEE ",
      kind: "refund",
      proofTier: "proven",
      amount: -2450n,
    });
    const inferredRefund = { ...refund, proofTier: "inferred" as const };
    syncPageCacheCreated(cache, book(owner, inferredRefund), inferredRefund);
    expect(
      merchantHistoryKind(cache.merchantHistory.get("pinecone coffee")!, -1n),
    ).toBeNull();

    syncPageCacheCreated(cache, book(owner, refund), refund);
    expect(
      merchantHistoryKind(cache.merchantHistory.get("pinecone coffee")!, -1n),
    ).toBe("refund");
    expect(
      merchantHistoryKind(cache.merchantHistory.get("pinecone coffee")!, 0n),
    ).toBe("mixed");

    const other = transaction(102, { merchant: "Cedar Market" });
    syncPageCacheCreated(cache, book(owner, other), other);
    expect(cache.merchantHistory.has("cedar market")).toBe(false);
  });
});

describe("collectBankReconcileAiPrompts", () => {
  it("plans no question and reads nothing for an empty page", async () => {
    // Any read would throw on this stand-in database.
    const untouched = new Proxy(
      {},
      {
        get() {
          throw new Error("Unexpected database read");
        },
      },
    ) as Database;
    await expect(
      collectBankReconcileAiPrompts(untouched, [], {
        accounts: [],
        standingRules: [],
      }),
    ).resolves.toEqual({
      duplicateSubjects: [],
      p2pSubjects: [],
      kindSubjects: [],
    });
  });
});

describe("Tier 1 fungible duplicates", () => {
  const SNAPSHOT = "00000000-0000-4000-8000-000000000a01";
  const OTHER_SNAPSHOT = "00000000-0000-4000-8000-000000000a02";
  const row: FungibleDuplicateRow = {
    id: "00000000-0000-4000-8000-000000000b01",
    source: "copilot",
    batchId: SNAPSHOT,
    physicalImportId: null,
    statementDate: "2026-04-10",
    providerAmount: -290n,
    merchant: null,
    rawDescription: "APLPAY NYCT PAYGO",
  };
  const ride = (
    suffix: string,
    date: string,
    owners: BankDedupCandidate["owners"],
    merchant = "Metropolitan Transportation Authority",
  ): BankDedupCandidate => ({
    id: `00000000-0000-4000-8000-000000000c${suffix}`,
    shortcode: `TXN-RIDE${suffix}`,
    accountId: ACCOUNT_A.id,
    amount: 290n,
    status: "posted",
    postedDate: date,
    transactionDate: date,
    rawDescription: null,
    merchant,
    owners,
  });
  const monarch = [
    { source: "monarch", batchId: OTHER_SNAPSHOT, physicalImportId: null },
  ];

  it("attaches to the closest twin another snapshot booked, with no judge", () => {
    const near = ride("01", "2026-04-10", monarch);
    const far = ride("02", "2026-04-12", monarch);
    expect(
      settleFungibleDuplicate({
        row,
        ownerId: row.id,
        candidates: [far, near],
        peers: [],
      }),
    ).toEqual({ kind: "attach", candidate: near });
  });

  it("books a distinct ride when this snapshot already booked every twin", () => {
    const own = [
      { source: "copilot", batchId: SNAPSHOT, physicalImportId: null },
    ];
    expect(
      settleFungibleDuplicate({
        row,
        ownerId: row.id,
        candidates: [
          ride("01", "2026-04-10", own),
          ride("02", "2026-04-10", own),
        ],
        peers: [],
      }),
    ).toEqual({ kind: "create_distinct" });
  });

  it("asks the judge when a candidate names another merchant", () => {
    expect(
      settleFungibleDuplicate({
        row,
        ownerId: row.id,
        candidates: [
          ride("01", "2026-04-10", monarch),
          ride("02", "2026-04-10", monarch, "Harbor Ferry"),
        ],
        peers: [],
      }),
    ).toEqual({ kind: "ask" });
  });

  it("asks when same-snapshot peers could need the other dated twins", () => {
    const peer: BankDedupPeer = {
      occurrenceId: "00000000-0000-4000-8000-000000000b02",
      source: "copilot",
      identityKind: "provider",
      reviewState: "ready",
      disposition: "open",
      statementDate: "2026-04-11",
      providerAmount: -290n,
      rawDescription: "APLPAY NYCT PAYGO",
      merchant: null,
      accountDescriptor: "Pine Bank Sapphire 4421",
      batchId: SNAPSHOT,
      transactionId: null,
      onSameAccount: true,
      deferredToProviderId: null,
    };
    expect(
      settleFungibleDuplicate({
        row,
        ownerId: row.id,
        candidates: [
          ride("01", "2026-04-10", monarch),
          ride("02", "2026-04-11", monarch),
        ],
        peers: [peer],
      }),
    ).toEqual({ kind: "ask" });
  });

  it("falls back to the closest twin neither this snapshot nor source booked", () => {
    const own = ride("01", "2026-04-10", [
      { source: "copilot", batchId: OTHER_SNAPSHOT, physicalImportId: null },
    ]);
    const later = ride("02", "2026-04-12", monarch);
    const earlier = ride("03", "2026-04-08", monarch);
    expect(closestFungibleCandidate(row, [own, later, earlier])).toBe(earlier);
    expect(closestFungibleCandidate(row, [own])).toBeNull();
  });
});

describe("assumed fallback kind", () => {
  const base = {
    p2pApp: null,
    effectiveAmount: 4_200n,
    accountKind: "credit_card" as const,
    loanMovement: false,
    hasPriorMerchantPurchase: false,
  };

  it("books an unexplained outflow on a spending account as a purchase", () => {
    expect(assumedFallbackKind(base)).toBe("purchase");
    expect(assumedFallbackKind({ ...base, accountKind: "cash" })).toBe(
      "purchase",
    );
    expect(assumedFallbackKind({ ...base, accountKind: "loan" })).toBe("other");
  });

  it("never books a loan or payment-app row as spending", () => {
    expect(
      assumedFallbackKind({
        ...base,
        accountKind: "bank_account",
        loanMovement: true,
      }),
    ).toBe("other");
    expect(assumedFallbackKind({ ...base, p2pApp: "Venmo" })).toBe("other");
  });

  it("books a card inflow as a refund only after a purchase at the merchant", () => {
    expect(assumedFallbackKind({ ...base, effectiveAmount: -4_200n })).toBe(
      "other",
    );
    expect(
      assumedFallbackKind({
        ...base,
        effectiveAmount: -4_200n,
        hasPriorMerchantPurchase: true,
      }),
    ).toBe("refund");
    expect(
      assumedFallbackKind({
        ...base,
        accountKind: "bank_account",
        effectiveAmount: -4_200n,
        hasPriorMerchantPurchase: true,
      }),
    ).toBe("other");
  });
});

describe("book-always ambiguous duplicates", () => {
  const SNAPSHOT = "00000000-0000-4000-8000-000000000e01";
  const record = {
    id: "00000000-0000-4000-8000-000000000e02",
    shortcode: "STR-SYN01",
    source: "copilot",
    batchId: SNAPSHOT,
    physicalImportId: null,
    statementDate: "2026-06-03",
    providerAmount: -1_850n,
    merchant: "Juniper Bakery",
    rawDescription: "JUNIPER BAKERY",
    sourceCategory: null,
  };
  const twin = (
    suffix: string,
    source: string,
    batchId: string,
  ): BankDedupCandidate => ({
    id: `00000000-0000-4000-8000-000000000f${suffix}`,
    shortcode: `FTX-BAKE${suffix}`,
    accountId: ACCOUNT_A.id,
    amount: 1_850n,
    status: "posted",
    postedDate: "2026-06-03",
    transactionDate: "2026-06-03",
    rawDescription: "JUNIPER BAKERY",
    merchant: "Juniper Bakery",
    owners: [{ source, batchId, physicalImportId: null }],
  });
  // Serves the duplicate gate's one count read; any other read would throw.
  const tx = fromPartial<Database>({
    rollback: () => undefined,
    select: () => ({ from: () => ({ where: async () => [{ count: 3 }] }) }),
  });
  const settle = (
    candidates: readonly BankDedupCandidate[],
    verdict: { confidence: number; targetTransactionId: string } | null,
  ) => {
    const attached: string[] = [];
    const result = settleAmbiguousDuplicate(
      tx,
      fromPartial({
        record,
        owner: record,
        resolvedAccount: {
          id: ACCOUNT_A.id,
          shortcode: ACCOUNT_A.shortcode,
          name: ACCOUNT_A.name,
          identity: ACCOUNT_A.identity,
          ledgerPartyId: null,
        },
        effectiveAmount: 1_850n,
        observationDescription: "JUNIPER BAKERY",
        options: { bookAlways: true },
      }),
      fromPartial({
        clusterKey: "finance:acc-aaa01:juniper bakery:outflow",
        budget: {},
        triage: verdict
          ? {
              duplicate: async () => ({
                verdict: "attach",
                rationale: "Same bakery, same day.",
                ...verdict,
              }),
            }
          : undefined,
      }),
      candidates,
      async (candidate) => {
        attached.push(candidate.id);
        return fromPartial({ kind: "attached", transactionId: candidate.id });
      },
    );
    return result.then((settled) => ({ settled, attached }));
  };

  it("never collapses a same-source twin on a fair attach verdict", async () => {
    const sameSource = twin(
      "01",
      "copilot",
      "00000000-0000-4000-8000-000000000e09",
    );
    const { settled, attached } = await settle([sameSource], {
      confidence: 0.75,
      targetTransactionId: sameSource.id,
    });
    expect(attached).toEqual([]);
    // Two same-source rows are two real charges: existence is not a guess.
    expect(settled).toEqual({ create: "inferred" });
  });

  it("attaches only to a cross-source fungible twin in fallback", async () => {
    const own = twin("02", "copilot", SNAPSHOT);
    const other = twin("03", "monarch", "00000000-0000-4000-8000-000000000e08");
    expect((await settle([own], null)).settled).toEqual({ create: "inferred" });
    const { attached } = await settle([own, other], null);
    expect(attached).toEqual([other.id]);
  });

  it("stays assumed when a cross-source candidate could not be matched", async () => {
    const own = twin("04", "copilot", SNAPSHOT);
    const unmatched = {
      ...twin("05", "monarch", "00000000-0000-4000-8000-000000000e07"),
      merchant: "Saltmarsh Cafe",
      rawDescription: "SALTMARSH CAFE",
    };
    const { settled, attached } = await settle([own, unmatched], null);
    expect(attached).toEqual([]);
    expect(settled).toEqual({ create: "assumed" });
  });
});

describe("assumed booking signal", () => {
  const transaction = {
    id: "00000000-0000-4000-8000-000000000d01",
    shortcode: "FTX-SYN01",
  };
  const signal = (effectiveAmount: bigint, p2pApp: "Venmo" | null = null) =>
    assumedBookingSignal({
      clusterKey: "finance:acc-aaa01:lumen-outfitters:outflow",
      transaction,
      transactionKind: "purchase",
      effectiveAmount,
      descriptor: "LUMEN OUTFITTERS",
      accountName: "Pine Bank Sapphire",
      p2pApp,
      memberPartyId: null,
    });

  it("books a small best guess silently", () => {
    expect(signal(24_999n)).toBeNull();
    expect(signal(-24_999n)).toBeNull();
  });

  it("raises one quiet missing fact from $250", () => {
    expect(signal(25_000n)).toMatchObject({
      dedupeKey: `missing-fact:row:${transaction.id}`,
      kind: "triage_decision",
      urgency: "missing_fact",
      primaryEntity: "financialTransaction",
      primaryEntityId: transaction.id,
      actions: [{ kind: "upload_evidence" }, { kind: "dismiss" }],
      metadata: {
        missingFact: {
          supplier: "member",
          unblocksCount: 1,
          materialityMinor: 25_000,
          suggestedDrop: null,
        },
      },
    });
    expect(signal(30_000n, "Venmo")).toMatchObject({
      metadata: {
        missingFact: { suggestedDrop: expect.stringContaining("Venmo") },
      },
    });
  });

  it("raises only an alert from $500, never a missing fact too", () => {
    const alert = signal(60_000n);
    expect(alert).toMatchObject({
      dedupeKey: `anomaly:large_assumed_charge:${transaction.id}`,
      kind: "world_anomaly",
      urgency: "alert",
      actions: [{ kind: "acknowledge_alert" }, { kind: "dismiss" }],
      metadata: {
        anomaly: { code: "large_assumed_charge", amountMinor: 60_000 },
      },
    });
    expect(alert?.metadata).not.toHaveProperty("missingFact");
  });

  it("opens a quiet missing fact, never an alert, for a large inflow", () => {
    const deposit = signal(-60_000n);
    expect(deposit).toMatchObject({
      dedupeKey: `missing-fact:row:${transaction.id}`,
      urgency: "missing_fact",
      metadata: { missingFact: { materialityMinor: 60_000 } },
    });
    expect(deposit?.metadata).not.toHaveProperty("anomaly");
  });

  it("omits the statement-export hint when a P2P row already carries counterparty and memo", () => {
    expect(
      assumedSignalDescriptor("Sam Rivera", 'Sam Rivera "Camping pass"'),
    ).toBe('Sam Rivera "Camping pass"');
    expect(assumedSignalDescriptor("Pine Roasters", "PINE ROASTERS")).toBe(
      "Pine Roasters",
    );
    expect(
      p2pRowHasCounterpartyAndMemo({
        merchant: "Sam Rivera",
        rawDescription: 'Sam Rivera "Camping pass"',
        p2pApp: "Venmo",
      }),
    ).toBe(true);
    expect(
      p2pRowHasCounterpartyAndMemo({
        merchant: "Venmo",
        rawDescription: "Venmo",
        p2pApp: "Venmo",
      }),
    ).toBe(false);
    expect(
      p2pRowHasCounterpartyAndMemo({
        merchant: "Sam Rivera",
        rawDescription: "Sam Rivera",
        p2pApp: "Venmo",
      }),
    ).toBe(false);
    expect(
      assumedBookingSignal({
        clusterKey: "finance:acc-aaa01:sam-rivera:inflow",
        transaction,
        transactionKind: "other",
        effectiveAmount: -60_000n,
        descriptor: 'Sam Rivera "Camping pass"',
        accountName: "Venmo",
        p2pApp: "Venmo",
        hasP2pDetails: true,
        memberPartyId: null,
      }),
    ).toMatchObject({
      metadata: { missingFact: { suggestedDrop: null } },
    });
  });
});
