import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, ne } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { createLedgerTransfer } from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import {
  linkConfirmedTransferPair,
  matchTransferPair,
} from "~/domains/ledger-transfer/server/repo/match-transfer-pair";
import { updateTransferEvent } from "~/domains/ledger-transfer/server/repo/transfer-mutations";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerTransfer,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { shortcodeGenerator } from "~/server/entity-kernel/repo/entity-identity-writer";

describe("matchTransferPair with a taken code", () => {
  const ctx = withTestDb("mcp");

  it("books the transfer under another code", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Alex",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberCode = parseShortcodeFor("ledgerParty", member.shortcode);
    const { output: household } = await createLedgerParty(
      ctx.db,
      { name: "Household", kind: "household", notes: null },
      ctx.actor,
    );
    const { output: unrelated } = await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: memberCode,
        toPartyId: household.id,
        amount: 75,
        date: "2030-01-10",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [],
      },
      ctx.actor,
    );
    const legs = [];
    for (const amount of [-250, 250]) {
      const { output: account } = await createRepoEntity(
        ctx,
        "financialAccount",
        {
          name: `Synthetic checking ${amount}`,
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: memberCode,
        },
      );
      const { entityId } = await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.id,
        kind: "account_transfer",
        status: "posted",
        amount,
        transactionDate: "2030-05-10",
        rawDescription: "Synthetic transfer",
      });
      legs.push(entityId);
    }

    const draw = vi
      .spyOn(shortcodeGenerator, "generate")
      .mockImplementationOnce((entity) =>
        parseShortcodeFor(entity, unrelated.id),
      );
    const result = await matchTransferPair(ctx.db, legs[1]!, {
      actor: ctx.actor,
    });
    expect(draw).toHaveBeenCalledTimes(2);
    draw.mockRestore();

    const [booked] = await unwrapDb(ctx.db)
      .select({ shortcode: ledgerTransfer.shortcode })
      .from(ledgerTransfer)
      .where(ne(ledgerTransfer.shortcode, unrelated.id));
    expect(result).toMatchObject({
      kind: "matched",
      transferShortcode: booked!.shortcode,
    });
  });
});

