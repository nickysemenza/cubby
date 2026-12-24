/**
 * Failures: a mail books its order a second time beside the charge that paid
 * it; it fills a charge when another could be meant, when a member changed or
 * refused it, or when it is not the same member's; the fill moves money or a
 * date; its undo does not restore the charge exactly, or a later mail of the
 * same order undoes the undo.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import {
  mailResearchRunInput,
  MAIL_IMPORT_SKILL_REVISION,
} from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  memberChosenCharge,
  reconcileEmailStates,
} from "~/domains/email/server/repo/email-purchase-decision";
import {
  offerPurchases,
  readEmailPurchaseLinks,
} from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmails } from "~/domains/email/server/repo/reconcile-email";
import { emailReviewReport } from "~/domains/email/server/repo/report-email";
import {
  deleteExpensesWithPurchaseEffects,
  updateExpense,
} from "~/domains/expense/server/repo/crud";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { corroboratesOrderId } from "~/domains/purchase-import/server/policy/mail-order-proof";
import { answerEmailPurchase } from "~/domains/purchase-import/server/repo/email-actions";
import { reviewImportEvidence } from "~/domains/purchase-import/server/repo/findings";
import { importPendingEmails } from "~/domains/purchase-import/server/repo/mail-import-run";
import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import {
  deletePurchases,
  updatePurchase,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { undoRepairWrite } from "~/domains/retailer-capture/server/operations/save-order-page";
import { setRepairWritesSwitch } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { readUndoableWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import {
  importReviewColumns,
  importReviewHistory,
} from "~/domains/run/server/repo/import-review-read";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import { unwithdrawnMailEventSql } from "~/server/db/helpers/mail-event";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  account,
  email as emailTable,
  expense,
  externalSource,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  orderMail,
  orderMailEvent,
  purchase,
  run,
  sourceOrderObservation,
  spendingCategory,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { AppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { fixtureComputes } from "~/server/testing/derived-refresh";

import { commitPurchaseImport, preparePurchaseImport } from "./import-orders";
import { resolveMail } from "./mail-tool";
import {
  bookedChargeFixture,
  mailSource,
  memberImportWorld,
  retainedMailFixture,
} from "./order-import.fixtures";

const DAY = "2026-09-20";
const ORDER = "SYNTHETIC-7001";
const asks = { reason: "ORDER_IDENTITY_CANDIDATE" };
const stale = { reason: "PURCHASE_IMPORT_PREPARATION_STALE" };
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

/** A charge nobody is named on. */
const OWNERLESS = { purchaserOverrideId: null };

