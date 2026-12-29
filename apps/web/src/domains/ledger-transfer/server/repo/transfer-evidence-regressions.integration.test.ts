import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, inArray } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { financialAccount, financialTransaction } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import {
  linkConfirmedTransferPair,
  matchTransferPair,
} from "./match-transfer-pair";
import { createTransferEvent, updateTransferEvent } from "./transfer-mutations";

describe("Transfer evidence edits and confirmation", () => {
  const ctx = withTestDb("mcp");
  const amount = 4200n;
  const date = "2030-01-12";

  async function seedLegs(kind: "purchase" | "account_transfer") {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const addLeg = async (label: string, amountMinor: bigint) => {
      const { output: account } = await createRepoEntity(
        ctx,
        "financialAccount",
        {
          name: label,
          identity: { kind: "bank_account", accountType: "checking" },
          ledgerPartyId: party.shortcode,
        },
      );
      return createRepoEntity(ctx, "financialTransaction", {
        accountId: account.id,
        kind: kind === "purchase" && amountMinor < 0n ? "refund" : kind,
        status: "posted",
        amount: minorToMoney(amountMinor),
        transactionDate: date,
        rawDescription: "Synthetic movement",
      });
    };
    const first = await addLeg("Synthetic checking A", amount);
    const second = await addLeg("Synthetic checking B", -amount);
    return { partyId: party.id, first, second, addLeg };
  }

  it("remembers the detached original pair without suppressing unrelated pairs", async () => {
    const { partyId, first, second, addLeg } =
      await seedLegs("account_transfer");
    const transferId = await createTransferEvent(
      ctx.db,
      { fromPartyId: partyId, toPartyId: partyId, amount, date },
      [first.entityId, second.entityId],
      ctx.actor,
    );
    await updateTransferEvent(ctx.db, transferId, {}, [], ctx.actor);
    await updateTransferEvent(ctx.db, transferId, {}, [], ctx.actor);
    expect(
      await matchTransferPair(ctx.db, first.entityId, { actor: ctx.actor }),
    ).toMatchObject({ kind: "noop" });

    await updateTransferEvent(
      ctx.db,
      transferId,
      {},
      [first.entityId, second.entityId],
      ctx.actor,
    );
    const nextFirst = await addLeg("Synthetic checking C", amount);
    const nextSecond = await addLeg("Synthetic checking D", -amount);
    await updateTransferEvent(
      ctx.db,
      transferId,
      {},
      [nextFirst.entityId, nextSecond.entityId],
      ctx.actor,
    );

    const expected = [first.entityId, second.entityId]
      .sort()
      .map((id) => `financialTransaction:${id}`);
    const distinct = await unwrapDb(ctx.db)
      .select({ subject: decision.subject, other: decision.other })
      .from(decision)
      .where(
        and(eq(decision.channel, "identity"), eq(decision.kind, "distinct")),
      );
    expect(distinct).toEqual([
      { subject: expected[0], other: expected[1] },
      { subject: expected[0], other: expected[1] },
    ]);
  });

  it("dismisses the pair card when the missing leg is attached by edit", async () => {
    const { partyId, first, second } = await seedLegs("account_transfer");
    const transferId = await createTransferEvent(
      ctx.db,
      { fromPartyId: partyId, toPartyId: partyId, amount, date },
      [first.entityId],
      ctx.actor,
    );
    const dedupeKey = `duplicate:transfer:${[first.entityId, second.entityId].sort().join("|")}`;
    await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey,
      kind: "duplicate_or_conflict",
      clusterKey: "synthetic-transfer",
      prompt: "Link these transfer legs?",
      primaryEntity: "financialTransaction",
      primaryEntityId: first.entityId,
      primaryShortcode: first.output.id,
      actions: [
        {
          id: "merge",
          label: "Link transfer",
          kind: "merge_same",
          payload: {},
        },
      ],
    });

    await updateTransferEvent(
      ctx.db,
      transferId,
      {},
      [first.entityId, second.entityId],
      ctx.actor,
    );
    const [question] = await unwrapDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, dedupeKey));
    expect(question?.status).toBe("dismissed");
  });

  it("does not complete historical transfer evidence whose account owner disagrees", async () => {
    const { partyId, first, second } = await seedLegs("account_transfer");
    await createTransferEvent(
      ctx.db,
      {
        fromPartyId: partyId,
        toPartyId: partyId,
        amount,
        date,
      },
      [second.entityId],
      ctx.actor,
    );
    const otherParty = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic household",
      kind: "household",
    });
    const [leg] = await unwrapDb(ctx.db)
      .select({ accountId: financialTransaction.accountId })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, second.entityId));
    await unwrapDb(ctx.db)
      .update(financialAccount)
      .set({ ledgerPartyId: otherParty.id })
      .where(eq(financialAccount.id, leg!.accountId));

    expect(
      await matchTransferPair(ctx.db, first.entityId, { actor: ctx.actor }),
    ).toMatchObject({ kind: "noop", reason: "no_eligible_candidate" });
  });

  it("classifies both confirmed legs before linking them", async () => {
    const { first, second } = await seedLegs("purchase");
    const ids = [first.entityId, second.entityId];
    await unwrapDb(ctx.db)
      .update(financialTransaction)
      .set({ proofTier: "assumed" })
      .where(inArray(financialTransaction.id, ids));

    const result = await withMoneyLock(ctx.db, (tx) =>
      linkConfirmedTransferPair(
        tx,
        {
          firstTransactionId: first.entityId,
          secondTransactionId: second.entityId,
        },
        ctx.actor,
      ),
    );
    const legs = await unwrapDb(ctx.db)
      .select({
        kind: financialTransaction.kind,
        proofTier: financialTransaction.proofTier,
        owner: financialTransaction.ledgerTransferId,
      })
      .from(financialTransaction)
      .where(
        inArray(financialTransaction.id, [first.entityId, second.entityId]),
      );
    expect(legs).toEqual(
      Array.from({ length: 2 }, () => ({
        kind: "account_transfer",
        proofTier: "member_pinned",
        owner: result.transferId,
      })),
    );
  });
});