describe("matchTransferPair one-sided transfer completion", () => {
  const ctx = withTestDb("mcp");

  async function seedOneSidedTransfer(input: {
    memberName: string;
    accountName: string;
    accountKind: "other" | "checking";
    amount: number;
    date: string;
    description: string;
  }) {
    const [{ output: member }, { output: household }] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: input.memberName, kind: "member", notes: null },
        ctx.actor,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Household", kind: "household", notes: null },
        ctx.actor,
      ),
    ]);

    const [{ output: account }, { output: sharedChecking }] = await Promise.all(
      [
        createRepoEntity(ctx, "financialAccount", {
          name: input.accountName,
          identity:
            input.accountKind === "other"
              ? { kind: "other" }
              : { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: member.id,
        }),
        createRepoEntity(ctx, "financialAccount", {
          name: "Shared Checking",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: household.id,
        }),
      ],
    );

    const { output: existingInflow, entityId: existingInflowId } =
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -input.amount,
        transactionDate: input.date,
        rawDescription: input.description,
      });
    const { output: transfer, entityId: transferEntityId } =
      await createLedgerTransfer(
        ctx.db,
        {
          fromPartyId: member.id,
          toPartyId: household.id,
          amount: input.amount,
          date: input.date,
          notes: null,
          sourceClaims: null,
          evidenceTransactionIds: [existingInflow.id],
        },
        ctx.actor,
      );

    return { account, existingInflowId, transfer, transferEntityId };
  }

  it("uniquely attaches the missing leg onto an existing one-sided cross-party transfer including brokerage accounts", async () => {
    const {
      account: brokerage,
      transfer,
      transferEntityId,
    } = await seedOneSidedTransfer({
      memberName: "Alex",
      accountName: "Alex Brokerage Cash",
      accountKind: "other",
      amount: 250,
      date: "2030-05-10",
      description: "Synthetic transfer from Alex Brokerage",
    });

    const { entityId: arrivingOutflowId } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: brokerage.id,
        kind: "account_transfer",
        status: "posted",
        amount: 250,
        transactionDate: "2030-05-09",
        rawDescription: "Synthetic transfer to Shared Checking",
      },
    );

    const result = await matchTransferPair(ctx.db, arrivingOutflowId, {
      actor: ctx.actor,
    });
    expect(result).toMatchObject({
      kind: "matched",
      transferShortcode: transfer.id,
    });

    const [updatedLeg] = await unwrapDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, arrivingOutflowId));
    expect(updatedLeg?.ledgerTransferId).toBe(transferEntityId);
  });

  it("refuses to complete a one-sided transfer when competing unlinked legs exist on the same party", async () => {
    const { account: checking } = await seedOneSidedTransfer({
      memberName: "Blair",
      accountName: "Blair Checking",
      accountKind: "checking",
      amount: 500,
      date: "2030-06-11",
      description: "Synthetic transfer from Blair",
    });

    const createOutflow = (suffix: number) =>
      createRepoEntity(ctx, "financialTransaction", {
        accountId: checking.id,
        kind: "account_transfer",
        status: "posted",
        amount: 500,
        transactionDate: "2030-06-10",
        rawDescription: `Synthetic duplicate transfer ${suffix}`,
      });
    const [{ entityId: firstOutflowId }] = await Promise.all([
      createOutflow(1),
      createOutflow(2),
    ]);

    const result = await matchTransferPair(ctx.db, firstOutflowId, {
      actor: ctx.actor,
    });
    expect(result).toEqual({
      kind: "noop",
      reason: "ambiguous_one_sided_transfer",
    });
  });

  it("respects distinct decisions when completing a one-sided transfer", async () => {
    const { account: checking, existingInflowId } = await seedOneSidedTransfer({
      memberName: "Casey",
      accountName: "Casey Checking",
      accountKind: "checking",
      amount: 320,
      date: "2030-07-10",
      description: "Synthetic transfer from Casey",
    });

    const { entityId: arrivingOutflowId } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: checking.id,
        kind: "account_transfer",
        status: "posted",
        amount: 320,
        transactionDate: "2030-07-10",
        rawDescription: "Unrelated transfer marked distinct",
      },
    );

    await unwrapDb(ctx.db)
      .insert(decision)
      .values({
        channel: "identity",
        subject: `financialTransaction:${arrivingOutflowId}`,
        slot: "transferPair",
        other: `financialTransaction:${existingInflowId}`,
        kind: "distinct",
        actorKind: "member",
      });

    const result = await matchTransferPair(ctx.db, arrivingOutflowId, {
      actor: ctx.actor,
    });
    expect(result).toEqual({
      kind: "noop",
      reason: "no_eligible_candidate",
    });
  });

  it("does not hijack an anchor onto a one-sided transfer when an unlinked opposite leg waits on a brokerage account", async () => {
    const [{ output: member }, { output: household }] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Devon", kind: "member", notes: null },
        ctx.actor,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Household", kind: "household", notes: null },
        ctx.actor,
      ),
    ]);

    const [
      { output: checking },
      { output: brokerage },
      { output: sharedChecking },
    ] = await Promise.all([
      createRepoEntity(ctx, "financialAccount", {
        name: "Devon Checking",
        identity: { kind: "bank_account", accountType: "checking" },
        ledgerPartyId: member.id,
      }),
      createRepoEntity(ctx, "financialAccount", {
        name: "Devon Brokerage",
        identity: { kind: "other" },
        ledgerPartyId: member.id,
      }),
      createRepoEntity(ctx, "financialAccount", {
        name: "Shared Checking",
        identity: { kind: "bank_account", accountType: "checking" },
        ledgerPartyId: household.id,
      }),
    ]);

    // Existing 1-leg household deposit (e.g. direct payroll deposit).
    const { output: payrollInflow } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -300,
        transactionDate: "2030-08-15",
        rawDescription: "Synthetic payroll deposit",
      },
    );
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: member.id,
        toPartyId: household.id,
        amount: 300,
        date: "2030-08-15",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [payrollInflow.id],
      },
      ctx.actor,
    );

    // Unrelated move from Devon Checking -> Devon Brokerage ("other"), both unlinked.
    const [{ entityId: checkingOutflowId }] = await Promise.all([
      createRepoEntity(ctx, "financialTransaction", {
        accountId: checking.id,
        kind: "account_transfer",
        status: "posted",
        amount: 300,
        transactionDate: "2030-08-16",
        rawDescription: "Transfer to Devon Brokerage",
      }),
      createRepoEntity(ctx, "financialTransaction", {
        accountId: brokerage.id,
        kind: "account_transfer",
        status: "posted",
        amount: -300,
        transactionDate: "2030-08-16",
        rawDescription: "Transfer from Devon Checking",
      }),
    ]);

    const result = await matchTransferPair(ctx.db, checkingOutflowId, {
      actor: ctx.actor,
    });
    expect(result).toEqual({
      kind: "noop",
      reason: "ambiguous_one_sided_transfer",
    });

    const [checkingLeg] = await unwrapDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, checkingOutflowId));
    expect(checkingLeg?.ledgerTransferId).toBeNull();
  });

  it("keeps a manually detached leg detached on subsequent matchTransferPair runs", async () => {
    const {
      account: brokerage,
      existingInflowId,
      transferEntityId,
    } = await seedOneSidedTransfer({
      memberName: "Ellis",
      accountName: "Ellis Brokerage",
      accountKind: "other",
      amount: 450,
      date: "2030-09-10",
      description: "Synthetic transfer from Ellis",
    });

    const { entityId: arrivingOutflowId } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: brokerage.id,
        kind: "account_transfer",
        status: "posted",
        amount: 450,
        transactionDate: "2030-09-10",
        rawDescription: "Synthetic transfer to Shared",
      },
    );

    const matched = await matchTransferPair(ctx.db, arrivingOutflowId, {
      actor: ctx.actor,
    });
    expect(matched.kind).toBe("matched");

    await updateTransferEvent(
      ctx.db,
      transferEntityId,
      {},
      [existingInflowId],
      ctx.actor,
    );

    const rematch = await matchTransferPair(ctx.db, arrivingOutflowId, {
      actor: ctx.actor,
    });
    expect(rematch).toEqual({
      kind: "noop",
      reason: "no_eligible_candidate",
    });

    const [detachedLeg] = await unwrapDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, arrivingOutflowId));
    expect(detachedLeg?.ledgerTransferId).toBeNull();

    // When the real replacement leg arrives, the detached leg must not block it.
    const { entityId: replacementOutflowId } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: brokerage.id,
        kind: "account_transfer",
        status: "posted",
        amount: 450,
        transactionDate: "2030-09-11",
        rawDescription: "Synthetic replacement transfer to Shared",
      },
    );
    const replaced = await matchTransferPair(ctx.db, replacementOutflowId, {
      actor: ctx.actor,
    });
    expect(replaced).toMatchObject({
      kind: "matched",
      outflowId: replacementOutflowId,
    });
  });

  it("refuses allocated, booked, void/expected, deleted-account, or same-account legs in linkConfirmedTransferPair and answerNeedsYouQuestion", async () => {
    const [{ output: memberA }, { output: memberB }] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Synthetic Linker A", kind: "member", notes: null },
        ctx.actor,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Synthetic Linker B", kind: "member", notes: null },
        ctx.actor,
      ),
    ]);
    const [{ output: acctA }, { output: acctB }, { output: closedAcct }] =
      await Promise.all([
        createRepoEntity(ctx, "financialAccount", {
          name: "Synthetic Linker Checking A",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: memberA.id,
        }),
        createRepoEntity(ctx, "financialAccount", {
          name: "Synthetic Linker Checking B",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: memberB.id,
        }),
        createRepoEntity(ctx, "financialAccount", {
          name: "Synthetic Linker Closed",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: memberB.id,
        }),
      ]);

    const mkLeg = (
      accountId: typeof acctA.id,
      amount: number,
      status: "posted" | "void" | "expected" = "posted",
    ) =>
      createRepoEntity(ctx, "financialTransaction", {
        accountId,
        kind: "account_transfer",
        status,
        amount,
        transactionDate: "2030-10-01",
        postedDate: status === "posted" ? "2030-10-01" : null,
        rawDescription: "Synthetic transfer candidate",
      });

    const cleanOut = await mkLeg(acctA.id, 90);
    const sameAcctIn = await mkLeg(acctA.id, -90);
    const voidIn = await mkLeg(acctB.id, -90, "void");
    const expectedIn = await mkLeg(acctB.id, -90, "expected");
    const allocatedIn = await mkLeg(acctB.id, -90);
    const bookedIn = await mkLeg(acctB.id, -90);
    const closedIn = await mkLeg(closedAcct.id, -90);

    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Linker Vendor",
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2030-10-01",
      purchaserOverrideId: memberB.id,
      defaultTrade: "other",
    });
    await unwrapDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: allocatedIn.entityId,
      purchaseId: pur.entityId,
      amountMinor: -9_000n,
      confirmsMerchant: false,
    });
    const bookedExp = await createRepoEntity(ctx, "expense", {
      name: "Synthetic Booked Leg",
      cost: -90,
      date: "2030-10-01",
      trade: "other",
    });
    await unwrapDb(ctx.db)
      .update(expense)
      .set({ bookingTransactionCode: bookedIn.output.id })
      .where(eq(expense.id, bookedExp.entityId));
    await unwrapDb(ctx.db)
      .update(financialAccount)
      .set({ deletedAt: new Date() })
      .where(eq(financialAccount.shortcode, closedAcct.id));

    const badCases: Array<[typeof cleanOut, RegExp]> = [
      [sameAcctIn, new RegExp(`Both legs are on account ${acctA.id}`)],
      [voidIn, new RegExp(`${voidIn.output.id} is void`)],
      [expectedIn, new RegExp(`${expectedIn.output.id} is expected`)],
      [
        allocatedIn,
        new RegExp(`${allocatedIn.output.id} has 1 live allocation`),
      ],
      [bookedIn, new RegExp(`${bookedIn.output.id} has 1 live booked Expense`)],
      [
        closedIn,
        new RegExp(
          `${closedIn.output.id} is on deleted account ${closedAcct.id}`,
        ),
      ],
    ];

    for (const [badLeg, expectedMsg] of badCases) {
      await expect(
        linkConfirmedTransferPair(
          ctx.db,
          {
            firstTransactionId: cleanOut.entityId,
            secondTransactionId: badLeg.entityId,
          },
          ctx.actor,
        ),
      ).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringMatching(expectedMsg),
      });
    }

    // Via answerNeedsYouQuestion (applyPairAction): refusal rolls back question answer and decision.
    const question = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `duplicate:transfer:${[cleanOut.entityId, allocatedIn.entityId].sort().join("|")}`,
      kind: "duplicate_or_conflict",
      clusterKey: "transfer-pair-test",
      prompt: "Are these two transactions legs of the same transfer?",
      primaryEntity: "financialTransaction",
      primaryEntityId: cleanOut.entityId,
      primaryShortcode: cleanOut.output.id,
      secondaryEntity: "financialTransaction",
      secondaryEntityId: allocatedIn.entityId,
      secondaryShortcode: allocatedIn.output.id,
      actions: [
        {
          id: "merge",
          label: "Link transfer",
          kind: "merge_same",
          payload: {},
        },
      ],
    });
    const questionId = question!.id;

    const decisionsBefore = (
      await unwrapDb(ctx.db).select({ id: decision.id }).from(decision)
    ).length;

    await expect(
      answerNeedsYouQuestion(ctx.db, ctx.actor, {
        questionId,
        actionId: "merge",
      }),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(
        new RegExp(`${allocatedIn.output.id} has 1 live allocation`),
      ),
    });

    const [questionAfter] = await unwrapDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, questionId));
    expect(questionAfter?.status).toBe("open");
    expect(
      await unwrapDb(ctx.db)
        .select({ id: ledgerTransfer.id })
        .from(ledgerTransfer),
    ).toHaveLength(0);
    expect(
      await unwrapDb(ctx.db).select({ id: decision.id }).from(decision),
    ).toHaveLength(decisionsBefore);
  });
});

