import { parseShortcodeFor } from "@cubby/schemas/identifiers";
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
    // The result names the code that was stored.
    expect(result).toMatchObject({
      kind: "matched",
      transferShortcode: booked!.shortcode,
    });
  });
});

describe("matchTransferPair one-sided transfer completion", () => {
  const ctx = withTestDb("mcp");

  it("uniquely attaches the missing leg onto an existing one-sided cross-party transfer including brokerage accounts", async () => {
    const [{ output: member }, { output: household }] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Alex", kind: "member", notes: null },
        ctx.actor,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Household", kind: "household", notes: null },
        ctx.actor,
      ),
    ]);

    const [{ output: brokerage }, { output: sharedChecking }] =
      await Promise.all([
        createRepoEntity(ctx, "financialAccount", {
          name: "Alex Brokerage Cash",
          identity: { kind: "other" },
          ledgerPartyId: member.id,
        }),
        createRepoEntity(ctx, "financialAccount", {
          name: "Shared Checking",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: household.id,
        }),
      ]);

    const { output: existingInflow } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -250,
        transactionDate: "2030-05-10",
        rawDescription: "Synthetic transfer from Alex Brokerage",
      },
    );
    const { output: transfer, entityId: transferEntityId } =
      await createLedgerTransfer(
        ctx.db,
        {
          fromPartyId: member.id,
          toPartyId: household.id,
          amount: 250,
          date: "2030-05-10",
          notes: null,
          sourceClaims: null,
          evidenceTransactionIds: [existingInflow.id],
        },
        ctx.actor,
      );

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
    const [{ output: member }, { output: household }] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Blair", kind: "member", notes: null },
        ctx.actor,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Household", kind: "household", notes: null },
        ctx.actor,
      ),
    ]);

    const [{ output: checking }, { output: sharedChecking }] =
      await Promise.all([
        createRepoEntity(ctx, "financialAccount", {
          name: "Blair Checking",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: member.id,
        }),
        createRepoEntity(ctx, "financialAccount", {
          name: "Shared Checking",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: household.id,
        }),
      ]);

    const { output: existingInflow } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -500,
        transactionDate: "2030-06-11",
        rawDescription: "Synthetic transfer from Blair",
      },
    );
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: member.id,
        toPartyId: household.id,
        amount: 500,
        date: "2030-06-11",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [existingInflow.id],
      },
      ctx.actor,
    );

    const [{ entityId: firstOutflowId }] = await Promise.all([
      createRepoEntity(ctx, "financialTransaction", {
        accountId: checking.id,
        kind: "account_transfer",
        status: "posted",
        amount: 500,
        transactionDate: "2030-06-10",
        rawDescription: "Synthetic duplicate transfer 1",
      }),
      createRepoEntity(ctx, "financialTransaction", {
        accountId: checking.id,
        kind: "account_transfer",
        status: "posted",
        amount: 500,
        transactionDate: "2030-06-10",
        rawDescription: "Synthetic duplicate transfer 2",
      }),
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
    const [{ output: member }, { output: household }] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Casey", kind: "member", notes: null },
        ctx.actor,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Household", kind: "household", notes: null },
        ctx.actor,
      ),
    ]);

    const [{ output: checking }, { output: sharedChecking }] =
      await Promise.all([
        createRepoEntity(ctx, "financialAccount", {
          name: "Casey Checking",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: member.id,
        }),
        createRepoEntity(ctx, "financialAccount", {
          name: "Shared Checking",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: household.id,
        }),
      ]);

    const { output: existingInflow, entityId: existingInflowId } =
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -320,
        transactionDate: "2030-07-10",
        rawDescription: "Synthetic transfer from Casey",
      });
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: member.id,
        toPartyId: household.id,
        amount: 320,
        date: "2030-07-10",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [existingInflow.id],
      },
      ctx.actor,
    );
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
    const [{ output: member }, { output: household }] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Ellis", kind: "member", notes: null },
        ctx.actor,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Household", kind: "household", notes: null },
        ctx.actor,
      ),
    ]);

    const [{ output: brokerage }, { output: sharedChecking }] =
      await Promise.all([
        createRepoEntity(ctx, "financialAccount", {
          name: "Ellis Brokerage",
          identity: { kind: "other" },
          ledgerPartyId: member.id,
        }),
        createRepoEntity(ctx, "financialAccount", {
          name: "Shared Checking",
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: household.id,
        }),
      ]);

    const { output: existingInflow, entityId: existingInflowId } =
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -450,
        transactionDate: "2030-09-10",
        rawDescription: "Synthetic transfer from Ellis",
      });
    const { entityId: transferEntityId } = await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: member.id,
        toPartyId: household.id,
        amount: 450,
        date: "2030-09-10",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [existingInflow.id],
      },
      ctx.actor,
    );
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

    // Member detaches the leg back to a 1-leg transfer.
    await updateTransferEvent(
      ctx.db,
      transferEntityId,
      {},
      [existingInflowId],
      ctx.actor,
    );

    // Subsequent matcher run must respect the detach and NOT re-link.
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
      kind: "account_transfer" | "purchase" = "account_transfer",
    ) =>
      createRepoEntity(ctx, "financialTransaction", {
        accountId,
        kind,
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
      [sameAcctIn, new RegExp(`both on account ${acctA.id}`)],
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
