import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import { statementAsks } from "~/server/domains/financial-transaction/service/statement-asks";
import { independentBankEvents } from "~/server/domains/transaction-import/repo/statement-evidence";
import type { Pure, ScopeRef } from "~/server/kernel/declare";

import { createBankEvent, type BankPaymentNotices } from "./bank-event";
import {
  canonicalCopy,
  canonicalRenamedCopy,
  crossSourceCopyGroup,
  renamedAccountCopyGroup,
  type RenamedCopy,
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
  {
    identityKind = "provider",
    ...overrides
  }: Partial<
    Pick<
      Observation,
      | "statementDate"
      | "rawDescription"
      | "merchant"
      | "providerAmount"
      | "accountDescriptor"
      | "batchId"
      | "providerStatus"
    >
  > & { identityKind?: Occurrence["identityKind"] } = {},
): Charge {
  const occurrenceId = nextId();
  const observationId = nextId();
  return {
    occurrence: fromPartial<Occurrence>({
      id: occurrenceId,
      eventId: occurrenceId,
      source,
      identityKind,
      reviewState: "ready",
      disposition: "open",
      accountId: ACCOUNT_ID,
      currentObservationId: observationId,
      acceptedTransactionId: null,
      deletedAt: null,
      retiredAt: null,
      withdrawnAt: null,
      supersededByEventId: null,
      replacementObservationId: null,
    }),
    observation: fromPartial<Observation>({
      id: observationId,
      eventId: occurrenceId,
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
    sameSourceTargets?: readonly string[];
    independentSourceTargets?: readonly string[];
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
    sameSourceTargets: new Set(options.sameSourceTargets),
    independentSourceTargets: new Set(options.independentSourceTargets),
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
  const patches: {
    target: unknown;
    id: string;
    values: Record<string, unknown>;
    provenance?: Record<string, string>;
  }[] = [];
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
    patch: (
      target: unknown,
      id: string,
      values: Record<string, unknown>,
      options?: { provenance?: Record<string, string> },
    ) => {
      patches.push({ target, id, values, provenance: options?.provenance });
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
  return { gaps, records, patches, attachments, emits };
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

describe("bankEvent renamed-account re-exports of one unbooked charge", () => {
  // A no-break space: one export's respelling of the account name.
  const NBSP = String.fromCharCode(0xa0);
  /** One legacy export row under the given account name. */
  const renamed = (
    source: string,
    accountDescriptor: string,
    overrides: Parameters<typeof charge>[1] = {},
  ) =>
    charge(source, { identityKind: "legacy", accountDescriptor, ...overrides });
  const causes = (result: ReturnType<typeof reconcile>) =>
    result.gaps.map((gap) => gap.cause);
  const others = <T>(rows: readonly T[], self: T) =>
    rows.filter((row) => row !== self);

  it("books a same-batch respelled account once, from its canonical copy", () => {
    const first = renamed("mint", `Synthetic${NBSP}Rewards Card`);
    const second = renamed("mint", "Synthetic Rewards Card", {
      batchId: first.observation.batchId,
    });

    const [firstResult, secondResult] = [first, second].map((self) =>
      reconcile(bankInput(self, { peers: others([first, second], self) })),
    );

    expect(firstResult!.records).toHaveLength(1);
    expect(firstResult!.emits).toContainEqual({
      kind: "bankEvent",
      key: second.occurrence.id,
    });
    expect(secondResult!.records).toEqual([]);
    expect(causes(secondResult!)).toEqual([
      "bankEvent.preferred-source-copy-first-booking",
    ]);
  });

  it("books three renamed copies across batches once", () => {
    const rows = [
      renamed("mint", "Synthetic Rewards Card"),
      renamed("mint", "Synthetic Rewards Visa"),
      renamed("mint", "Synthetic® Rewards Card"),
    ];

    const results = rows.map((self) =>
      reconcile(bankInput(self, { peers: others(rows, self) })),
    );

    expect(results.map((result) => result.records.length)).toEqual([1, 0, 0]);
    for (const waiting of results.slice(1))
      expect(causes(waiting)).toEqual([
        "bankEvent.preferred-source-copy-first-booking",
      ]);
  });

  it("books two same-day charges exported under one account name separately", () => {
    const first = renamed("mint", "Synthetic Rewards Card");
    const rows = [
      first,
      renamed("mint", "Synthetic Rewards Card", {
        batchId: first.observation.batchId,
      }),
      // The same two charges in a later export, under the renamed account.
      renamed("mint", "Synthetic Rewards Visa"),
      renamed("mint", "Synthetic Rewards Visa"),
    ];

    for (const self of rows) {
      const result = reconcile(bankInput(self, { peers: others(rows, self) }));
      expect(result.records).toHaveLength(1);
      expect(result.gaps).toEqual([]);
    }
  });

  it("lets the member's accepted copy book first", () => {
    const first = renamed("mint", "Synthetic Rewards Card");
    const second = renamed("mint", "Synthetic Rewards Visa");
    const decisions = [
      {
        channel: "assignment",
        subject: `bank:${second.occurrence.id}`,
        slot: "accept",
        kind: "set",
        value: true,
      },
    ];

    expect(
      reconcile(bankInput(second, { peers: [first] }), { decisions }).records,
    ).toHaveLength(1);
    expect(
      causes(reconcile(bankInput(first, { peers: [second] }), { decisions })),
    ).toEqual(["bankEvent.preferred-source-copy-first-booking"]);
  });

  it.each([
    { name: "a same-batch respelling", batch: true, extra: false },
    { name: "the second of three renamed copies", batch: false, extra: true },
  ])(
    "attaches $name to the transaction its canonical copy booked",
    ({ batch, extra }) => {
      const booked = transaction();
      const original = renamed("mint", "Synthetic Rewards Card");
      const canonical = { ...original, transactionId: booked.id };
      const self = renamed(
        "mint",
        `Synthetic${NBSP}Rewards Card`,
        batch ? { batchId: original.observation.batchId } : {},
      );
      const third = renamed("mint", "Synthetic Rewards Visa");

      const result = reconcile(
        bankInput(self, {
          peers: extra ? [canonical, third] : [canonical],
          candidates: [booked],
          sameSourceTargets: [booked.id],
        }),
      );

      expect(result.records).toEqual([]);
      expect(result.gaps).toEqual([]);
      expect(result.attachments).toEqual([
        { naturalKey: `accepted:${booked.id}`, id: booked.id },
      ]);
      // Attaching wakes the renamed copy still waiting on the booking.
      expect(result.emits).toEqual([
        ...(extra ? [{ kind: "bankEvent", key: third.occurrence.id }] : []),
        { kind: "purchaseEvent", key: booked.id },
      ]);
    },
  );

  it("collapses one export's renamed copies before matching another export's copy", () => {
    const prime = renamed("copilot", "Synthetic Prime Visa (...2505)");
    const rewards = renamed(
      "copilot",
      "Synthetic Prime Rewards Visa Signature (...2505)",
    );
    const mint = charge("mint", { accountDescriptor: "CREDIT CARD" });
    const rows = [prime, rewards, mint];

    const [primeResult, rewardsResult, mintResult] = rows.map((self) =>
      reconcile(bankInput(self, { peers: others(rows, self) })),
    );

    expect(primeResult!.records).toHaveLength(1);
    expect(primeResult!.emits).toEqual(
      expect.arrayContaining([
        { kind: "bankEvent", key: rewards.occurrence.id },
        { kind: "bankEvent", key: mint.occurrence.id },
      ]),
    );
    for (const waiting of [rewardsResult!, mintResult!]) {
      expect(waiting.records).toEqual([]);
      expect(causes(waiting)).toEqual([
        "bankEvent.preferred-source-copy-first-booking",
      ]);
    }

    // Once the canonical Copilot copy books, both waiting rows attach to it.
    const booked = transaction();
    const bookedPrime = { ...prime, transactionId: booked.id };
    for (const [self, peers, sameSourceTargets] of [
      [rewards, [bookedPrime, mint], [booked.id]],
      [mint, [bookedPrime, rewards], []],
    ] as const) {
      const result = reconcile(
        bankInput(self, { peers, candidates: [booked], sameSourceTargets }),
      );
      expect(result.records).toEqual([]);
      expect(result.gaps).toEqual([]);
      expect(result.attachments).toEqual([
        { naturalKey: `accepted:${booked.id}`, id: booked.id },
      ]);
    }
  });

  it("groups only bookable positional rows with distinct account names", () => {
    const copy = (
      occurrenceId: string,
      accountDescriptor: string | null,
      overrides: Partial<RenamedCopy> = {},
    ): RenamedCopy => ({
      occurrenceId,
      source: "mint",
      identityKind: "legacy",
      accepted: false,
      statementDate: "2026-04-02",
      providerAmount: -990n,
      rawDescription: "SYNTHETIC CINEMA",
      merchant: null,
      transactionId: null,
      accountDescriptor,
      bookable: true,
      ...overrides,
    });
    const self = copy("b", "Card A");

    expect(
      renamedAccountCopyGroup(self, [copy("a", "Card B")])?.map(
        (member) => member.occurrenceId,
      ),
    ).toEqual(["b", "a"]);
    for (const rows of [
      [copy("a", "Card A")],
      [copy("a", "Card B"), copy("c", "Card B")],
      [copy("a", null)],
      [copy("a", "Card B", { identityKind: "provider" })],
      [copy("a", "Card B", { bookable: false })],
      [copy("a", "Card B"), copy("c", "Card A", { bookable: false })],
    ])
      expect(renamedAccountCopyGroup(self, rows)).toBeNull();
    expect(
      renamedAccountCopyGroup(copy("b", "Card A", { rawDescription: "" }), [
        copy("a", "Card B", { rawDescription: "" }),
      ]),
    ).toBeNull();
    // Another description, day, amount or source is another charge.
    expect(
      renamedAccountCopyGroup(self, [
        copy("a", "Card B"),
        copy("c", "Card A", { rawDescription: "SYNTHETIC GROCER" }),
        copy("d", "Card A", { statementDate: "2026-04-03" }),
        copy("e", "Card A", { providerAmount: -991n }),
        copy("f", "Card A", { source: "copilot" }),
        copy("g", "Card C", { bookable: false }),
      ])?.map((member) => member.occurrenceId),
    ).toEqual(["b", "a"]);

    const group = renamedAccountCopyGroup(self, [
      copy("a", "Card B"),
      copy("c", "Card C", { accepted: true }),
    ])!;
    expect(canonicalRenamedCopy(group).occurrenceId).toBe("c");
    expect(
      canonicalRenamedCopy(
        renamedAccountCopyGroup(self, [
          copy("a", "Card B", { accepted: true }),
          copy("c", "Card C", { transactionId: "booked" }),
        ])!,
      ).occurrenceId,
    ).toBe("c");
    expect(
      canonicalRenamedCopy(
        renamedAccountCopyGroup(self, [copy("a", "Card B")])!,
      ).occurrenceId,
    ).toBe("a");
  });
});

describe("bankEvent rows of one export under one account", () => {
  const NBSP = String.fromCharCode(0xa0);
  const side = ({ occurrence, observation }: Charge) => ({
    event: occurrence,
    head: observation,
  });
  /** A same-source sibling already booked to its own transaction. */
  const bookedSibling = (self: Charge, sibling: Charge) => {
    const booked = transaction();
    return {
      booked,
      input: bankInput(self, {
        peers: [{ ...sibling, transactionId: booked.id }],
        candidates: [booked],
        sameSourceTargets: [booked.id],
        independentSourceTargets: independentBankEvents(
          side(self),
          side(sibling),
        )
          ? [booked.id]
          : [],
      }),
    };
  };

  it.each([
    { name: "two legacy rows", kinds: ["legacy", "legacy"] },
    { name: "a legacy and a positioned row", kinds: ["legacy", "positioned"] },
  ] as const)(
    "books $name of one batch and account separately",
    ({ kinds: [selfKind, siblingKind] }) => {
      const self = charge("mint", {
        identityKind: selfKind,
        statementDate: "2026-03-14",
      });
      const sibling = charge("mint", {
        identityKind: siblingKind,
        batchId: self.observation.batchId,
        statementDate: "2026-03-16",
      });

      expect(independentBankEvents(side(self), side(sibling))).toBe(true);
      const result = reconcile(bookedSibling(self, sibling).input);

      expect(result.gaps).toEqual([]);
      expect(result.attachments).toEqual([]);
      expect(result.records).toHaveLength(1);
    },
  );

  it("still attaches a same-batch renamed-account re-export", () => {
    const self = charge("mint", {
      identityKind: "legacy",
      accountDescriptor: `Synthetic${NBSP}Rewards Card`,
    });
    const sibling = charge("mint", {
      identityKind: "legacy",
      accountDescriptor: "Synthetic Rewards Card",
      batchId: self.observation.batchId,
    });

    expect(independentBankEvents(side(self), side(sibling))).toBe(false);
    const { booked, input } = bookedSibling(self, sibling);
    const result = reconcile(input);

    expect(result.records).toEqual([]);
    expect(result.attachments).toEqual([
      { naturalKey: `accepted:${booked.id}`, id: booked.id },
    ]);
  });

  it.each([
    {
      name: "a pending row",
      rows: () => {
        const self = charge("mint", { identityKind: "legacy" });
        return [
          self,
          charge("mint", {
            identityKind: "legacy",
            batchId: self.observation.batchId,
            providerStatus: "pending",
          }),
        ] as const;
      },
    },
    {
      name: "another batch's row days apart",
      rows: () =>
        [
          charge("mint", { identityKind: "legacy" }),
          charge("mint", {
            identityKind: "legacy",
            statementDate: "2026-03-18",
          }),
        ] as const,
    },
    {
      name: "rows with no account name",
      rows: () => {
        const self = charge("mint", {
          identityKind: "legacy",
          accountDescriptor: " ",
        });
        return [
          self,
          charge("mint", {
            identityKind: "legacy",
            batchId: self.observation.batchId,
            accountDescriptor: " ",
          }),
        ] as const;
      },
    },
  ])("keeps $name as a possible duplicate", ({ rows }) => {
    const [self, sibling] = rows();

    expect(independentBankEvents(side(self), side(sibling))).toBe(false);
    const result = reconcile(bookedSibling(self, sibling).input);

    expect(result.records).toEqual([]);
    expect(result.gaps).toMatchObject([{ holdKind: "duplicate" }]);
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

describe("bankEvent merchant history votes", () => {
  type History = BankInput["history"][number];
  const past = (kind: string, direction: History["direction"]): History => ({
    id: nextId(),
    kind,
    direction,
  });
  const KIND_REVIEW =
    "bankEvent.statement-transaction-kind-votes-counterparty-require";
  const withHistory = (self: Charge, history: History[]): BankInput => ({
    ...bankInput(self),
    history,
  });

  it("reads a past purchase and refund at one merchant as purchase history for a new charge", () => {
    const history = [past("purchase", "outflow"), past("refund", "inflow")];

    const result = reconcile(withHistory(charge("monarch"), history));

    expect(result.gaps).toEqual([]);
    expect(result.records).toMatchObject([{ values: { kind: "purchase" } }]);
  });

  it("reads the same history as refund history for a new credit", () => {
    const history = [past("purchase", "outflow"), past("refund", "inflow")];
    const credit = charge("monarch", { providerAmount: 4250n });

    const result = reconcile(withHistory(credit, history), { kind: "refund" });

    expect(result.gaps).toEqual([]);
    expect(result.records).toMatchObject([
      { values: { kind: "refund", amount: -4250n } },
    ]);
  });

  it("keeps a business counterparty learned from a refund for a later charge", () => {
    const refund = past("refund", "inflow");
    const history = [past("purchase", "outflow"), refund];
    const storedValue = {
      ...account,
      identity: { kind: "stored_value" as const },
    };
    const input = {
      ...withHistory(charge("monarch"), history),
      accounts: [fromPartial<BankInput["accounts"][number]>(storedValue)],
    };
    const advice = {
      channel: "assignment",
      subject: `purchaseEvent:${refund.id}`,
      slot: "advice",
      kind: "set",
      value: { counterparty: "business" },
    };

    expect(reconcile(input).gaps.map((gap) => gap.cause)).toEqual([
      KIND_REVIEW,
    ]);
    const result = reconcile(input, { decisions: [advice] });
    expect(result.gaps).toEqual([]);
    expect(result.records).toMatchObject([{ values: { kind: "purchase" } }]);
  });

  it("still holds a charge whose same-direction history disagrees", () => {
    const history = [
      past("purchase", "outflow"),
      past("account_transfer", "outflow"),
      past("refund", "inflow"),
    ];

    const result = reconcile(withHistory(charge("monarch"), history));

    expect(result.records).toEqual([]);
    expect(result.gaps.map((gap) => gap.cause)).toEqual([KIND_REVIEW]);
  });
});

describe("bankEvent durable accountId backfill and rawDescription fallback", () => {
  it("patches SourceOccurrence.accountId when null and resolved via Monarch descriptor alias", () => {
    const self = charge("monarch", {
      accountDescriptor: "Prime Checking (...4779)",
      rawDescription: "",
    });
    self.occurrence.accountId = null;
    self.observation.providerAccountId = "monarch-prime-4779";
    self.observation.providerData = {
      cleansed_description: "SYNTHETIC GROCER 4779",
    };
    const checking = fromPartial<BankInput["accounts"][number]>({
      ...account,
      id: ACCOUNT_ID,
      name: "Prime Checking",
      identity: { kind: "bank_account", accountType: "checking" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Prime Checking (4779)",
          externalAccountId: null,
        },
      ],
    });
    const input = bankInput(self);
    input.accounts = [checking];
    input.aliasAccounts = [checking];

    const result = reconcile(input);

    expect(result.gaps).toEqual([]);
    expect(result.records).toMatchObject([
      {
        values: {
          accountId: ACCOUNT_ID,
          rawDescription: "SYNTHETIC GROCER 4779",
        },
      },
    ]);
  });
});