describe("matchTransferPair with several legs waiting", () => {
  const ctx = withTestDb("mcp");

  /** One member's waiting legs: outflows leave checking, inflows reach savings. */
  async function seedWaitingLegs<const Name extends string>(
    legs: Record<Name, { side: "out" | "in"; date: string }>,
  ) {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Alex",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const ledgerPartyId = parseShortcodeFor("ledgerParty", member.shortcode);
    const createAccount = (name: string, accountType: "checking" | "savings") =>
      createRepoEntity(ctx, "financialAccount", {
        name,
        identity: { kind: "bank_account", accountType },
        ledgerPartyId,
      });
    const checking = await createAccount("Synthetic Checking", "checking");
    const savings = await createAccount("Synthetic Savings", "savings");

    const ids = new Map<string, string>();
    for (const name in legs) {
      const { side, date } = legs[name];
      const { entityId } = await createRepoEntity(ctx, "financialTransaction", {
        accountId: (side === "out" ? checking : savings).output.id,
        kind: "account_transfer",
        status: "posted",
        amount: side === "out" ? 100 : -100,
        transactionDate: date,
        rawDescription: `Synthetic transfer ${name}`,
      });
      ids.set(name, entityId);
    }
    return (name: Name) => ids.get(name)!;
  }

  const match = (transactionId: string) =>
    matchTransferPair(ctx.db, transactionId, { actor: ctx.actor });

  const strandingLegs = {
    o1: { side: "out", date: "2030-01-01" },
    o2: { side: "out", date: "2030-01-02" },
    i1: { side: "in", date: "2030-01-01" },
    i2: { side: "in", date: "2030-01-07" },
  } as const;

  it.each([
    { order: ["o2", "o1", "i1", "i2"] },
    { order: ["o1", "o2", "i1", "i2"] },
    { order: ["i1", "i2", "o2", "o1"] },
  ] as const)("pairs every leg when anchored $order", async ({ order }) => {
    const id = await seedWaitingLegs(strandingLegs);
    for (const name of order) await match(id(name));

    const legs = await unwrapDb(ctx.db)
      .select({
        id: financialTransaction.id,
        transferId: financialTransaction.ledgerTransferId,
      })
      .from(financialTransaction);
    const transferOf = new Map<string, string | null>(
      legs.map((leg) => [leg.id, leg.transferId]),
    );
    expect([...transferOf.values()]).not.toContain(null);
    expect(transferOf.get(id("o1"))).toBe(transferOf.get(id("i1")));
    expect(transferOf.get(id("o2"))).toBe(transferOf.get(id("i2")));
  });

  it("respects a distinct decision between two legs that are not the anchor", async () => {
    const id = await seedWaitingLegs(strandingLegs);
    await unwrapDb(ctx.db)
      .insert(decision)
      .values({
        channel: "identity",
        subject: `financialTransaction:${id("o1")}`,
        slot: "transferPair",
        other: `financialTransaction:${id("i1")}`,
        kind: "distinct",
        actorKind: "member",
      });

    // With o1–i1 refused, i1 is free for the closer o2.
    expect(await match(id("o2"))).toMatchObject({
      kind: "matched",
      outflowId: id("o2"),
      inflowId: id("i1"),
    });
  });

  it("writes nothing for an anchor whose only partner belongs to a closer leg", async () => {
    const id = await seedWaitingLegs({
      o1: { side: "out", date: "2030-01-01" },
      o2: { side: "out", date: "2030-01-02" },
      i1: { side: "in", date: "2030-01-01" },
    });

    expect(await match(id("o2"))).toEqual({
      kind: "noop",
      reason: "partner_pairs_with_another_leg",
    });
    expect(await unwrapDb(ctx.db).select().from(ledgerTransfer)).toEqual([]);

    expect(await match(id("o1"))).toMatchObject({
      kind: "matched",
      outflowId: id("o1"),
      inflowId: id("i1"),
    });
  });

  it("completes a one-sided transfer when a competing outflow has a legacy transferPair distinct decision in decision.field", async () => {
    const { output: partyA } = await createLedgerParty(
      ctx.db,
      { name: "Synthetic Sender", kind: "member", notes: null },
      ctx.actor,
    );
    const { output: partyB } = await createLedgerParty(
      ctx.db,
      { name: "Synthetic Receiver", kind: "member", notes: null },
      ctx.actor,
    );
    const acctOut = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Out Checking",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: partyA.id,
    });
    const acctIn = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic In Checking",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: partyB.id,
    });

    const transfer = await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: partyA.id,
        toPartyId: partyB.id,
        amount: 100,
        date: "2030-04-10",
        notes: null,
        evidenceTransactionIds: null,
        sourceClaims: null,
      },
      ctx.actor,
    );
    const existingInflow = await createRepoEntity(ctx, "financialTransaction", {
      accountId: acctIn.output.id,
      kind: "account_transfer",
      status: "posted",
      amount: -100,
      transactionDate: "2030-04-10",
      rawDescription: "Synthetic incoming transfer",
    });
    await unwrapDb(ctx.db)
      .update(financialTransaction)
      .set({
        ledgerTransferId: parseEntityId("ledgerTransfer", transfer.entityId),
      })
      .where(
        eq(
          financialTransaction.id,
          parseEntityId("financialTransaction", existingInflow.entityId),
        ),
      );

    const anchorOutflow = await createRepoEntity(ctx, "financialTransaction", {
      accountId: acctOut.output.id,
      kind: "account_transfer",
      status: "posted",
      amount: 100,
      transactionDate: "2030-04-10",
      rawDescription: "Synthetic matching outflow",
    });
    const competingOutflow = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: acctOut.output.id,
        kind: "account_transfer",
        status: "posted",
        amount: 100,
        transactionDate: "2030-04-11",
        rawDescription: "Synthetic unrelated competing outflow",
      },
    );

    // Legacy transferPair distinct decision stores the inflow only in `field` (`other` is null).
    await unwrapDb(ctx.db)
      .insert(decision)
      .values({
        channel: "identity",
        subject: `transferPair:${competingOutflow.entityId}`,
        slot: `financialTransaction:${existingInflow.entityId}`,
        field: `financialTransaction:${existingInflow.entityId}`,
        kind: "distinct",
        other: null,
        actorKind: "member",
      });

    expect(await match(anchorOutflow.entityId)).toMatchObject({
      kind: "matched",
      transferId: transfer.entityId,
      outflowId: anchorOutflow.entityId,
      inflowId: existingInflow.entityId,
    });
  });
});
