import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import { statementAsks } from "~/server/domains/financial-transaction/service/statement-asks";
import type { Pure, ScopeRef } from "~/server/kernel/declare";

import { createBankEvent, type BankPaymentNotices } from "./bank-event";
import {
  canonicalCopy,
  crossSourceCopyGroup,
  type StatementCopy,
} from "./keyed-historical-attachment";

// Every record here is synthetic: invented ids, merchants, dates and amounts.
const bankEvent = createBankEvent(
  {
    ...statementAsks,
    choiceAnswer: (output) => (typeof output === "string" ? output : null),
  },
  fromPartial<BankPaymentNotices>({ accountIndexes: [], vendorIndexes: [] }),
);

type BankInput = Exclude<
  Parameters<typeof bankEvent.reconcile>[0],
  { bankProblem: true }
>;
type Occurrence = NonNullable<BankInput["occurrence"]>;
type Observation = BankInput["observations"][number];
type Candidate = BankInput["candidates"][number];

const ACCOUNT_ID = "00000000-0000-4000-8000-00000000a001";
const account = fromPartial<BankInput["accounts"][number]>({
  id: ACCOUNT_ID,
  shortcode: "FAC-SYN1",
  name: "Synthetic Rewards Card",
  identity: { kind: "credit_card", network: "visa" },
  cardNumbers: [],
  sourceAliases: [],
  institutions: [],
  ledgerPartyId: null,
  vendorName: null,
  vendorAliases: null,
  deletedAt: null,
});

