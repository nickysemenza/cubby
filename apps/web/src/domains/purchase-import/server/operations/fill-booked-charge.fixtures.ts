import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import type { withTestDb } from "tooling/test/test-setup";
import { expect, vi } from "vite-plus/test";

import { readEmailPurchaseLinks } from "~/domains/email/server/repo/email-purchase-links";
import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import { answerEmailPurchase } from "~/domains/purchase-import/server/repo/email-actions";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { deletePurchases } from "~/domains/purchase/server/repo/purchase";
import { undoRepairWrite } from "~/domains/retailer-capture/server/operations/save-order-page";
import { readUndoableWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { unwithdrawnMailEventSql } from "~/server/db/helpers/mail-event";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  orderMailEvent,
  purchase,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import { commitPurchaseImport, preparePurchaseImport } from "./import-orders";
import { resolveMail } from "./mail-tool";
import {
  bookedChargeFixture,
  mailSource,
  memberImportWorld,
  retainedMailFixture,
} from "./order-import.fixtures";

export const DAY = "2026-09-20";
export const ORDER = "SYNTHETIC-7001";
export const asks = { reason: "ORDER_IDENTITY_CANDIDATE" };

/** A charge nobody is named on. */
export const OWNERLESS = { purchaserOverrideId: null };

type TestContext = ReturnType<typeof withTestDb>;

/** One booked charge, the mails that may fill it, and what a member answers.
 * Test files share one fork, so this holds no hooks and no module state: each
 * file passes the `ctx` of its own `withTestDb()` and gets its own mocks. */
export function bookedChargeWorldFixture(ctx: TestContext) {
  const attribution = vi.fn<DecisionPort>(async () => ({
    answers: {
      selection: {
        type: "choice",
        choice: "c0",
        confidence: 0.97,
        probabilities: { c0: 0.97, c1: 0.01, c2: 0.01 },
      },
    },
  }));

  async function world() {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const charge = (
      own: Partial<typeof purchase.$inferInsert> = {},
      amount = 40,
      date = DAY,
    ) =>
      bookedChargeFixture(ctx.db, ctx.actor, {
        party,
        vendor,
        amount,
        date,
        own,
      });
    /** One order mail in its own delegated Run. */
    const mail = async (
      messageId: string,
      {
        order = {},
        text = "Workshop admission $30.00\nWorkshop kit $10.00\nOrder total $40.00",
        openTotal = false,
        sender,
        subject,
        distinct,
        target,
        member = false,
        cited = false,
        by: reader = party,
        threadId,
        receivedAt = new Date(`${DAY}T18:00:00Z`),
      }: {
        order?: Partial<ExtractedOrderCandidate>;
        text?: string;
        openTotal?: boolean | "unpriced_itemization";
        sender?: string;
        subject?: string;
        distinct?: () => Parameters<
          typeof preparePurchaseImport
        >[1]["orders"][number]["distinctFromPurchases"];
        target?: Awaited<ReturnType<typeof charge>>;
        /** Who prepares and commits: Pi, a member, or Pi and then a member. */
        member?: boolean | "commits";
        /** Cubby's index found no order number in this mail. */
        cited?: boolean;
        /** Whose mailbox it came to. */
        by?: typeof party;
        threadId?: string;
        receivedAt?: Date;
      } = {},
    ) => {
      const bodyText = `Synthetic ${messageId}\nOrder number: ${ORDER}\n${text}`;
      const { orderId = ORDER } = order;
      const retained = await retainedMailFixture(ctx.db, {
        ledgerPartyId: reader.id,
        orderKeys: orderId && !cited ? [normalizeOrderKey(orderId)] : [],
        messageId,
        checksum: await sha256Hex(bodyText),
        bodyText,
        receivedAt,
        sender,
        subject,
        threadId,
      });
      const start = async (): Promise<ActorContext & { runId: RunId }> => {
        const run = await insertWithShortcode(ctx.db, "run", {
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "running",
          trigger: "discovery",
          ledgerPartyId: reader.id,
          actorUserId: ctx.actor.userId,
          actorName: reader.name,
          actorEmail: "synthetic@example.test",
          actorLedgerPartyShortcode: reader.shortcode,
          actorLedgerPartyName: reader.name,
          actorLedgerPartyKind: "member",
          input: mailResearchRunInput.parse({
            kind: "mail_research",
            sources: [
              { orderMailId: retained.id, checksum: retained.rawChecksum },
            ],
          }),
        });
        await getDb(ctx.db)
          .update(emailTable)
          .set({ runId: run.id, status: "researching" })
          .where(eq(emailTable.orderMailId, retained.id));
        return { ...ctx.actor, agentId: "pi:synthetic", runId: run.id };
      };
      let pi = await start();
      const by = (step: "prepares" | "commits") =>
        member === true || member === step ? ctx.actor : pi;
      const candidate: ExtractedOrderCandidate = {
        orderId: ORDER,
        orderedAt: `${DAY}T18:00:00Z`,
        merchant: vendor.name,
        currency: "USD",
        printedGrandTotal: 40,
        lines: [
          { title: "Workshop admission", amount: 30, lineKind: "principal" },
          { title: "Workshop kit", amount: 10, lineKind: "principal" },
        ],
        payments: [],
        ...order,
      };
      const lineIds = candidate.lines.map((_, at) => `${messageId}:${at}`);
      // A Run prepares a stale order again under its own IDs, marked `anew`.
      const prepare = (anew = "") =>
        preparePurchaseImport(
          ctx.db,
          {
            _runExecution: {
              runId: pi.runId,
              operationId: `p:${messageId}${anew}`,
            },
            orders: [
              {
                stableOrderId: messageId + anew,
                itemOperationId: `i:${messageId}${anew}`,
                vendorId: vendor.shortcode,
                source: mailSource(retained),
                evidenceChecksum: retained.rawChecksum,
                extractionRevision: "synthetic@1",
                extraction: openTotal
                  ? {
                      status: "needs_review",
                      reason: openTotal === true ? "open_total" : openTotal,
                      detail: "Synthetic items leave part of the total open.",
                      candidate,
                    }
                  : { status: "ready", candidate },
                lineIds,
                distinctFromPurchases: distinct?.(),
                targetPurchaseId:
                  target && parseShortcodeFor("purchase", target.shortcode),
                primaryDocumentImageId: null,
                screenshotImageId: null,
              },
            ],
          },
          by("prepares"),
          attribution,
        );
      const commit = async (anew = "") =>
        (
          await commitPurchaseImport(
            ctx.db,
            {
              _runExecution: {
                runId: pi.runId,
                operationId: `c:${messageId}${anew}`,
              },
              prepareOperationId: `p:${messageId}${anew}`,
              defaultTrade: "other",
              resolutions: lineIds.map((stableLineId) => ({
                stableOrderId: messageId + anew,
                stableLineId,
                resolution: { kind: "expense_only" as const },
              })),
            },
            by("commits"),
          )
        ).items[0];
      const send = async () => {
        await prepare();
        return commit();
      };
      /** The same mail, admitted again in a new Run. */
      const again = async () => {
        pi = await start();
        return send();
      };
      /** Pi leaves the mail open, as it does when an import is refused. */
      const leaveOpen = (
        category:
          | "missing_evidence"
          | "member_decision"
          | "transient_failure" = "member_decision",
        question?: "purchase_link",
      ) =>
        resolveMail(
          ctx.db,
          {
            mailboxId: retained.mailboxId,
            messageId: retained.messageId,
            checksum: retained.rawChecksum,
            disposition: {
              kind: "unresolved",
              category,
              reason: "Synthetic: the import was refused.",
              question,
              ...((category === "missing_evidence" || question) && {
                waitingOn: {
                  kind: "order" as const,
                  orderId: ORDER,
                  vendorId: vendor.shortcode,
                },
              }),
            },
          },
          pi,
        );
      const readmit = async () => {
        pi = await start();
      };
      const runId = () => pi.runId;
      return {
        retained,
        prepare,
        commit,
        send,
        again,
        leaveOpen,
        readmit,
        runId,
      };
    };
    /** Everything a fill may touch, without its bookkeeping timestamps. */
    const books = async () => {
      const db = getDb(ctx.db);
      const live = <T extends { updatedAt: unknown }>(rows: T[]) =>
        rows.map((row) => ({ ...row, updatedAt: null as unknown }));
      return {
        purchases: live(
          await db
            .select()
            .from(purchase)
            .where(notDeleted(purchase))
            .orderBy(asc(purchase.id)),
        ),
        expenses: live(
          await db
            .select()
            .from(expense)
            .where(notDeleted(expense))
            .orderBy(asc(expense.id)),
        ),
        allocations: live(
          await db
            .select()
            .from(financialTransactionAllocation)
            .orderBy(asc(financialTransactionAllocation.id)),
        ),
        charges: live(
          await db
            .select()
            .from(financialTransaction)
            .orderBy(asc(financialTransaction.id)),
        ),
        questions: await db
          .select({ id: needsYouQuestion.id, status: needsYouQuestion.status })
          .from(needsYouQuestion)
          .orderBy(asc(needsYouQuestion.id)),
      };
    };
    /** What the mails themselves say about their order. */
    const mails = async () => ({
      emails: await getDb(ctx.db)
        .select({
          status: emailTable.status,
          outcome: emailTable.latestOutcome,
          link: emailTable.linkState,
        })
        .from(emailTable)
        .orderBy(asc(emailTable.createdAt)),
      /** The order numbers their events still prove. */
      orders: await getDb(ctx.db)
        .select({ orderId: orderMailEvent.orderId })
        .from(orderMailEvent)
        .where(
          and(
            isNotNull(orderMailEvent.orderId),
            unwithdrawnMailEventSql(sql`${orderMailEvent.id}`),
          ),
        ),
    });
    const undo = async (target: { shortcode: string }) => {
      const writes = await readUndoableWrites(
        ctx.db,
        party.id,
        target.shortcode as Parameters<typeof readUndoableWrites>[2],
      );
      expect(writes).toHaveLength(1);
      await undoRepairWrite(ctx.db, ctx.actor, party.id, {
        purchaseShortcode: target.shortcode,
        receiptRef: writes[0]!.receiptRef,
      });
    };
    /** Who owns every card, who holds it, and who else may use it. */
    const cardOf = async (
      owner: "household" | "another" | "this",
      holder: "household" | "another" | "this" | null,
      user?: "this" | "guest" | "third" | "unmatched",
      validTo: string | null = null,
    ) => {
      const [another, household, guest, third] = [
        await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic other member",
          kind: "member",
        }),
        await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic household",
          kind: "household",
        }),
        await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic guest",
          kind: "guest",
        }),
        await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic third member",
          kind: "member",
        }),
      ];
      const parties = {
        another,
        household,
        guest,
        third,
        this: party,
        unmatched: { shortcode: parseShortcodeFor("ledgerParty", "LPY-ZZZZZ") },
      };
      await getDb(ctx.db)
        .update(financialAccount)
        .set({
          ledgerPartyId: parties[owner].id,
          primaryCardholderId: holder && parties[holder].id,
          authorizedUsers: user
            ? [
                {
                  ledgerPartyId: parties[user].shortcode,
                  validFrom: null,
                  validTo,
                },
              ]
            : [],
        });
      return parties;
    };
    return { party, vendor, charge, cardOf, mail, books, mails, undo };
  }

  type World = Awaited<ReturnType<typeof world>>;
  const identities = () =>
    getDb(ctx.db).$count(decision, eq(decision.channel, "identity"));

  /** A decision that this mail belongs, or not, to that Purchase. */
  const decide = async (
    order: Awaited<ReturnType<World["mail"]>>,
    target: { id: PurchaseId },
    choice: "linked" | "dismissed" | "distinct",
    proposedBy: "member" | "agent" | "heuristic",
    sourceKey = "synthetic-decided",
  ) => {
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: order.retained.id,
        event: "placed",
        orderId: null,
        sourceKey,
      })
      .onConflictDoUpdate({
        target: [orderMailEvent.orderMailId, orderMailEvent.sourceKey],
        set: { event: "placed" },
      })
      .returning();
    await seedEmailLinkDecision(ctx.db, {
      eventId: event!.id,
      purchaseId: target.id,
      decision: choice,
      evidenceChecksum: order.retained.rawChecksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy,
    });
  };

  const removePurchase = async (code: string) => {
    const lines = await getDb(ctx.db)
      .select({ code: expense.shortcode })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .where(and(eq(purchase.shortcode, code), notDeleted(expense)));
    await deleteExpensesWithPurchaseEffects(
      ctx.db,
      lines.map((line) => parseShortcodeFor("expense", line.code)),
      ctx.actor,
    );
    await deletePurchases(
      ctx.db,
      [parseShortcodeFor("purchase", code)],
      ctx.actor,
    );
  };
  type Mail = Awaited<ReturnType<World["mail"]>>;
  const offers = async (order: Mail) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, order.retained.id));
    const links = await readEmailPurchaseLinks(
      ctx.db,
      [parseEntityId("email", row!.id)],
      null,
    );
    return { row: row!, links: links.get(row!.id) ?? [] };
  };
  const states = async (order: Mail) => {
    const { row, links } = await offers(order);
    return {
      outcome: row.latestOutcome,
      links: links.map((link) => [link.purchaseId, link.state]),
    };
  };
  /** What the member's button for this charge sends now. */
  const press = async (
    order: Mail,
    target: { shortcode: string },
    decision: "linked" | "distinct" | "dismissed",
  ) => {
    const { row, links } = await offers(order);
    const link = links.find((each) => each.purchaseId === target.shortcode)!;
    return {
      id: parseShortcodeFor("email", row.shortcode),
      purchaseId: link.purchaseId,
      expectedChecksum: order.retained.rawChecksum,
      choiceBasis: link.choiceBasis!,
      decision,
    };
  };
  const decideCharge = async (
    order: Mail,
    target: { shortcode: string },
    decision: "linked" | "distinct" | "dismissed",
    ports?: Parameters<typeof answerEmailPurchase>[3],
  ) =>
    answerEmailPurchase(
      ctx.db,
      await press(order, target, decision),
      ctx.actor,
      ports,
    );
  const answer = async (
    order: Mail,
    target: { shortcode: string },
    decision: "linked" | "distinct" | "dismissed",
    rereads = 1,
  ) => {
    const launch = vi.fn(async () => []);
    await decideCharge(order, target, decision, { launch });
    expect(launch).toHaveBeenCalledTimes(rereads);
    if (rereads) await order.readmit();
  };

  return {
    world,
    identities,
    decide,
    removePurchase,
    offers,
    states,
    press,
    decideCharge,
    answer,
  };
}

export type World = Awaited<
  ReturnType<ReturnType<typeof bookedChargeWorldFixture>["world"]>
>;