describe("an order mail whose charge is already booked", () => {
  const ctx = withTestDb();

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

  it("fills the one charge it fits and changes no money or date", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const order = await w.mail("order");

    expect(await order.send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    const filled = await w.books();
    expect(filled.purchases).toEqual([
      {
        ...before.purchases[0],
        orderId: ORDER,
        statedTotal: 4000n,
        vendorAccountId: expect.any(String),
      },
    ]);
    expect(filled.expenses.map(({ name, cost }) => [name, cost])).toEqual(
      expect.arrayContaining([
        ["Workshop admission", 3000n],
        ["Workshop kit", 1000n],
      ]),
    );
    expect(filled.expenses).toHaveLength(2);
    expect(filled.allocations).toEqual(before.allocations);
    expect(filled.charges).toEqual(before.charges);

    // The same order's next mail finds the order by its number.
    expect(await (await w.mail("again")).send()).toMatchObject({
      purchaseId: target.shortcode,
    });
    expect(await w.books()).toEqual(filled);
  });

  it("restores the charge exactly, and no later mail fills it again", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    await (await w.mail("order")).send();
    await w.undo(target);
    expect(await w.books()).toEqual(before);

    await expect((await w.mail("later")).send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("fills a charge without an owner on a shared card, and restores it", async () => {
    const w = await world();
    const target = await w.charge(OWNERLESS);
    await w.cardOf("household", "another", "this");
    const before = await w.books();
    expect(await (await w.mail("order")).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    const [filled] = (await w.books()).purchases;
    expect(filled).toMatchObject({ orderId: ORDER, purchaserOverrideId: null });
    const [account] = await getDb(ctx.db)
      .select({ id: vendorAccount.id, member: vendorAccount.ledgerPartyId })
      .from(vendorAccount);
    expect(account).toEqual({
      id: filled!.vendorAccountId,
      member: w.party.id,
    });
    await w.undo(target);
    expect(await w.books()).toEqual(before);
  });

  it.each<[string, Parameters<World["cardOf"]>]>([
    ["another's card this member may use", ["another", "another", "this"]],
    [
      "another's card this member might use until that day",
      ["another", "another", "this", DAY],
    ],
    ["this member's own card", ["this", "this"]],
    ["the household's card", ["household", "household"]],
    ["a household card without a holder", ["household", null]],
  ])("fills a charge without an owner on %s", async (_, card) => {
    const w = await world();
    const target = await w.charge(OWNERLESS);
    await w.cardOf(...card);
    expect(await (await w.mail("order")).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
  });

  it.each(["before", "after"])(
    "gives a charge without an owner to one member, when the other prepares %s",
    async (when) => {
      const w = await world();
      const target = await w.charge(OWNERLESS);
      const { another } = await w.cardOf("household", "another", "this");
      const mine = await w.mail("mine");
      const theirs = await w.mail("theirs", {
        by: another,
        order: { orderId: "SYNTHETIC-7002" },
        text: "Order total $40.00",
      });
      if (when === "before") await theirs.prepare();
      expect(await mine.send()).toMatchObject({
        purchaseId: target.shortcode,
      });
      const filled = await w.books();
      await expect(
        when === "before" ? theirs.commit() : theirs.send(),
      ).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(filled);
    },
  );

  it("takes back all the mail said, and reopens what the fill closed", async () => {
    const w = await world();
    const target = await w.charge();
    const ask = (
      dedupeKey: string,
      kind: "world_anomaly" | "duplicate_or_conflict",
    ) =>
      upsertNeedsYouQuestion(ctx.db, {
        dedupeKey,
        kind,
        urgency: "alert",
        clusterKey: dedupeKey,
        prompt: "Synthetic question?",
        primaryEntity: "purchase",
        primaryEntityId: target.id,
        primaryShortcode: target.shortcode,
        memberPartyId: w.party.id,
        actions: [],
      });
    await ask("synthetic:open", "world_anomaly");
    await ask("synthetic:answered", "duplicate_or_conflict");
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({ status: "dismissed" })
      .where(eq(needsYouQuestion.dedupeKey, "synthetic:answered"));
    const before = await w.books();
    const order = await w.mail("order");
    await order.send();
    expect(await w.mails()).toEqual({
      emails: [{ status: "completed", outcome: "imported", link: "linked" }],
      orders: [{ orderId: ORDER }],
    });

    await w.undo(target);
    const undone = {
      emails: [
        { status: "unsettled", outcome: "needs_member", link: "suggested" },
      ],
      orders: [],
    };
    expect(await w.books()).toEqual(before);
    expect(await w.mails()).toEqual(undone);

    // Nothing that looks again by itself fills it: not its kept evidence, and
    // not the same mail in a new Run.
    const evidence = await getDb(ctx.db).select().from(sourceOrderObservation);
    expect(await settleOrderEvidence(ctx.db, evidence)).toMatchObject([
      { status: "waiting" },
    ]);
    await expect(order.again()).rejects.toMatchObject({
      reason: "MAIL_MEMBER_DECISION_REQUIRED",
    });
    expect(await w.books()).toEqual(before);
  });

  it("fills by an order without a number once, and asks after its undo", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const unnumbered = { order: { orderId: null } };
    expect(await (await w.mail("order", unnumbered)).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    const filled = await w.books();
    expect(filled.purchases).toMatchObject([{ id: target.id, orderId: null }]);
    await expect(
      (await w.mail("second", unnumbered)).send(),
    ).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(filled);
    await w.undo(target);
    await expect(
      (await w.mail("third", unnumbered)).send(),
    ).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("fills a charge whose defaults a member set, and keeps them", async () => {
    const w = await world();
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic project",
    });
    const kept = {
      purchaserOverrideId: w.party.id,
      defaultProjectId: project.id,
      defaultTrade: "plumbing" as const,
    };
    const target = await w.charge(kept);
    await logAuditEntry(ctx.db, ctx.actor, {
      entityKind: "purchase",
      entityId: target.id,
      action: "update",
      changes: {
        purchaserOverrideId: { from: null, to: w.party.id },
        defaultProjectId: { from: null, to: project.id },
        defaultTrade: { from: "other", to: "plumbing" },
      },
    });
    const before = await w.books();
    await (await w.mail("order")).send();
    expect((await w.books()).purchases).toMatchObject([
      { id: target.id, orderId: ORDER, ...kept },
    ]);
    await w.undo(target);
    expect(await w.books()).toEqual(before);
  });

  /** A booked charge, and a member's edit of its one line. */
  async function editedCharge() {
    const w = await world();
    const target = await w.charge();
    const [line] = (await w.books()).expenses;
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic hobbies",
    });
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic project",
    });
    const choices = {
      spendingCategoryId: parseShortcodeFor(
        "spendingCategory",
        category.shortcode,
      ),
      projectId: parseShortcodeFor("project", project.shortcode),
    };
    const change = (data: Parameters<typeof updateExpense>[2]) =>
      updateExpense(
        ctx.db,
        parseShortcodeFor("expense", line!.shortcode),
        data,
        ctx.actor,
      );
    return { w, target, category, project, choices, change };
  }

  it.each([
    ["category", ["spendingCategoryId"]],
    ["project", ["projectId"]],
    ["category and project", ["spendingCategoryId", "projectId"]],
  ] as const)(
    "gives every item the %s a member chose for the charge",
    async (_what, fields) => {
      const { w, target, category, project, choices, change } =
        await editedCharge();
      await change(
        Object.fromEntries(fields.map((field) => [field, choices[field]])),
      );
      const before = await w.books();
      const order = await w.mail("order", {
        order: {
          lines: [
            { title: "Workshop admission", amount: 25, lineKind: "principal" },
            { title: "Workshop kit", amount: 10, lineKind: "principal" },
            { title: "Tax", amount: 5, lineKind: "tax" },
          ],
        },
        text: "Workshop admission $25.00\nWorkshop kit $10.00\nTax $5.00\nOrder total $40.00",
      });
      expect(await order.send()).toMatchObject({
        outcome: "updated",
        purchaseId: target.shortcode,
      });
      const chosen = {
        spendingCategoryId: category.id,
        projectId: project.id,
      };
      const none = { spendingCategoryId: null, projectId: null };
      const kept = Object.fromEntries(
        fields.map((field) => [field, chosen[field]]),
      );
      const filled = await w.books();
      expect(
        filled.expenses
          .map(({ name, spendingCategoryId, projectId }) => ({
            name,
            spendingCategoryId,
            projectId,
          }))
          .toSorted((one, other) => one.name.localeCompare(other.name)),
      ).toEqual([
        { name: "Tax", ...none },
        { name: "Workshop admission", ...none, ...kept },
        { name: "Workshop kit", ...none, ...kept },
      ]);
      const decided = await getDb(ctx.db)
        .select({ slot: decision.slot, by: decision.actorKind })
        .from(decision)
        .where(
          inArray(
            decision.subject,
            filled.expenses.map(({ id }) => `expense:${id}`),
          ),
        );
      expect(decided.toSorted((a, b) => a.slot.localeCompare(b.slot))).toEqual(
        expect.arrayContaining(fields.map((slot) => ({ slot, by: "member" }))),
      );
      await w.undo(target);
      expect(await w.books()).toEqual(before);
      // The restored line still has the choice, and still says who made it.
      await expect((await w.mail("later")).send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    },
  );

  it.each<
    [string, (edited: Awaited<ReturnType<typeof editedCharge>>) => unknown]
  >([
    ["renamed too", ({ change }) => change({ name: "Synthetic gift" })],
    [
      "shared with someone",
      ({ change, w }) =>
        change({
          beneficiaries: [
            {
              partyId: parseShortcodeFor("ledgerParty", w.party.shortcode),
              weight: 1,
            },
          ],
        }),
    ],
    [
      "gave a category that became a group since",
      ({ category }) =>
        getDb(ctx.db)
          .update(spendingCategory)
          .set({ groupOnly: true })
          .where(eq(spendingCategory.id, category.id)),
    ],
    [
      "gave a category that was deleted since",
      async ({ category }) => {
        const deletedAt = new Date();
        await getDb(ctx.db)
          .update(spendingCategory)
          .set({ deletedAt })
          .where(eq(spendingCategory.id, category.id));
        await getDb(ctx.db)
          .update(entityIdentity)
          .set({ deletedAt })
          .where(eq(entityIdentity.id, category.id));
      },
    ],
  ])("asks about a charge whose line a member %s", async (_what, act) => {
    const edited = await editedCharge();
    await edited.change({
      spendingCategoryId: edited.choices.spendingCategoryId,
    });
    await act(edited);
    const before = await edited.w.books();
    await expect((await edited.w.mail("order")).send()).rejects.toMatchObject(
      asks,
    );
    expect(await edited.w.books()).toEqual(before);
  });

  it.each(["fee", "shipping"] as const)(
    "asks when only a %s line is left to take the category a member chose",
    async (lineKind) => {
      const { w, choices, change } = await editedCharge();
      await change({ spendingCategoryId: choices.spendingCategoryId });
      const before = await w.books();
      const order = await w.mail("order", {
        order: { lines: [{ title: "Handling", amount: 40, lineKind }] },
        text: "Handling $40.00\nOrder total $40.00",
      });
      await expect(order.send()).rejects.toMatchObject({
        ...asks,
        message: expect.stringContaining("does not fit its items"),
      });
      expect(await w.books()).toEqual(before);
    },
  );

  it("asks about a charge with a project no member chose", async () => {
    const { w, project } = await editedCharge();
    await getDb(ctx.db).update(expense).set({ projectId: project.id });
    const before = await w.books();
    await expect((await w.mail("order")).send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["a shipping notice", { order: { sourceEvent: "shipped" as const } }],
    ["a mail of another kind", { order: { sourceEvent: "other" as const } }],
    ["a mail that comes weeks later", { receivedAt: new Date("2026-10-25") }],
  ])("fills from %s that prints the whole order", async (_, input) => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    expect(await (await w.mail("order", input)).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    expect((await w.books()).expenses).toHaveLength(2);
    await w.undo(target);
    expect(await w.books()).toEqual(before);
  });

  it("fills the charge its target names, and restores it", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const order = await w.mail("order", { target });
    expect(await order.send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    const filled = await w.books();
    expect(filled.purchases).toMatchObject([
      { id: target.id, orderId: ORDER, statedTotal: 4000n },
    ]);
    expect(filled.expenses).toHaveLength(2);
    expect(filled.charges).toEqual(before.charges);
    await w.undo(target);
    expect(await w.books()).toEqual(before);
  });

  it("fills the one of two equal charges that a member names", async () => {
    const w = await world();
    const [first, second] = [await w.charge(), await w.charge()];
    const before = await w.books();
    const order = await w.mail("order", { target: second, member: true });
    expect(await order.send()).toMatchObject({
      outcome: "updated",
      purchaseId: second.shortcode,
    });
    const filled = await w.books();
    const of = (books: typeof before, id: string) =>
      books.purchases.find((row) => row.id === id);
    expect(of(filled, second.id)).toMatchObject({ orderId: ORDER });
    expect(of(filled, first.id)).toEqual(of(before, first.id));
    expect(await identities()).toBe(0);
    await w.undo(second);
    expect(await w.books()).toEqual(before);
  });

  it.each<[string, (w: World) => Promise<unknown>, string?]>([
    ["its total is estimated", async () => {}, "Estimated order total $40.00"],
    ["another charge fits as well", (w) => w.charge()],
    [
      "a member edited it",
      async () => {
        const [line] = await getDb(ctx.db).select().from(expense);
        await logAuditEntry(ctx.db, ctx.actor, {
          entityKind: "expense",
          entityId: line!.id,
          action: "update",
          changes: { name: { from: "Before", to: line!.name } },
        });
      },
    ],
  ])(
    "asks about the charge its target names when %s",
    async (_, given, text) => {
      const w = await world();
      const target = await w.charge();
      await given(w);
      const before = await w.books();
      const order = await w.mail("order", { target, text });
      await expect(order.send()).rejects.toMatchObject({
        reason: "ORDER_IDENTITY_CANDIDATE",
        message: expect.stringMatching(/does not prove enough to fill it/u),
      });
      expect(await w.books()).toEqual(before);
      expect(await getDb(ctx.db).select().from(sourceOrderObservation)).toEqual(
        [],
      );
    },
  );

  const split = (first: number, second: number) => ({
    lines: [
      {
        title: "Workshop admission",
        amount: first,
        lineKind: "principal" as const,
      },
      {
        title: "Workshop kit",
        amount: second,
        lineKind: "principal" as const,
      },
    ],
  });
  const refusal = async (
    w: World,
    order: Awaited<ReturnType<World["mail"]>>,
  ) => {
    const before = [await w.books(), await w.mails()];
    const refused = await order.send().then(
      () => null,
      (error: unknown) => error,
    );
    expect([await w.books(), await w.mails()]).toEqual(before);
    return refused;
  };

  it.each([
    ["a shipping notice", "shipped" as const, DAY, false],
    ["a shipping notice days later", "shipped" as const, "2026-09-27", false],
    ["a confirmation", "confirmation" as const, DAY, false],
    ["a Run's target", "confirmation" as const, DAY, true],
  ])(
    "never fills a second charge from %s without a number that splits the total another way",
    async (_, sourceEvent, day, named) => {
      const w = await world();
      await w.charge();
      await (await w.mail("order")).send();
      const second = await w.charge({}, 40, day);
      expect(
        await refusal(
          w,
          await w.mail("late", {
            target: named ? second : undefined,
            receivedAt: new Date(`${day}T18:00:00Z`),
            order: {
              orderId: null,
              orderedAt: `${day}T18:00:00Z`,
              sourceEvent,
              ...split(29, 11),
            },
            text: "Workshop admission $29.00\nWorkshop kit $11.00\nOrder total $40.00",
          }),
        ),
      ).toMatchObject(asks);
    },
  );

  it("fills the second of two orders that print different numbers", async () => {
    const w = await world();
    await w.charge();
    await (await w.mail("order")).send();
    const second = await w.charge();
    const next = await w.mail("next", {
      order: { orderId: "SYNTHETIC-7002", ...split(29, 11) },
      text: "Order SYNTHETIC-7002\nWorkshop admission $29.00\nWorkshop kit $11.00\nOrder total $40.00",
    });
    expect(await next.send()).toMatchObject({ purchaseId: second.shortcode });
  });

  it.each([
    ["another purchase", false],
    ["the target", true],
  ])("reads %s of the same total with an unpriced line", async (_, own) => {
    const w = await world();
    const target = await w.charge();
    const holder = own ? target : await w.charge();
    await getDb(ctx.db)
      .update(purchase)
      .set({ statedTotal: 4000n })
      .where(eq(purchase.id, holder.id));
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: holder.id,
      name: "Synthetic unpriced item",
      cost: null,
      date: DAY,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    // Naming the Purchase that holds it still goes to review, as before.
    const named = await w.mail("named", { target });
    const reason = await (own ? named.prepare() : named.send()).then(
      () => null,
      (error: { reason?: string }) => error.reason,
    );
    expect(reason).toBe(own ? null : asks.reason);
    expect(await refusal(w, await w.mail("order"))).toMatchObject(asks);
  });

  it("asks when a member commits the charge a Run chose and another arrived", async () => {
    const w = await world();
    const target = await w.charge();
    const order = await w.mail("order", { target, member: "commits" });
    await order.prepare();
    await w.charge();
    const before = await w.books();
    await expect(order.commit()).rejects.toMatchObject(stale);
    expect(await w.books()).toEqual(before);
    await order.prepare(":again");
    await expect(order.commit(":again")).rejects.toMatchObject(asks);
  });

  it("links an order whose purchase changed since, once prepared again", async () => {
    const w = await world();
    const first = await (await w.mail("order")).send();
    const copy = await w.mail("copy");
    await copy.prepare();
    await getDb(ctx.db)
      .update(purchase)
      .set({ notes: "Synthetic note", updatedAt: new Date() });
    const before = await w.books();
    await expect(copy.commit()).rejects.toMatchObject(stale);
    expect(await w.books()).toEqual(before);
    await copy.prepare(":again");
    expect(await copy.commit(":again")).toMatchObject({
      purchaseId: first?.purchaseId,
    });
  });

  it.each<[string, (w: World) => Promise<unknown>, string?]>([
    ["another charge fits as well", (w) => w.charge()],
    ["its sender is not proven", async () => {}, "orders@elsewhere.example"],
    [
      "it has no owner and only another member uses its card",
      async (w) => {
        await getDb(ctx.db).update(purchase).set(OWNERLESS);
        await w.cardOf("household", "another");
      },
    ],
    [
      "its payment is pending",
      () =>
        getDb(ctx.db).update(financialTransaction).set({ status: "pending" }),
    ],
  ])(
    "gives a charge no number from a target that leaves its total open when %s",
    async (_, given, sender) => {
      const w = await world();
      const target = await w.charge();
      await given(w);
      expect(
        await refusal(
          w,
          await w.mail("open", {
            target,
            sender,
            openTotal: true,
            order: { lines: split(30, 10).lines.slice(0, 1) },
            text: "Workshop admission $30.00\nOrder total $40.00",
          }),
        ),
      ).toMatchObject(asks);
    },
  );

  it.each<[string, (w: World) => Promise<unknown>]>([
    [
      "an order whose items leave the total open",
      async (w) => {
        await w.charge();
        const open = await w.mail("open", {
          openTotal: true,
          order: { lines: split(30, 10).lines.slice(0, 1) },
          text: "Workshop admission $30.00\nOrder total $40.00",
        });
        await open.send();
      },
    ],
    [
      "an order without items",
      (w) =>
        insertWithShortcode(ctx.db, "purchase", {
          vendorId: w.vendor.id,
          orderId: ORDER,
          date: DAY,
          purchaserOverrideId: w.party.id,
        }),
    ],
    ["an order Cubby does not have", async () => {}],
  ])(
    "never books what %s bought from its refund or cancellation",
    async (_, given) => {
      const w = await world();
      await given(w);
      const { expenses } = await w.books();
      for (const sourceEvent of ["cancelled", "refunded"] as const) {
        const notice = await w.mail(sourceEvent, { order: { sourceEvent } });
        await notice.send().catch((error: { reason?: string }) => {
          if (error.reason !== asks.reason) throw error;
        });
        expect((await w.books()).expenses).toEqual(expenses);
      }
    },
  );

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

  it.each([
    ["agent", asks.reason],
    ["heuristic", asks.reason],
    ["member", null],
  ] as const)(
    "takes a link by the %s for one of two equal charges as the member's word or not",
    async (proposedBy, refused) => {
      const w = await world();
      const [first] = [await w.charge(), await w.charge()];
      const order = await w.mail("order", {
        member: true,
        order: { orderId: null },
      });
      await decide(order, first, "linked", proposedBy);
      const reason = await order.send().then(
        (sent) => (sent?.outcome === "updated" ? null : sent),
        (error: { reason?: string }) => error.reason,
      );
      expect(reason).toBe(refused);
    },
  );

  it("takes a charge marked distinct as refused, though another link to it stands", async () => {
    const w = await world();
    const target = await w.charge();
    const order = await w.mail("order", { order: { orderId: null } });
    await decide(order, target, "linked", "member");
    await decide(order, target, "distinct", "member", "synthetic-second");
    const before = await w.books();
    await expect(order.send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each<
    [
      string,
      (
        order: Awaited<ReturnType<World["mail"]>>,
        first: { id: PurchaseId },
        second: { id: PurchaseId },
      ) => Promise<unknown>,
      boolean,
    ]
  >([
    ["stays", async () => {}, true],
    [
      "moves to the other charge",
      (order, _, second) => decide(order, second, "linked", "member"),
      false,
    ],
    [
      "becomes a distinct choice",
      (order, first) => decide(order, first, "distinct", "member"),
      false,
    ],
    [
      "gets a distinct choice beside it",
      (order, first) =>
        decide(order, first, "distinct", "member", "synthetic-second"),
      false,
    ],
    [
      "gets a second one beside it",
      (order, _, second) =>
        decide(order, second, "linked", "member", "synthetic-second"),
      false,
    ],
  ])(
    "commits a Run's preparation by a member's link only while it %s",
    async (_, change, fills) => {
      const w = await world();
      const [first, second] = [await w.charge(), await w.charge()];
      const order = await w.mail("order", { order: { orderId: null } });
      await decide(order, first, "linked", "member");
      await order.prepare();
      await change(order, first, second);
      const before = await w.books();
      const sent = await order.commit().then(
        (done) => done?.outcome,
        (error: Error) => error.message,
      );
      expect(sent).toMatch(fills ? /^updated$/u : /changed before commit/u);
      expect((await w.books()).expenses.length).toBe(
        before.expenses.length + (fills ? 1 : 0),
      );
    },
  );

  it.each([
    ["linked the mail to another Purchase", "linked"],
    ["marked that charge distinct", "distinct"],
  ] as const)("never fills by itself once a member %s", async (_, choice) => {
    const w = await world();
    const [fits, other] = [await w.charge(), await w.charge({}, 25)];
    const order = await w.mail("order");
    await order.prepare();
    await decide(order, choice === "linked" ? other : fits, choice, "member");
    const before = await w.books();
    await expect(order.commit()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["open_total", true, 30],
    ["unpriced_itemization", "unpriced_itemization", null],
  ] as const)(
    "imports %s onto a Purchase recorded by hand without a payment",
    async (_, openTotal, amount) => {
      const w = await world();
      const target = await w.charge();
      await getDb(ctx.db).delete(financialTransactionAllocation);
      const order = await w.mail("order", {
        target,
        member: true,
        openTotal,
        order: {
          lines: [
            { title: "Workshop admission", amount, lineKind: "principal" },
          ],
        },
        text: "Workshop admission\nOrder total $40.00",
      });
      expect(await order.send()).toMatchObject({
        purchaseId: target.shortcode,
      });
    },
  );

  it.each([null, 40])(
    "takes a refund that prints only its sum, after an order of %s",
    async (bought) => {
      const w = await world();
      if (bought) {
        await w.charge();
        await (await w.mail("order")).send();
      }
      const refund = await w.mail("refund", {
        openTotal: "unpriced_itemization",
        order: {
          sourceEvent: "refunded",
          printedGrandTotal: -10,
          lines: [
            { title: "Workshop kit", amount: null, lineKind: "principal" },
          ],
        },
        text: "Workshop kit\nRefund total -$10.00",
      });
      const before = (await w.books()).expenses.map(({ id }) => id);
      await refund.send();
      const added = (await w.books()).expenses.filter(
        ({ id }) => !before.includes(id),
      );
      expect(added.map(({ cost }) => cost ?? 0n).every((c) => c <= 0n)).toBe(
        true,
      );
    },
  );

  it("asks about an exchange mail whose order it has not seen", async () => {
    const w = await world();
    const exchange = await w.mail("exchange", {
      order: {
        sourceEvent: "refunded",
        printedGrandTotal: -11,
        lines: [
          { title: "Workshop kit", amount: 3, lineKind: "principal" },
          { title: "Workshop apron", amount: -14, lineKind: "principal" },
        ],
      },
      text: "Workshop kit $3.00\nWorkshop apron -$14.00\nRefund total -$11.00",
    });
    await expect(exchange.send()).rejects.toMatchObject(asks);
    expect((await w.books()).expenses).toEqual([]);
  });

  it("asks about a refund mail that prices only its order's total", async () => {
    const w = await world();
    const refund = await w.mail("refund", {
      order: {
        sourceEvent: "refunded",
        lines: [{ title: "Workshop kit", amount: null, lineKind: "principal" }],
        payments: [{ amount: -11, chargedAt: `${DAY}T20:00:00Z` }],
      },
      openTotal: "unpriced_itemization",
      text: "Workshop kit\nOrder total $40.00\nRefunded -$11.00",
    });
    await expect(refund.send()).rejects.toMatchObject(asks);
    expect((await w.books()).expenses).toEqual([]);
  });

  it("asks at commit about a charge only settlement matched", async () => {
    const w = await world();
    // Booked on the day the order says it was paid, far from order and mail.
    await w.charge({}, 40, "2026-10-20");
    const before = await w.books();
    const order = await w.mail("order", {
      order: { payments: [{ amount: 40, chargedAt: "2026-10-20T18:00:00Z" }] },
    });
    await order.prepare();
    await expect(order.commit()).rejects.toMatchObject({
      ...asks,
      message: expect.stringMatching(/nobody chose it/u),
    });
    expect(await w.books()).toEqual(before);
  });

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

  it.each([
    ["dismissed", "imported"],
    // Its Run is still open here.
    ["deleted", "importing"],
  ])(
    "says a mail needs its member until its order's review is %s",
    async (closed, then) => {
      const w = await world();
      await w.charge();
      await w.mail("order").then((order) => order.send());
      const later = await w.mail("later", {
        // Only a mail that arrives after the import can reopen its money.
        receivedAt: new Date(Date.now() + 60_000),
        order: {
          printedGrandTotal: 45,
          lines: [
            { title: "Workshop admission", amount: 30, lineKind: "principal" },
            { title: "Workshop kit", amount: 15, lineKind: "principal" },
          ],
        },
        text: "Workshop admission $30.00\nWorkshop kit $15.00\nOrder total $45.00",
      });
      await later.send();
      const outcomes = async () =>
        (await w.mails()).emails.map(({ outcome }) => outcome);
      expect(await outcomes()).toEqual(["imported", "needs_member"]);

      if (closed === "deleted") {
        const [held] = (await w.books()).purchases;
        await removePurchase(held!.shortcode);
        await drainDerivedWrites(ctx.db, fixtureComputes, {
          reconcilers: {
            emailState: async (db, ids) => {
              await reconcileEmails(db, ids);
            },
          },
        });
      } else {
        const [review] = await getDb(ctx.db)
          .select({ id: importReviewColumns.id })
          .from(importReviewHistory);
        await reviewImportEvidence(
          ctx.db,
          { id: review!.id, action: "dismiss" },
          ctx.actor,
        );
      }
      expect(await outcomes()).toEqual(["imported", then]);
    },
  );

  it("asks when only naming one of two equal charges distinct leaves one", async () => {
    const w = await world();
    await w.charge();
    const other = await w.charge();
    const before = await w.books();
    const order = await w.mail("order", { distinct: () => [other.shortcode] });
    await expect(order.prepare()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("counts an installment the mail names distinct as another possible purchase", async () => {
    const w = await world();
    await w.charge();
    const other = await w.charge({ statedTotal: 12000n });
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: 12000n })
      .where(eq(expense.purchaseId, other.id));
    const before = await w.books();
    const order = await w.mail("order", { distinct: () => [other.shortcode] });
    await expect(order.prepare()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["automatic writes stopped", undefined],
    ["an unproven sender", "orders@relay.example"],
  ])(
    "never settles onto a charge named distinct, with %s",
    async (_, sender) => {
      const w = await world();
      const target = await w.charge();
      if (!sender)
        await setRepairWritesSwitch(ctx.db, { enabled: false }, w.party.id);
      const before = await w.books();
      const order = await w.mail("order", {
        sender,
        distinct: () => [target.shortcode],
      });
      expect(await order.send()).toMatchObject({ outcome: "created" });
      const after = await w.books();
      expect(after.purchases).toHaveLength(2);
      expect(after.purchases).toEqual(
        expect.arrayContaining([before.purchases[0]]),
      );
      expect(after.expenses).toEqual(
        expect.arrayContaining([before.expenses[0]]),
      );
    },
  );

  /** The bank booked the order's two payments as two Purchases. */
  const inTwoCharges = async (w: World) => {
    const booked = [await w.charge({}, 30), await w.charge({}, 10)];
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Synthetic feed" })
      .onConflictDoNothing();
    const feed = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic feed",
      fingerprint: "synthetic-feed",
    });
    const charges = await getDb(ctx.db).select().from(financialTransaction);
    for (const charge of charges) {
      const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
      await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id,
        eventId: id,
        source: "monarch",
        batchId: feed.id,
        identityScope: `monarch:${charge.accountId}`,
        identityKind: "provider",
        providerIdentity: id,
        providerTransactionId: id,
        accountId: charge.accountId,
        accountDescriptor: "Synthetic card",
        statementDate: DAY,
        amount: charge.amount,
        providerAmount: charge.amount,
        rawDescription: charge.merchant!,
        providerStatus: "posted",
        factFingerprint: id,
        acceptedTransactionId: charge.id,
      });
    }
    const payments = [30, 10].map((amount) => ({
      amount,
      chargedAt: `${DAY}T18:00:00Z`,
    }));
    return { booked, order: { payments } };
  };

  it("leaves an order whose payments are all booked to settlement", async () => {
    const w = await world();
    const { order } = await inTwoCharges(w);
    const before = await w.books();
    await (await w.mail("order", { order })).send();
    const folded = await w.books();
    expect(folded.purchases).toMatchObject([
      { orderId: ORDER, statedTotal: 4000n },
    ]);
    expect(folded.expenses.map(({ name }) => name).toSorted()).toEqual([
      "Workshop admission",
      "Workshop kit",
    ]);
    expect(folded.charges).toEqual(before.charges);
  });

  /** A $40 order paid from a balance and, for $15, by a card. */
  const IN_PARTS =
    "Workshop admission $30.00\nWorkshop kit $10.00\nOrder total $40.00\nShop balance $25.00\nVisa ending in 4242 $15.00";
  type Payment = ExtractedOrderCandidate["payments"][number];
  const paidBy = (tender: Payment["tender"], amount: number): Payment => ({
    tender,
    amount,
  });
  const readings: [string, Payment[], string?][] = [
    ["both payments", [paidBy("stored_value", 25), paidBy("card", 15)]],
    ["both payments, no tender", [{ amount: 25 }, { amount: 15 }]],
    ["only the card", [paidBy("card", 15)]],
    ["only the balance", [paidBy("stored_value", 25)]],
    ["one payment of the total", [paidBy("card", 40)]],
    ["no payment", []],
    ["a card amount the mail does not print", [paidBy("card", 15)], "Paid"],
  ];
  it.each(
    readings.flatMap(([reading, payments, text = IN_PARTS]) =>
      [false, true].map((member) => ({ reading, payments, text, member })),
    ),
  )(
    "books no order beside its booked part when Pi reads $reading, by a member: $member",
    async ({ payments, text, member }) => {
      const w = await world();
      const target = await w.charge({}, 15);
      const before = await w.books();
      const order = await w.mail("order", {
        member,
        text,
        order: { payments },
      });
      const refused = await order.prepare().catch((error: unknown) => error);
      expect(refused).toMatchObject(asks);
      expect(String(refused)).toContain(target.shortcode);
      expect(await w.books()).toEqual(before);
    },
  );

  it("asks when the booked part arrives between prepare and commit", async () => {
    const w = await world();
    const order = await w.mail("order", { text: IN_PARTS });
    await order.prepare();
    await w.charge({}, 15);
    const before = await w.books();
    await expect(order.commit()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["the order's day", DAY, "2026-11-20"],
    ["the mail's day", "2026-11-18", "2026-11-20"],
  ])("asks about a booked part near %s", async (_, booked, received) => {
    const w = await world();
    await w.charge({}, 15, booked);
    const order = await w.mail("order", {
      text: IN_PARTS,
      receivedAt: new Date(`${received}T18:00:00Z`),
    });
    await expect(order.prepare()).rejects.toMatchObject(asks);
  });

  it.each<[string, number, string?]>([
    ["an amount the mail does not print", 16],
    ["a higher amount than the total", 41],
    ["a part of it, a month away", 15, "2026-08-20"],
  ])("books an order beside a charge for %s", async (_, amount, date) => {
    const w = await world();
    await w.charge({}, amount, date);
    expect(
      await (await w.mail("order", { text: IN_PARTS })).send(),
    ).toMatchObject({ outcome: "created" });
  });

  it("still fills the charge of the whole total beside a smaller one", async () => {
    const w = await world();
    const target = await w.charge();
    await w.charge({}, 10);
    expect(await (await w.mail("order")).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
  });

  it("folds no payment whose Purchase it was named distinct from", async () => {
    const w = await world();
    const { booked, order } = await inTwoCharges(w);
    const before = await w.books();
    await (
      await w.mail("order", {
        order,
        distinct: () => booked.map(({ shortcode }) => shortcode),
      })
    ).send();
    const after = await w.books();
    expect(after.purchases).toHaveLength(3);
    expect(after.purchases).toEqual(expect.arrayContaining(before.purchases));
  });

  /** An order booked as its own Purchase beside a charge it is not. */
  const apart = async (w: World, order?: Partial<ExtractedOrderCandidate>) => {
    const target = await w.charge();
    // Else a mail without the distinct choice may fill the charge.
    const mail = await w.mail("order", {
      order,
      sender: "orders@relay.example",
      distinct: () => [target.shortcode],
    });
    const sent = await mail.send();
    expect(sent).toMatchObject({ outcome: "created" });
    return { target, mail, own: sent!.purchaseId! };
  };

  it("keeps a charge named distinct apart from the order's later evidence", async () => {
    const w = await world();
    const { mail, own } = await apart(w);
    const settled = await w.books();
    expect(settled.purchases).toHaveLength(2);

    expect(await mail.again()).toMatchObject({ outcome: "replayed" });
    expect(await w.books()).toEqual(settled);
    expect(await (await w.mail("next")).send()).toMatchObject({
      purchaseId: own,
    });
    const evidence = await getDb(ctx.db).select().from(sourceOrderObservation);
    await settleOrderEvidence(ctx.db, evidence);
    const after = await w.books();
    expect(after.purchases.map(({ id }) => id)).toEqual(
      settled.purchases.map(({ id }) => id),
    );
    expect(after.expenses).toEqual(settled.expenses);
    expect(after.allocations).toEqual(settled.allocations);
    expect(await identities()).toBe(1);
  });

  it("keeps a charge named distinct apart from an order booked before it", async () => {
    const w = await world();
    const first = await w.mail("order");
    const { purchaseId: held } = (await first.send())!;
    const target = await w.charge();
    const mail = await w.mail("second", {
      distinct: () => [target.shortcode, target.shortcode],
    });
    expect(await mail.send()).toMatchObject({ purchaseId: held });
    const settled = await w.books();
    expect(settled.purchases).toHaveLength(2);

    expect(await mail.again()).toMatchObject({ outcome: "replayed" });
    expect(await (await w.mail("third")).send()).toMatchObject({
      purchaseId: held,
    });
    const evidence = await getDb(ctx.db).select().from(sourceOrderObservation);
    await settleOrderEvidence(ctx.db, evidence);
    const after = await w.books();
    expect(after.purchases).toEqual(settled.purchases);
    expect(after.expenses).toEqual(settled.expenses);
    expect(after.allocations).toEqual(settled.allocations);
    expect(await identities()).toBe(1);
  });

  it("lets go of a distinct choice with the order's own Purchase", async () => {
    const w = await world();
    const { target, own } = await apart(w);
    await removePurchase(own);
    const later = await w.mail("later", { order: { orderId: null } });
    expect(await later.send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
  });

  it("says how to change a distinct choice, and keeps the change", async () => {
    const w = await world();
    const { target, own } = await apart(w);
    await expect((await w.mail("later", { target })).prepare()).rejects.toThrow(
      /merge them/u,
    );

    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", own),
        mergeIds: [parseShortcodeFor("purchase", target.shortcode)],
      },
      ctx.actor,
    );
    const merged = await w.books();
    expect(merged.purchases).toHaveLength(1);
    expect(merged.expenses).toHaveLength(2);
    expect(await (await w.mail("next")).send()).toMatchObject({
      purchaseId: own,
    });
    expect((await w.books()).purchases).toEqual(merged.purchases);
  });

  it("refuses to name distinct the Purchase that has this order's number", async () => {
    const w = await world();
    const target = await w.charge();
    await (await w.mail("order")).send();
    const filled = await w.books();
    const later = await w.mail("later", {
      distinct: () => [target.shortcode],
    });
    await expect(later.prepare()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(filled);
    expect(await identities()).toBe(0);
  });

  it("links a mail whose items leave the total open and keeps the charge's line", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const order = await w.mail("open", {
      text: "Workshop admission $30.00\nOrder total $40.00",
      openTotal: true,
      order: {
        lines: [
          { title: "Workshop admission", amount: 30, lineKind: "principal" },
        ],
      },
    });
    expect(await order.send()).toMatchObject({ purchaseId: target.shortcode });
    const linked = await w.books();
    expect(linked.purchases).toMatchObject([{ orderId: ORDER }]);
    expect(linked.expenses).toEqual(before.expenses);
    await w.undo(target);
    expect(await w.books()).toEqual(before);
    await expect((await w.mail("later")).send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  const refusals: [
    string,
    (w: World) => Promise<unknown>,
    Parameters<World["mail"]>[1]?,
  ][] = [
    [
      "two equal charges",
      async (w) => {
        await w.charge();
        await w.charge({}, 40, "2026-09-14");
      },
    ],
    [
      "two equal charges without an owner",
      async (w) => {
        await w.charge(OWNERLESS);
        await w.charge(OWNERLESS);
        await w.cardOf("household", "another", "this");
      },
    ],
    ...(["household", "another"] as const).map(
      (owner): (typeof refusals)[number] => [
        `a charge without an owner on the ${owner}'s card that only another member uses`,
        async (w) => {
          await w.charge(OWNERLESS);
          await w.cardOf(owner, "another");
        },
      ],
    ),
    ...(["guest", "third", "unmatched"] as const).map(
      (user): (typeof refusals)[number] => [
        `a charge without an owner on another's card with a ${user} user`,
        async (w) => {
          await w.charge(OWNERLESS);
          await w.cardOf("another", "another", user);
        },
      ],
    ),
    [
      "a charge without an owner on another's card this member could use before",
      async (w) => {
        await w.charge(OWNERLESS);
        await w.cardOf("another", "another", "this", "2026-09-19");
      },
    ],
    [
      "another member's charge",
      async (w) => {
        const other = await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic other member",
          kind: "member",
        });
        await w.charge({ purchaserOverrideId: other.id });
      },
    ],
    [
      "a charge with another order number",
      (w) => w.charge({ orderId: "SYNTHETIC-OTHER" }),
    ],
    [
      "a charge outside the tight window",
      (w) => w.charge({}, 40, "2026-09-14"),
    ],
    [
      "a charge four days before the printed day",
      (w) => w.charge({}, 40, "2026-09-16"),
      { order: { orderedAt: DAY } },
    ],
    [
      "a charge twelve days before the order",
      (w) => w.charge({}, 40, "2026-09-08"),
    ],
    [
      "a charge ten days after the order",
      (w) => w.charge({}, 40, "2026-09-30"),
    ],
    [
      "a charge whose purchase a member edited",
      async (w) => {
        const { id } = await w.charge();
        await logAuditEntry(ctx.db, ctx.actor, {
          entityKind: "purchase",
          entityId: id,
          action: "update",
          changes: { notes: { from: null, to: "Synthetic note" } },
        });
      },
    ],
    [
      "a charge whose line a member edited",
      async (w) => {
        const { id } = await w.charge();
        const [line] = await getDb(ctx.db)
          .select({ id: expense.id })
          .from(expense)
          .where(eq(expense.purchaseId, id));
        await logAuditEntry(ctx.db, ctx.actor, {
          entityKind: "expense",
          entityId: line!.id,
          action: "update",
          changes: { name: { from: "a", to: "b" } },
        });
      },
    ],
    [
      "a charge that is still pending",
      async (w) => {
        await w.charge();
        await getDb(ctx.db)
          .update(financialTransaction)
          .set({ status: "pending" });
      },
    ],
    [
      "a charge that paid for more than this purchase",
      async (w) => {
        await w.charge();
        await getDb(ctx.db).update(financialTransaction).set({ amount: 9000n });
      },
    ],
    [
      "a mail that says the order was refunded",
      (w) => w.charge(),
      { order: { sourceEvent: "refunded" } },
    ],
    [
      "a mail that labels a second total",
      (w) => w.charge(),
      { text: "Order total $40.00\nTotal paid $25.00" },
    ],
    [
      "a sender that is not proven for the shop",
      (w) => w.charge(),
      { sender: "orders@relay.example" },
    ],
    ...[
      "Estimated order total $40.00",
      "Order total $40.00 (estimated)",
      "Order total CAD $40.00",
      "Order total 40.00 CHF",
      "Order total -$40.00",
      "Order total ($40.00)",
      "Order total\n-$40.00",
      "Order total $40.00\nFinal total: $60.00",
      "Order total $40.00\nTotal due: $60.00",
      "Order total $40.00\nTotal due: $25.00",
      "Order total $40.00\nBalance due\n$25.00",
      "Order total $40.00\nBalance due\nUSD 25.00",
      "Order total $40.00\nNew sum: $60.00",
      "Order total $40.00\nTotal due: USD 90",
      "Order total $40.00\nTotal charged: USD 90",
      "Order total $40.00\nTotal charged\nUSD 90",
      "Order total $40.00\nTotal charged: ninety dollars",
      "Order total $40.00\nTotal charged: $40.00, then USD 90",
      "Order total $40.00\nYou paid 90 today",
      "Order total $40.00\nHandling USD 90",
      "Order total $40.00\nRevised amount $25.00",
      "Order total $40.00\nNew amount $25.00",
      "Order total $40.00\nFinal charge 25",
      "Order total $40.00\nGift card applied: $15.00\nCard payment amount:\n$25.00",
      "Order total $40.00\nPayment\nVisa ending in 4242\n$25.00",
    ].map((text): (typeof refusals)[number] => [
      `a mail that prints ${JSON.stringify(text)}`,
      (w) => w.charge(),
      { text },
    ]),
    ...["Revised order total $25.00", "You paid USD 90"].map(
      (subject): (typeof refusals)[number] => [
        `a mail with the subject ${JSON.stringify(subject)}`,
        (w) => w.charge(),
        { subject },
      ],
    ),
    [
      "a total the mail does not print",
      (w) => w.charge(),
      { text: "Workshop admission $30.00\nWorkshop kit $10.00" },
    ],
    [
      "a mail that also brings a parcel",
      (w) => w.charge(),
      {
        order: {
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: "synthetic-parcel",
              distinctPackageEvidence: "Synthetic parcel 1",
              carrierId: null,
              carrierName: null,
              trackingNumber: null,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: null,
                  kind: "label_created",
                  time: { kind: "date", value: DAY },
                  timeBasis: "stated_event",
                  rawStatus: "Synthetic label created",
                  location: null,
                  carrierId: null,
                  carrierName: null,
                  trackingNumber: null,
                },
              ],
            },
          ],
        },
      },
    ],
    [
      "a household that stopped automatic writes",
      async (w) => {
        await w.charge();
        await setRepairWritesSwitch(ctx.db, { enabled: false }, w.party.id);
      },
    ],
  ];
  it.each(refusals)("still asks about %s", async (_, seed, input) => {
    const w = await world();
    await seed(w);
    const before = await w.books();
    await expect(
      (await w.mail("order", input)).prepare(),
    ).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("never fills a charge a member refused for this mail", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const order = await w.mail("order");
    await decide(order, target, "dismissed", "member");
    await expect(order.send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  describe("beside another order of its thread", () => {
    type World = Awaited<ReturnType<typeof world>>;
    const threadId = "synthetic-thread";
    /** An order without a number, imported from an earlier mail of the thread. */
    const imported = async (w: World) => {
      const mail = await w.mail("neighbour", {
        threadId,
        order: {
          orderId: null,
          printedGrandTotal: 25,
          lines: [
            { title: "Workshop ride", amount: 25, lineKind: "principal" },
          ],
        },
        text: "Workshop ride $25.00\nOrder total $25.00",
      });
      return mail.send();
    };
    const neighbour = async (w: World) => {
      const target = await w.charge({}, 25);
      expect(await imported(w)).toMatchObject({ purchaseId: target.shortcode });
      return target;
    };

    it.each([ORDER, null])(
      "fills the charge of its own total, for order %s",
      async (orderId) => {
        const w = await world();
        const other = await neighbour(w);
        const target = await w.charge();
        const before = await w.books();
        const order = await w.mail("order", { threadId, order: { orderId } });
        expect(await order.send()).toMatchObject({
          outcome: "updated",
          purchaseId: target.shortcode,
        });
        const { purchases, charges, allocations } = await w.books();
        expect(charges).toEqual(before.charges);
        expect(allocations).toEqual(before.allocations);
        expect(purchases.find(({ id }) => id === other.id)).toEqual(
          before.purchases.find(({ id }) => id === other.id),
        );
        await w.undo(target);
        expect(await w.books()).toEqual(before);
      },
    );

    it.each([ORDER, null])(
      "asks when it can be an earlier receipt of the order, for order %s",
      async (orderId) => {
        const w = await world();
        expect(await imported(w)).toMatchObject({ outcome: "created" });
        await w.charge({}, 30);
        const before = await w.books();
        const later = await w.mail("later", {
          threadId,
          order: {
            orderId,
            printedGrandTotal: 30,
            lines: [
              { title: "Workshop ride", amount: 25, lineKind: "principal" },
              { title: "Tip", amount: 5, lineKind: "tip" },
            ],
          },
          text: "Workshop ride $25.00\nTip $5.00\nOrder total $30.00",
        });
        await expect(later.send()).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    it.each<[string, (w: World) => Promise<unknown>]>([
      [
        "when the charge of the other order is not posted yet",
        async (w) => {
          await neighbour(w);
          await getDb(ctx.db)
            .update(financialTransaction)
            .set({ status: "pending", postedDate: null });
          await w.charge();
        },
      ],
      [
        "when the total of the other order is not known",
        async (w) => {
          const other = await neighbour(w);
          await w.charge();
          await getDb(ctx.db)
            .update(purchase)
            .set({ statedTotal: null })
            .where(eq(purchase.id, other.id));
        },
      ],
      ["when no charge is booked for its own total", neighbour],
      [
        "when the other order and one more charge make its total",
        async (w) => {
          await neighbour(w);
          await w.charge({}, 15);
        },
      ],
      [
        "when two charges have its total",
        async (w) => {
          await neighbour(w);
          await w.charge();
          await w.charge();
        },
      ],
    ])("asks %s", async (_, given) => {
      const w = await world();
      await given(w);
      const before = await w.books();
      const order = await w.mail("order", { threadId });
      await expect(order.send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });
  });

  it("asks when an equal charge arrives between prepare and commit", async () => {
    const w = await world();
    await w.charge();
    const order = await w.mail("order");
    await order.prepare();
    await w.charge();
    const before = await w.books();
    await expect(order.commit()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("asks about a charge near the order's day that is long before its mail", async () => {
    const w = await world();
    // Near the order's day, but long before the mail came.
    await w.charge({}, 40, "2026-08-22");
    const before = await w.books();
    const order = await w.mail("order", {
      order: { orderedAt: "2026-09-01" },
    });
    await expect(order.prepare()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("fills a charge once when two orders commit at the same time", async () => {
    const w = await world();
    const target = await w.charge();
    const orders = [
      await w.mail("first"),
      await w.mail("second", { order: { orderId: null } }),
    ];
    for (const order of orders) await order.prepare();
    const results = await Promise.allSettled(
      orders.map((order) => order.commit()),
    );
    expect(results.map(({ status }) => status).toSorted()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const filled = await w.books();
    expect(filled.purchases.map(({ id }) => id)).toEqual([target.id]);
    expect(filled.expenses).toHaveLength(2);
    expect(
      await readUndoableWrites(ctx.db, w.party.id, target.shortcode),
    ).toHaveLength(1);
  });

  it("fills a charge once when two mails of its order were prepared together", async () => {
    const w = await world();
    const target = await w.charge();
    const [first, second] = [await w.mail("first"), await w.mail("second")];
    await first.prepare();
    await second.prepare();
    await first.commit();
    const filled = await w.books();
    await second.commit().catch(() => undefined);
    expect(await w.books()).toEqual(filled);
    expect(filled.purchases.map(({ id }) => id)).toEqual([target.id]);
  });

  describe("a member is asked", () => {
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

    it.each([ORDER, null])(
      "which of two equal charges is order %s, and fills the one they link",
      async (orderId) => {
        const w = await world();
        const [first, second] = [await w.charge(), await w.charge()];
        const before = await w.books();
        const order = await w.mail("order", { order: { orderId } });
        await expect(order.send()).rejects.toMatchObject(asks);
        await order.leaveOpen();
        const asked = await states(order);
        expect(asked.outcome).toBe("needs_member");
        expect(asked.links).toHaveLength(2);
        expect(asked.links).toEqual(
          expect.arrayContaining(
            [first, second].map(({ shortcode }) => [shortcode, "suggested"]),
          ),
        );
        expect(await w.books()).toEqual(before);

        await answer(order, second, "linked");
        expect((await states(order)).links).toEqual([
          [second.shortcode, "linked"],
        ]);
        expect(
          await order.prepare("-2").then(() => order.commit("-2")),
        ).toMatchObject({ outcome: "updated", purchaseId: second.shortcode });
        await w.undo(second);
        expect(await w.books()).toEqual(before);
      },
    );

    it("about a charge without an owner, and fills it once linked", async () => {
      const w = await world();
      const target = await w.charge(OWNERLESS);
      await w.cardOf("household", "another", "this");
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      expect(
        await order.prepare("-2").then(() => order.commit("-2")),
      ).toMatchObject({ outcome: "updated", purchaseId: target.shortcode });
    });

    it.each<[string, Parameters<World["cardOf"]>]>([
      ["only another member uses", ["household", "another"]],
      ["another shares with a guest", ["another", "another", "guest"]],
      ["another shares with a third", ["another", "another", "third"]],
      ["another shares with no one known", ["another", "another", "unmatched"]],
    ])("nothing about a charge on a card that %s", async (_, card) => {
      const w = await world();
      await w.charge(OWNERLESS);
      await w.cardOf(...card);
      const order = await w.mail("order");
      await order.leaveOpen();
      expect((await states(order)).links).toEqual([]);
    });

    it("and does not fill a linked charge once its card is another's alone", async () => {
      const w = await world();
      const target = await w.charge(OWNERLESS);
      const { another } = await w.cardOf("another", "another", "this");
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      await getDb(ctx.db)
        .update(financialAccount)
        .set({ authorizedUsers: [] })
        .where(eq(financialAccount.ledgerPartyId, another.id));
      const before = await w.books();
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it("nothing when no charge fits, and the mail waits as before", async () => {
      const w = await world();
      await w.charge({}, 41);
      const order = await w.mail("order");
      await order.leaveOpen("missing_evidence");
      expect(await states(order)).toEqual({ outcome: "waiting", links: [] });
    });

    it("about a charge that paid a part, and only links it", async () => {
      const w = await world();
      const target = await w.charge({}, 15);
      const before = await w.books();
      const order = await w.mail("order", { text: IN_PARTS });
      await expect(order.send()).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[target.shortcode, "suggested"]],
      });
      await answer(order, target, "linked");
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "linked",
        links: [[target.shortcode, "linked"]],
      });
      expect(await w.books()).toEqual(before);
    });

    it("about a charge that paid a part, and books the order apart once distinct", async () => {
      const w = await world();
      const target = await w.charge({}, 15);
      const before = await w.books();
      const order = await w.mail("order", { text: IN_PARTS });
      await order.leaveOpen();
      await answer(order, target, "distinct");
      expect(
        await order.prepare("-2").then(() => order.commit("-2")),
      ).toMatchObject({ outcome: "created" });
      const { purchases } = await w.books();
      expect(purchases).toHaveLength(2);
      expect(purchases).toEqual(expect.arrayContaining(before.purchases));
    });

    it.each([
      ["a part", 15],
      ["the whole", 40],
    ])(
      "about %s booked days before the mail, and only links it",
      async (_, amount) => {
        const w = await world();
        const target = await w.charge({}, amount, "2026-09-12");
        const before = await w.books();
        const order = await w.mail("order", { text: IN_PARTS });
        await expect(order.send()).rejects.toMatchObject(asks);
        await order.leaveOpen();
        expect(await states(order)).toEqual({
          outcome: "needs_member",
          links: [[target.shortcode, "suggested"]],
        });
        await answer(order, target, "linked");
        await expect(
          order.prepare("-2").then(() => order.commit("-2")),
        ).rejects.toMatchObject(asks);
        await order.leaveOpen();
        expect((await states(order)).outcome).toBe("linked");
        expect(await w.books()).toEqual(before);
      },
    );

    it("nothing about a part that another member paid, and the mail waits", async () => {
      const w = await world();
      await w.charge(OWNERLESS, 15);
      await w.cardOf("another", "another");
      const order = await w.mail("order", { text: IN_PARTS });
      await expect(order.send()).rejects.toMatchObject(asks);
      await order.leaveOpen("missing_evidence");
      expect(await states(order)).toEqual({ outcome: "waiting", links: [] });
    });

    it("nothing when the import only failed for a moment", async () => {
      const w = await world();
      await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen("transient_failure");
      expect((await states(order)).links).toEqual([]);
    });

    it("until every charge is marked distinct, and then books the mail apart", async () => {
      const w = await world();
      const [first, second] = [await w.charge(), await w.charge()];
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, first, "distinct", 0);
      expect((await states(order)).outcome).toBe("needs_member");
      await answer(order, second, "distinct");
      const sent = await order.prepare("-2").then(() => order.commit("-2"));
      expect(sent).toMatchObject({ outcome: "created" });
      const { purchases } = await w.books();
      expect(purchases).toHaveLength(3);
    });

    it("never the same question again", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "distinct");
      await order.leaveOpen("missing_evidence");
      expect(await states(order)).toEqual({
        outcome: "waiting",
        links: [[target.shortcode, "distinct"]],
      });
    });

    it("and links only, when the mail cannot fill the charge", async () => {
      const w = await world();
      const target = await w.charge();
      const before = await w.books();
      const order = await w.mail("order", {
        text: "Workshop admission $30.00\nWorkshop kit $10.00\nEstimated total $40.00",
      });
      await order.leaveOpen();
      await answer(order, target, "linked");
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "linked",
        links: [[target.shortcode, "linked"]],
      });
      expect(await w.books()).toEqual(before);
    });

    it("again when another charge fits and the linked one changed", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      await deletePurchases(
        ctx.db,
        [parseShortcodeFor("purchase", target.shortcode)],
        ctx.actor,
      ).catch(() => undefined);
      await getDb(ctx.db)
        .update(purchase)
        .set({ deletedAt: new Date() })
        .where(eq(purchase.id, target.id));
      const other = await w.charge();
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[other.shortcode, "suggested"]],
      });
    });

    it("and only links the charge when they edited it after taking its items back", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.send();
      await w.undo(target);
      await answer(order, target, "linked");
      await updatePurchase(
        ctx.db,
        parseShortcodeFor("purchase", target.shortcode),
        { notes: "Synthetic: a gift" },
        ctx.actor,
      );
      const before = await w.books();
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect((await states(order)).outcome).toBe("linked");
      expect(await w.books()).toEqual(before);
    });

    const mustAsk = { reason: "MAIL_MEMBER_DECISION_REQUIRED" };
    /** What the background does after a write. */
    const settle = () =>
      drainDerivedWrites(ctx.db, fixtureComputes, {
        reconcilers: { emailState: reconcileEmailStates },
      });
    const endRun = (
      order: Mail,
      trigger: "discovery" | "foreground" = "discovery",
    ) =>
      getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date(), trigger })
        .where(eq(run.id, order.runId()));
    /** The sweep that admits mail; it reads only a connected mailbox. */
    const sweep = async (order: Mail) => {
      const { mailboxId } = order.retained;
      await getDb(ctx.db)
        .insert(account)
        .values({
          id: mailboxId,
          accountId: mailboxId,
          providerId: "google",
          userId: ctx.actor.userId,
          updatedAt: new Date(),
        })
        .onConflictDoNothing();
      await setMailImport(ctx.db, { mailboxId, enabled: true });
      await settle();
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      return (await offers(order)).row.runId;
    };
    const vendorChanges = async (target: { id: PurchaseId }) => {
      const other = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Other Workshop",
      });
      await getDb(ctx.db)
        .update(purchase)
        .set({ vendorId: other.id, vendorAccountId: null })
        .where(eq(purchase.id, target.id));
    };
    const goesToAnother = async (target: { id: PurchaseId }) => {
      const other = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Other Member",
        kind: "member",
      });
      await getDb(ctx.db)
        .update(purchase)
        .set({ purchaserOverrideId: other.id })
        .where(eq(purchase.id, target.id));
    };

    it.each([ORDER, null])(
      "and their link never books order %s as another Purchase",
      async (orderId) => {
        const w = await world();
        const target = await w.charge();
        const order = await w.mail("order", { order: { orderId } });
        await order.leaveOpen();
        await answer(order, target, "linked");
        await vendorChanges(target);
        const before = await w.books();
        const refuses = () =>
          expect(
            order.prepare("-2").then(() => order.commit("-2")),
          ).rejects.toMatchObject(mustAsk);
        await refuses();
        await order.leaveOpen();
        // Also not once the mail is closed as linked.
        await order.readmit();
        await expect(
          order.prepare("-3").then(() => order.commit("-3")),
        ).rejects.toMatchObject(mustAsk);
        expect(await w.books()).toEqual(before);
      },
    );

    it.each([ORDER, null])(
      "again after each undo, also of a fill they chose (order %s)",
      async (orderId) => {
        const w = await world();
        const target = await w.charge();
        const before = await w.books();
        const order = await w.mail("order", { order: { orderId } });
        await order.leaveOpen();
        for (const round of [1, 2]) {
          await answer(order, target, "linked");
          expect(
            await order
              .prepare(`-${round}`)
              .then(() => order.commit(`-${round}`)),
          ).toMatchObject({ outcome: "updated" });
          await w.undo(target);
          expect(await w.books()).toEqual(before);
          expect(await states(order)).toEqual({
            outcome: "needs_member",
            links: [[target.shortcode, "suggested"]],
          });
          await order.readmit();
          await expect(
            order.prepare(`-${round}b`).then(() => order.commit(`-${round}b`)),
          ).rejects.toMatchObject(mustAsk);
          expect(await w.books()).toEqual(before);
        }
      },
    );

    it("and a mail booked apart stays gone once they delete its Purchase", async () => {
      const w = await world();
      const target = await w.charge();
      const before = await w.books();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "distinct");
      const sent = await order.prepare("-2").then(() => order.commit("-2"));
      expect(sent).toMatchObject({ outcome: "created" });
      await endRun(order);
      await removePurchase(sent!.purchaseId!);
      await settle();
      const live = async () => {
        const { purchases, expenses, allocations } = await w.books();
        return { purchases, expenses, allocations };
      };
      const { purchases, expenses, allocations } = before;
      expect(await live()).toEqual({ purchases, expenses, allocations });
      expect(await sweep(order)).toBe(order.runId());
      expect(await live()).toEqual({ purchases, expenses, allocations });
    });

    it.each([
      ["linked", "discovery"],
      ["distinct", "discovery"],
      ["linked", "foreground"],
      ["distinct", "foreground"],
    ] as const)(
      "and %s is read again though an ended %s Run filled the charge",
      async (choice, trigger) => {
        const w = await world();
        const target = await w.charge();
        const order = await w.mail("order");
        await order.send();
        await endRun(order, trigger);
        await w.undo(target);
        await decideCharge(order, target, choice);
        const { row } = await offers(order);
        expect(row.status).toBe("researching");
        expect(row.runId).not.toBe(order.runId());
      },
    );

    it("and says that their answer is saved when the import cannot start", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      const launch = vi.fn(async () => {
        throw new Error("Synthetic outage");
      });
      await expect(
        decideCharge(order, target, "linked", { launch }),
      ).rejects.toThrow(/answer is saved.*Reprocess email/su);
      expect((await states(order)).links).toEqual([
        [target.shortcode, "linked"],
      ]);
    });

    it.each([
      ["goes to another member", goesToAnother],
      [
        "is deleted",
        async (target: { shortcode: string }) => {
          await removePurchase(target.shortcode);
        },
      ],
    ])("nothing more once the only charge %s", async (_, change) => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      const { row, links } = await offers(order);
      await change(target);
      await expect(
        answerEmailPurchase(
          ctx.db,
          {
            id: parseShortcodeFor("email", row.shortcode),
            purchaseId: links[0]!.purchaseId,
            expectedChecksum: order.retained.rawChecksum,
            choiceBasis: links[0]!.choiceBasis!,
            decision: "linked",
          },
          ctx.actor,
        ),
      ).rejects.toMatchObject({ name: "AppError" });
      await settle();
      // A wait that names no order; it shows as "Waiting".
      expect(await states(order)).toEqual({
        outcome: "needs_research",
        links: [],
      });
      // The mail can be left open and asked about again.
      const other = await w.charge();
      await order.readmit();
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[other.shortcode, "suggested"]],
      });
    });

    it("still about the charge that is left", async () => {
      const w = await world();
      const [first, second] = [await w.charge(), await w.charge()];
      const order = await w.mail("order");
      await order.leaveOpen();
      await goesToAnother(first);
      await settle();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[second.shortcode, "suggested"]],
      });
    });

    it("and their link counts for nothing once another member holds the charge", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      await goesToAnother(target);
      await settle();
      const { row } = await offers(order);
      expect(
        await memberChosenCharge(ctx.db, {
          emailId: parseEntityId("email", row.id),
          rawChecksum: order.retained.rawChecksum,
        }),
      ).toBeNull();
      const before = await w.books();
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject({ name: "AppError" });
      expect(await w.books()).toEqual(before);
    });

    it.each([
      ["linked", ORDER, "updated"],
      ["linked", null, "updated"],
      ["distinct", ORDER, "created"],
      ["distinct", null, "created"],
    ] as const)(
      "about a charge whose fill was taken back, and %s (order %s) settles it",
      async (choice, orderId, outcome) => {
        const w = await world();
        const target = await w.charge();
        const order = await w.mail("order", { order: { orderId } });
        await order.send();
        await w.undo(target);
        expect(await states(order)).toEqual({
          outcome: "needs_member",
          links: [[target.shortcode, "suggested"]],
        });
        // The mail still proves its shop, but only the member fills it again.
        const undone = await w.books();
        await order.readmit();
        await expect(order.prepare("-1")).rejects.toMatchObject({
          reason: "MAIL_MEMBER_DECISION_REQUIRED",
        });
        expect(await w.books()).toEqual(undone);
        await answer(order, target, choice);
        expect(
          await order.prepare("-2").then(() => order.commit("-2")),
        ).toMatchObject({ outcome });
      },
    );

    it("and a late repeat of their first Link answers nothing after its undo", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      const first = await press(order, target, "linked");
      await answer(order, target, "linked");
      await order.prepare("-2").then(() => order.commit("-2"));
      await w.undo(target);
      await expect(
        answerEmailPurchase(ctx.db, first, ctx.actor),
      ).rejects.toMatchObject({ reason: "MAIL_EVIDENCE_STALE" });
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[target.shortcode, "suggested"]],
      });
    });

    it.each(["member", "agent"] as const)(
      "and an undo also ends the older %s link of the order's other mail",
      async (proposedBy) => {
        const w = await world();
        const target = await w.charge();
        const unnumbered = { order: { orderId: null } };
        const older = await w.mail("older", unnumbered);
        if (proposedBy === "agent")
          await decide(older, target, "linked", proposedBy);
        else {
          await older.leaveOpen();
          await answer(older, target, "linked");
          // It fits nothing for a moment, so the mail closes without items.
          await vendorChanges(target);
          await older.leaveOpen();
          await getDb(ctx.db)
            .update(purchase)
            .set({ vendorId: w.vendor.id })
            .where(eq(purchase.id, target.id));
        }
        expect((await states(older)).links).toEqual([
          [target.shortcode, "linked"],
        ]);
        const before = await w.books();
        expect(await (await w.mail("newer", unnumbered)).send()).toMatchObject({
          outcome: "updated",
          purchaseId: target.shortcode,
        });
        await w.undo(target);
        expect(await w.books()).toEqual(before);
        await older.readmit();
        await expect(
          older.prepare("-2").then(() => older.commit("-2")),
        ).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    it("nothing about a charge that was deleted, and the mail imports", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await removePurchase(target.shortcode);
      await settle();
      await order.readmit();
      expect(await order.send()).toMatchObject({ outcome: "created" });
    });

    it("nothing about a charge that went to another member, and only the import rules hold the mail", async () => {
      const w = await world();
      const target = await w.charge();
      const code = parseShortcodeFor("purchase", target.shortcode);
      const named: (typeof code)[] = [];
      const order = await w.mail("order", { distinct: () => named });
      await order.leaveOpen();
      await goesToAnother(target);
      await settle();
      await order.readmit();
      await expect(order.prepare("-2")).rejects.toMatchObject(asks);
      named.push(code);
      expect(
        await order.prepare("-3").then(() => order.commit("-3")),
      ).toMatchObject({ outcome: "created" });
    });

    it("before an undone mail imports, also once its question names no charge", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.send();
      await w.undo(target);
      await offerPurchases(ctx.db, order.retained.id, []);
      await order.readmit();
      await expect(order.prepare("-2")).rejects.toMatchObject(mustAsk);
    });

    /** A charge that no order fills: an agent chose its project and total. */
    const agentEdited = async () => {
      const { w, target, project } = await editedCharge();
      await getDb(ctx.db).update(expense).set({ projectId: project.id });
      await getDb(ctx.db)
        .insert(decision)
        .values({
          channel: "assignment",
          kind: "set",
          subject: `purchase:${target.id}`,
          slot: "statedTotal",
          field: "statedTotal",
          value: 4000,
          actorKind: "agent",
          actorId: "synthetic-agent",
        });
      return { w, target, before: await w.books() };
    };

    it("about a charge an agent edited, and their link changes nothing on it", async () => {
      const { w, target, before } = await agentEdited();
      const order = await w.mail("order");
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[target.shortcode, "suggested"]],
      });
      await answer(order, target, "linked");
      expect(await w.books()).toEqual(before);
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect((await states(order)).outcome).toBe("linked");
      await order.readmit();
      await expect(
        order.prepare("-3").then(() => order.commit("-3")),
      ).rejects.toMatchObject(asks);
      await expect((await w.mail("later")).send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it("about a charge an agent edited, and distinct books the mail apart", async () => {
      const { w, target, before } = await agentEdited();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "distinct");
      expect(
        await order.prepare("-2").then(() => order.commit("-2")),
      ).toMatchObject({ outcome: "created" });
      const { purchases, expenses, allocations } = await w.books();
      expect(purchases).toEqual(expect.arrayContaining(before.purchases));
      expect(expenses).toEqual(expect.arrayContaining(before.expenses));
      expect(allocations).toEqual(before.allocations);
    });

    it("about one of two equal charges, and not about the other once linked", async () => {
      const { w, target } = await agentEdited();
      await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      await order.leaveOpen();
      expect((await states(order)).outcome).toBe("linked");
    });

    it("nothing they cannot answer, and no sweep reads that mail again", async () => {
      const w = await world();
      // The number's own Purchase; nothing links the mail to it.
      await w.charge({ orderId: ORDER }, 99);
      const order = await w.mail("order");
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          orderKeys: [ORDER],
          mailKeysChecksum: order.retained.rawChecksum,
        })
        .where(eq(emailTable.orderMailId, order.retained.id));
      await getDb(ctx.db)
        .update(orderMail)
        .set({ vendorId: w.vendor.id })
        .where(eq(orderMail.id, order.retained.id));
      await order.leaveOpen("member_decision", "purchase_link");
      const { row, links } = await offers(order);
      expect(row).toMatchObject({
        status: "unsettled",
        latestOutcome: "needs_research",
        latestOutcomeDetail: { waitingOn: null },
      });
      expect(links).toEqual([]);
      const first = order.runId();
      await endRun(order);
      const readBy = (skillRevision: string) =>
        getDb(ctx.db)
          .update(run)
          .set({ skillRevision })
          .where(eq(run.id, first));
      await readBy(MAIL_IMPORT_SKILL_REVISION);
      expect(await sweep(order)).toBe(first);
      expect(await sweep(order)).toBe(first);
      // A newer importer may know more.
      await readBy("purchase-import@0");
      expect(await sweep(order)).not.toBe(first);
    });

    it("and may still mark a charge distinct that they dismissed", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "dismissed", 0);
      const { row } = await offers(order);
      const report = JSON.stringify(
        await emailReviewReport(ctx.db, row.shortcode, null, ctx.actor),
      );
      expect(report).toContain(`distinct:${row.shortcode}:${target.shortcode}`);
      await answer(order, target, "distinct");
      expect(
        await order.prepare("-2").then(() => order.commit("-2")),
      ).toMatchObject({ outcome: "created" });
    });

    it.each([
      ["linked", false, "updated"],
      ["linked", true, "updated"],
      ["distinct", true, "created"],
    ] as const)(
      "and %s after Dismiss reads the mail once (read in between: %s)",
      async (choice, isRead, outcome) => {
        const w = await world();
        const [target, other] = [await w.charge(), await w.charge({}, 41)];
        const order = await w.mail("order");
        await order.leaveOpen();
        await answer(order, target, "dismissed", 0);
        if (isRead) {
          await order.readmit();
          await order.leaveOpen("missing_evidence");
        }
        await answer(order, target, choice);
        expect(
          await order.prepare("-2").then(() => order.commit("-2")),
        ).toMatchObject({ outcome });
        const { purchases } = await w.books();
        expect(purchases.find(({ id }) => id === other.id)).toMatchObject({
          orderId: null,
        });
      },
    );

    it("and each distinct in place of a Dismiss reads the mail", async () => {
      const w = await world();
      const [first, second] = [await w.charge(), await w.charge()];
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, first, "dismissed", 0);
      await answer(order, second, "dismissed", 0);
      await answer(order, first, "distinct");
      // The other charge still held the import back.
      await expect(order.prepare("-2")).rejects.toMatchObject(asks);
      await order.leaveOpen("missing_evidence");
      await answer(order, second, "distinct");
      expect(
        await order.prepare("-3").then(() => order.commit("-3")),
      ).toMatchObject({ outcome: "created" });
      // Nothing is asked now, so the same press again reads nothing.
      await answer(order, second, "distinct", 0);
    });
  });

  describe("an order whose number Pi only cites", () => {
    const line = (title: string, amount: number) => ({
      title,
      amount,
      lineKind: "principal" as const,
    });
    const split = {
      lines: [line("Admission", 25), line("Kit", 10), line("Fee", 5)],
    };
    const later = (day: string) => ({ orderedAt: `${day}T18:00:00Z` });
    const as = (orderId: string) => ({ orderId });

    /** What a mail prints, and the part or other number Pi takes from it. */
    const wrong: [printed: string, cited: string][] = [
      ["Order number: WEB-\n12345678", "12345678"],
      ["Order 12345678 - 01", "12345678"],
      ["Order 12345678 -01", "12345678"],
      ["Order WEB- 12345678", "12345678"],
      ["Previous purchase: SYN-1002", "SYN-1002"],
      ["Replaces purchase SYN-1002", "SYN-1002"],
      ["Item SYN-1003", "SYN-1003"],
      ["Order 1234 5678 9012", "9012"],
      ["Order 1234\u00a05678", "1234"],
      ["Order 1234  5678  9012", "9012"],
      ["Order 1234\t5678\t9012", "9012"],
      ["Order 1234 - 5678 - 9012", "9012"],
      ["Order AB1234 5678.", "5678"],
      ["Order 1234 5678-9012", "1234"],
      ["Order 9012\nParcel 1234 5678 9012", "9012"],
    ];
    it.each(wrong)(
      "books one Purchase for %j cited as %s",
      async (text, id) => {
        const quotes = {
          orderId: text,
          orderedAt: null,
          printedGrandTotal: "Total $40.00",
          lines: [],
          payments: [],
        };
        expect(
          corroboratesOrderId(
            {
              ...as(id),
              currency: "USD",
              printedGrandTotal: 40,
              sourceReferences: quotes,
            },
            { bodyText: `${text}\nTotal $40.00` },
            [],
          ),
        ).toBe(true);
        const w = await world();
        await (await w.mail("proven")).send();
        const before = await w.books();
        const second = await w.mail("cited", {
          text,
          order: { ...as(id), ...split },
          cited: true,
        });

        await expect(second.send()).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    type Mail = NonNullable<Parameters<World["mail"]>[1]>;
    const orders: [string, Mail, Partial<ExtractedOrderCandidate>][] = [
      ["the same lines", {}, {}],
      ["other lines", {}, split],
      ["a date 14 days later", {}, later("2026-10-04")],
      ["a date 14 days earlier", {}, later("2026-09-06")],
      ["another cited number", { order: as("SYN-1003"), cited: true }, split],
    ];
    it.each([
      ...orders.map((row) => [...row, "last"] as const),
      ...orders.map((row) => [...row, "first"] as const),
      ["no number", { order: { orderId: null } }, split, "last"] as const,
    ])("asks about an equal total: %s, %#", async (_, other, change, at) => {
      const w = await world();
      const cited = { order: { ...as("SYN-1002"), ...change }, cited: true };
      const mails = at === "last" ? [other, cited] : [cited, other];
      await (await w.mail("first", mails[0])).send();
      const before = await w.books();
      const second = await w.mail("second", mails[1]);

      await expect(second.send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it("asks at commit when the other was imported since prepare", async () => {
      const w = await world();
      const second = await w.mail("second", {
        order: { ...as("SYN-1002"), ...split },
        cited: true,
      });
      await second.prepare();
      await (await w.mail("first")).send();
      const before = await w.books();

      await expect(second.commit()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it.each<[string, Mail]>([
      ["two stored numbers", { order: { ...as("SYN-1002"), ...split } }],
      [
        "a date 15 days later",
        { order: { ...as("SYN-1002"), ...later("2026-10-05") }, cited: true },
      ],
      [
        "another total",
        {
          order: {
            ...as("SYN-1002"),
            printedGrandTotal: 45,
            lines: [...split.lines, line("Tip", 5)],
          },
          cited: true,
        },
      ],
    ])("books two Purchases for %s", async (_, second) => {
      const w = await world();
      await (await w.mail("first")).send();
      await (await w.mail("second", second)).send();

      expect((await w.books()).purchases).toHaveLength(2);
    });

    const stored = { order: { ...as("SYN-1002"), ...split } };
    const first = { order: as("SYN-1001"), cited: true };
    type Booked = Awaited<ReturnType<World["books"]>>["purchases"][number];
    const only = async (w: World): Promise<Booked> => {
      const { purchases } = await w.books();
      expect(purchases).toHaveLength(1);
      return purchases[0]!;
    };

    /** How a Purchase keeps the number that Pi gave it. */
    const moves: [string, (w: World, from: Booked) => Promise<unknown>][] = [
      ["on its own Purchase", async () => undefined],
      [
        "on a charge it was merged into",
        async (w, from) =>
          mergePurchases(
            ctx.db,
            {
              keepId: parseShortcodeFor(
                "purchase",
                (await w.charge()).shortcode,
              ),
              mergeIds: [parseShortcodeFor("purchase", from.shortcode)],
            },
            ctx.actor,
          ),
      ],
      [
        "on the Purchase a new import made after a deletion",
        async (w, from) => {
          const [observation] = await getDb(ctx.db)
            .select({ id: sourceOrderObservation.id })
            .from(sourceOrderObservation)
            .where(eq(sourceOrderObservation.purchaseId, from.id));
          await removePurchase(from.shortcode);
          const next = await w.charge(as("SYN-1001"));
          await getDb(ctx.db)
            .insert(decision)
            .values({
              channel: "assignment",
              kind: "set",
              subject: "purchaseEvent:synthetic-reimport",
              slot: `reimport-purchase:${from.id}`,
              field: "reimport-purchase",
              value: { observationId: observation!.id, purchaseId: next.id },
              actorKind: "member",
              actorId: ctx.actor.userId,
            });
        },
      ],
    ];
    it.each(moves)(
      "asks a stored number when Pi gave the other one: %s",
      async (_, move) => {
        const w = await world();
        await (await w.mail("first", first)).send();
        await move(w, await only(w));
        await only(w);
        const before = await w.books();

        await expect(
          (await w.mail("second", stored)).send(),
        ).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    /** The mail's text changed since its order numbers were read. */
    const outdate = (mail: Awaited<ReturnType<World["mail"]>>) =>
      getDb(ctx.db)
        .update(emailTable)
        .set({ mailKeysChecksum: "synthetic-older-text" })
        .where(eq(emailTable.orderMailId, mail.retained.id));
    it.each(["first", "second"])(
      "counts no order number read from older text: %s mail",
      async (which) => {
        const w = await world();
        const one = await w.mail("first");
        await one.send();
        const two = await w.mail("second", stored);
        await outdate(which === "first" ? one : two);
        const before = await w.books();

        await expect(two.send()).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    it.each<[string, Mail, Mail]>([
      ["stored first, cited second", {}, { ...stored, cited: true }],
      ["cited first, stored second", first, stored],
    ])("books a second one once a member says so: %s", async (_, a, b) => {
      const w = await world();
      await (await w.mail("first", a)).send();
      const booked = await only(w);
      const second = await w.mail("second", b);
      await expect(second.send()).rejects.toMatchObject(asks);
      await decide(second, booked, "distinct", "member");
      await second.again();

      expect((await w.books()).purchases).toHaveLength(2);
    });

    it("books apart from a booked charge that a member marked distinct", async () => {
      const w = await world();
      const target = await w.charge();
      const before = await only(w);
      const mail = await w.mail("cited", first);
      await decide(mail, target, "distinct", "member");
      await mail.send();

      const { purchases } = await w.books();
      expect(purchases).toHaveLength(2);
      expect(purchases.find(({ id }) => id === target.id)).toEqual(before);
    });

    it("asks when the member links the other one before commit", async () => {
      const w = await world();
      await (await w.mail("first")).send();
      const booked = await only(w);
      const second = await w.mail("second", { ...stored, cited: true });
      await decide(second, booked, "distinct", "member");
      await second.prepare();
      await decide(second, booked, "linked", "member");
      const before = await w.books();

      await expect(second.commit()).rejects.toBeInstanceOf(AppError);
      expect(await w.books()).toEqual(before);
    });

    it("takes the number out of the text only as a whole word", async () => {
      const w = await world();
      await w.charge();
      const before = await w.books();
      const mail = await w.mail("cited", {
        order: as("123"),
        cited: true,
        text: "Order 123\nOrder total $12340.00",
      });

      await expect(mail.send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it("fills the one booked charge, unless a numbered Purchase has its total", async () => {
      const w = await world();
      const target = await w.charge();
      const cited = { order: as("SYN-1002"), cited: true };
      await (await w.mail("first", cited)).send();
      const filled = await w.books();
      expect(filled.purchases.map(({ id }) => id)).toEqual([target.id]);

      await w.charge();
      const before = await w.books();
      const next = await w.mail("next", {
        order: as("SYN-1003"),
        cited: true,
      });
      await expect(next.send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    const summary = { lines: [line("Trip", 40)] };
    it.each([
      ["the summary first", summary, split, true],
      ["the receipt first", split, summary, true],
      ["both with the same lines", split, split, false],
    ])(
      "keeps one trip on one Purchase, and reviews other lines: %s",
      async (_, first, second, reviewed) => {
        const w = await world();
        await (await w.mail("first", { order: first, cited: true })).send();
        const before = await w.books();
        const mail = await w.mail("second", { order: second, cited: true });
        const result = await mail.send();
        const after = await w.books();

        expect(result!.purchaseId).toBe(before.purchases[0]!.shortcode);
        expect(result!.outcome === "conflict").toBe(reviewed);
        expect(after.purchases).toEqual(before.purchases);
        expect(after.expenses).toEqual(before.expenses);
      },
    );
  });
});