let sequence = 0;
const nextId = () =>
  `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;

type Charge = { occurrence: Occurrence; observation: Observation };

function charge(
  source: string,
  overrides: Partial<
    Pick<
      Observation,
      "statementDate" | "rawDescription" | "merchant" | "providerAmount"
    >
  > = {},
): Charge {
  const occurrenceId = nextId();
  const observationId = nextId();
  return {
    occurrence: fromPartial<Occurrence>({
      id: occurrenceId,
      source,
      identityKind: "provider",
      reviewState: "ready",
      disposition: "open",
      accountId: ACCOUNT_ID,
      currentObservationId: observationId,
      acceptedTransactionId: null,
      deletedAt: null,
      withdrawnAt: null,
      supersededByOccurrenceId: null,
      replacementObservationId: null,
    }),
    observation: fromPartial<Observation>({
      id: observationId,
      occurrenceId,
      source,
      batchId: nextId(),
      statementDate: "2026-03-14",
      providerAmount: -4250n,
      rawDescription: "SYNTHETIC BAKERY 042",
      merchant: "Synthetic Bakery",
      sourceCategory: "Shopping",
      providerStatus: "posted",
      accountDescriptor: `Synthetic ${source} card`,
      providerAccountId: null,
      providerData: null,
      createdAt: new Date("2026-03-15T00:00:00Z"),
      deletedAt: null,
      ...overrides,
    }),
  };
}

function transaction(overrides: Partial<Candidate> = {}): Candidate {
  return fromPartial<Candidate>({
    id: nextId(),
    shortcode: `FTX-SYN${sequence}`,
    accountId: ACCOUNT_ID,
    amount: 4250n,
    kind: "purchase",
    status: "posted",
    transactionDate: null,
    postedDate: "2026-03-14",
    rawDescription: "SYNTHETIC BAKERY 042",
    merchant: "Synthetic Bakery",
    deletedAt: null,
    ...overrides,
  });
}

function bankInput(
  self: Charge,
  options: {
    peers?: readonly (Charge & { transactionId?: string })[];
    candidates?: readonly Candidate[];
  } = {},
): BankInput {
  return {
    key: self.occurrence.id,
    occurrence: self.occurrence,
    observations: [self.observation],
    manual: null,
    accounts: [account],
    aliasAccounts: [],
    choices: [],
    peerAccounts: new Map(),
    transferAliases: new Map(),
    candidates: [...(options.candidates ?? [])],
    acceptedCandidates: new Set(
      (options.peers ?? []).flatMap((peer) =>
        peer.transactionId ? [peer.transactionId] : [],
      ),
    ),
    sameSourceTargets: new Set(),
    independentSourceTargets: new Set(),
    statementTargets: new Set(),
    historicalTargets: new Set(),
    legacyProviderPeers: [],
    providerLegacyPeers: [],
    pendingAcceptances: new Set(),
    peers: (options.peers ?? []).map((peer) => ({
      inBatch: false,
      owner: peer.occurrence,
      observation: peer.observation,
      transactionId: peer.transactionId ?? null,
      deferredToProviderId: null,
    })),
    history: [],
    accepted: null,
    dateKind: "posted",
    shared: false,
  };
}

type Decided = {
  channel: string;
  subject: string;
  slot?: string;
  kind: string;
  value?: unknown;
};

/** A reconcile context over in-memory decisions and fixed model answers. */
function reconcile(
  input: BankInput,
  {
    decisions = [],
    kind = "purchase",
    counterparty = "business",
  }: { decisions?: Decided[]; kind?: string; counterparty?: string } = {},
) {
  const gaps: {
    input: string;
    cause: string;
    holdKind?: string;
    actions?: readonly KernelGapAction[];
  }[] = [];
  const records: { naturalKey: string; values: Record<string, unknown> }[] = [];
  const attachments: { naturalKey: string; id: string; decision?: string }[] =
    [];
  const emits: ScopeRef[] = [];
  const decision = (channel: string, subject: string, slot?: string | null) => {
    const index = decisions.findIndex(
      (row) =>
        row.channel === channel &&
        row.subject === subject &&
        (row.slot ?? null) === (slot ?? null),
    );
    const row = decisions[index];
    return row
      ? {
          id: `decision-${index}`,
          kind: row.kind,
          value: row.value ?? null,
          values: [],
          at: new Date(index),
        }
      : null;
  };
  const gap =
    (_kind: string) =>
    (text: string, ...rest: readonly unknown[]): void => {
      const options = rest.at(-1) as {
        cause: string;
        holdKind?: string;
        actions?: readonly KernelGapAction[];
      };
      gaps.push({ input: text, ...options });
    };
  const pure = fromPartial<Pure>({
    existing: () => [],
    recordId: () => null,
    stored: () => null,
    evidenceChanged: null,
    reference: (_entity: string, ref: string) => ref,
    assignments: () => new Map(),
    decision,
    answer: (ask: unknown) =>
      ask === statementAsks.statementKindAsk
        ? { status: "answered", output: kind }
        : ask === statementAsks.counterpartyAsk
          ? { status: "answered", output: counterparty }
          : { status: "missing" },
    resolvePairs: <T>(
      subject: string,
      candidates: readonly T[],
      classifier: {
        other(row: T): string;
        classify(row: T): { state: string };
        prove?(open: readonly T[]): { row: T; proof: string } | null;
      },
    ) => {
      const open = candidates.filter(
        (row) =>
          decision("identity", subject, classifier.other(row))?.kind !==
            "distinct" && classifier.classify(row).state === "open",
      );
      const proven = classifier.prove?.(open) ?? null;
      if (proven) return { kind: "proven", ...proven };
      return open.length ? { kind: "open", rows: open } : { kind: "none" };
    },
    attach: (
      _target: unknown,
      naturalKey: string,
      id: string,
      options?: { decision: string },
    ) => {
      attachments.push({ naturalKey, id, decision: options?.decision });
    },
    record: (
      _target: unknown,
      naturalKey: string,
      values: Record<string, unknown>,
    ) => {
      records.push({ naturalKey, values });
      return naturalKey;
    },
    retire: () => {},
    emit: (scope: ScopeRef) => {
      emits.push(scope);
    },
    disagree: () => {},
    gap: {
      evidence: gap("evidence"),
      agent: gap("agent"),
      hold: gap("hold"),
      choose: gap("choose"),
      unsupported: gap("unsupported"),
    },
    done: () => fromPartial({}),
  });
  bankEvent.reconcile(input, pure);
  return { gaps, records, attachments, emits };
}

describe("bankEvent cross-source copies of one unbooked charge", () => {
  it("proposes one transaction for Mint, Copilot and Monarch copies, from the Monarch copy", () => {
    const mint = charge("mint", {
      statementDate: "2026-03-15",
      rawDescription: "Synthetic Bakery",
    });
    const copilot = charge("copilot", { rawDescription: "synthetic bakery" });
    const monarch = charge("monarch");
    const copies = [mint, copilot, monarch];
    // A separate Mint purchase of the same amount inside the posting window.
    const earlier = charge("mint", { statementDate: "2026-03-12" });

    const results = copies.map((self) =>
      reconcile(
        bankInput(self, {
          peers: [...copies.filter((peer) => peer !== self), earlier],
        }),
      ),
    );
    const [mintResult, copilotResult, monarchResult] = results;

    expect(results.flatMap((result) => result.records)).toHaveLength(1);
    expect(monarchResult!.records).toHaveLength(1);
    expect(monarchResult!.records[0]!.values).toMatchObject({
      amount: 4250n,
      kind: "purchase",
    });
    expect(monarchResult!.emits).toEqual(
      expect.arrayContaining([
        { kind: "bankEvent", key: mint.occurrence.id },
        { kind: "bankEvent", key: copilot.occurrence.id },
      ]),
    );
    for (const waiting of [mintResult!, copilotResult!])
      expect(waiting.gaps.map((gap) => gap.cause)).toEqual([
        "bankEvent.preferred-source-copy-first-booking",
      ]);
  });

  it("lets an accepted copy book ahead of the preferred export", () => {
    const mint = charge("mint");
    const monarch = charge("monarch");
    const decisions = [
      {
        channel: "assignment",
        subject: `bank:${mint.occurrence.id}`,
        slot: "accept",
        kind: "set",
        value: true,
      },
    ];

    expect(
      reconcile(bankInput(mint, { peers: [monarch] }), { decisions }).records,
    ).toHaveLength(1);
    expect(
      reconcile(bankInput(monarch, { peers: [mint] }), { decisions }).gaps.map(
        (gap) => gap.cause,
      ),
    ).toEqual(["bankEvent.preferred-source-copy-first-booking"]);
  });

  it("attaches a waiting copy to the transaction its canonical copy booked", () => {
    const booked = transaction();
    const monarch = { ...charge("monarch"), transactionId: booked.id };
    // An earlier Mint charge of the same amount is a separate purchase.
    const earlierMint = charge("mint", { statementDate: "2026-03-12" });
    const mint = charge("mint");

    const result = reconcile(
      bankInput(mint, { peers: [monarch, earlierMint], candidates: [booked] }),
    );

    expect(result.records).toEqual([]);
    expect(result.attachments).toEqual([
      { naturalKey: `accepted:${booked.id}`, id: booked.id },
    ]);
  });

  it("books two identical same-day charges from one export separately", () => {
    const first = charge("mint");
    const second = charge("mint");

    for (const [self, peer] of [
      [first, second],
      [second, first],
    ] as const) {
      const result = reconcile(bankInput(self, { peers: [peer] }));
      expect(result.records).toHaveLength(1);
      expect(result.gaps).toEqual([]);
    }
  });

  it("never collapses an export's repeated charge into another export's single copy", () => {
    const first = charge("mint");
    const second = charge("mint");
    const monarch = charge("monarch");
    const rows = [first, second, monarch];

    const results = rows.map((self) =>
      reconcile(bankInput(self, { peers: rows.filter((row) => row !== self) })),
    );

    expect(results.map((result) => result.records.length)).toEqual([1, 1, 1]);
  });

  it("only groups copies every member agrees on", () => {
    const copy = (
      occurrenceId: string,
      source: string,
      statementDate: string,
      rawDescription: string,
    ): StatementCopy => ({
      occurrenceId,
      source,
      identityKind: "provider",
      accepted: false,
      statementDate,
      providerAmount: -990n,
      rawDescription,
      merchant: null,
      transactionId: null,
    });
    const mint = copy("a", "mint", "2026-04-02", "SYNTHETIC CINEMA");
    const copilot = copy("b", "copilot", "2026-04-01", "SYNTHETIC CINEMA");
    // Two days from the Copilot row: a copy of Mint's row but not of Copilot's.
    const monarch = copy("c", "monarch", "2026-04-03", "SYNTHETIC CINEMA");

    expect(crossSourceCopyGroup(mint, [copilot, monarch])).toBeNull();
    const pair = crossSourceCopyGroup(mint, [copilot]);
    expect(pair?.map((member) => member.occurrenceId)).toEqual(["a", "b"]);
    expect(canonicalCopy(pair!).source).toBe("copilot");
  });
});

describe("bankEvent exact twin of a manual transaction", () => {
  it("attaches the one matching unattached transaction instead of holding a duplicate", () => {
    const manual = transaction({
      postedDate: null,
      transactionDate: "2026-03-13",
      rawDescription: null,
      merchant: "synthetic bakery",
    });
    const self = charge("monarch");

    const result = reconcile(bankInput(self, { candidates: [manual] }));

    expect(result.records).toEqual([]);
    expect(result.gaps).toEqual([]);
    expect(result.attachments).toEqual([
      { naturalKey: `accepted:${manual.id}`, id: manual.id },
    ]);
  });

  it.each([
    {
      name: "two matching transactions",
      candidates: () => [transaction(), transaction()],
    },
    {
      name: "a transaction with another descriptor",
      candidates: () => [
        transaction({
          rawDescription: "SYNTHETIC HARDWARE 7",
          merchant: "Synthetic Hardware",
        }),
      ],
    },
  ])("keeps $name as a duplicate hold", ({ candidates }) => {
    const self = charge("monarch");

    const result = reconcile(bankInput(self, { candidates: candidates() }));

    expect(result.attachments).toEqual([]);
    expect(result.records).toEqual([]);
    expect(result.gaps).toMatchObject([{ holdKind: "duplicate" }]);
  });

  it("keeps a twin two same-source charges could claim as a duplicate hold", () => {
    const manual = transaction();
    const self = charge("monarch");
    const sibling = charge("monarch");

    const result = reconcile(
      bankInput(self, { peers: [sibling], candidates: [manual] }),
    );

    expect(result.attachments).toEqual([]);
    expect(result.gaps).toMatchObject([{ holdKind: "duplicate" }]);
  });
});

describe("bankEvent kind review", () => {
  it("offers executable kind assignments that settle the disputed votes", () => {
    const self = charge("monarch");
    const subject = `bank:${self.occurrence.id}`;

    const disputed = reconcile(bankInput(self), { kind: "fee" });

    expect(disputed.records).toEqual([]);
    const [gap] = disputed.gaps;
    expect(gap?.cause).toBe(
      "bankEvent.statement-transaction-kind-votes-counterparty-require",
    );
    const actions = gap?.actions ?? [];
    expect(actions.slice(0, 2).map((action) => action.value)).toEqual([
      "purchase",
      "fee",
    ]);
    // A refund is money in; this charge is money out.
    expect(actions.map((action) => action.value)).not.toContain("refund");
    for (const action of actions)
      expect(action).toMatchObject({
        channel: "assignment",
        kind: "set",
        subject,
        field: "kind",
      });

    const settled = reconcile(bankInput(self), {
      kind: "fee",
      decisions: [
        {
          channel: "assignment",
          subject,
          slot: "kind",
          kind: "set",
          value: actions[1]!.value,
        },
      ],
    });
    expect(settled.gaps).toEqual([]);
    expect(settled.records).toMatchObject([{ values: { kind: "fee" } }]);
  });
});
