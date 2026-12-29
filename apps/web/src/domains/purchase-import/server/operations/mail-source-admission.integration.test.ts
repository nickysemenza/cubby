import type { ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId, RunId } from "@cubby/schemas/identifiers";
/**
 * Failures: Pi cannot read a same-mailbox original it found while researching
 * (reads bound to the frozen roster), or reading one lets it resolve or import
 * it; a forwarded third-party confirmation becomes the recipient's Purchase or
 * VendorAccount under an automatic Run; a member's explicit selection is
 * second-guessed; a supporting original of the same purchase cannot be
 * imported, or one of another purchase joins the roster; equivalent original
 * and forwarded copies of one order book spending twice in either arrival
 * order; a vendor's direct mail to the mailbox owner's own address is
 * refused because headers-only evidence leaves the model uncertain, or one
 * the model confidently attributes to a third party, or one too large for the
 * model to read, is imported anyway; a refused admission surfaces as a server
 * error instead of a client conflict; an order traced from an admitted carrier
 * notice through a shipping Email that ties tracking to the order number has
 * no admission path; batched via paths can form a cycle without reaching the
 * Run's admitted Emails; a supporting original another Run holds is refused
 * without naming that Run, so the coordinator escalates instead of linking;
 * a Run holding a full 50-target batch refuses the supporting original its
 * notice needs, leaving the notice unresolved, or a looping coordinator grows
 * the roster past its backstop; a receipt the other household member
 * forwarded binds the recipient's Vendor Account (mailbox custody taken as
 * purchaser identity), at commit or through a link. Deterministic original
 * checks precede all admission judgments.
 */
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import {
  preparePurchaseImportInput,
  type ExtractedOrderCandidate,
} from "@cubby/schemas/purchase-import";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { testUserId } from "@cubby/schemas/testing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  expense,
  importPreparedOrder,
  purchase,
  run,
  user,
  vendorAccount,
} from "~/server/db/schema";

import type { ReceiptRepairHandoff } from "../repo/receipt-repair-handoff";
import { commitPurchaseImport, preparePurchaseImport } from "./import-orders";
import { readMail, resolveMail } from "./mail-tool";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "./order-import.fixtures";
import { numberlessReceiptPurchase } from "./receipt-repair-order";

const mailboxId = "synthetic-admission-mailbox";

type Answers = {
  attribution?: "recipient" | "third_party" | "uncertain";
  relation?: "same_purchase" | "different" | "uncertain";
};

/** Answers the declared mail decisions; choice order follows each feature's roster. */
function decisions(answers: Answers) {
  return vi.fn<DecisionPort>(async (input) => {
    const relation = "admitted" in JSON.parse(input.state);
    const index = relation
      ? ["same_purchase", "different", "uncertain"].indexOf(
          answers.relation ?? "uncertain",
        )
      : ["recipient", "third_party", "uncertain"].indexOf(
          answers.attribution ?? "uncertain",
        );
    const choice = `c${index}`;
    return {
      answers: {
        selection: {
          type: "choice",
          choice,
          confidence: 0.97,
          probabilities: Object.fromEntries(
            [0, 1, 2].map((option) => [
              `c${option}`,
              option === index ? 0.97 : 0.015,
            ]),
          ),
        },
      },
    };
  });
}

const identifiers = (value: unknown) =>
  new Set(JSON.stringify(value).match(/\b(?:TRK|SYN)-\d+\b/gu) ?? []);

/** Same purchase exactly when the pair shares an order or tracking identifier. */
function sharedIdentifierDecisions() {
  return vi.fn<DecisionPort>(async (input) => {
    const state = JSON.parse(input.state);
    const index =
      "admitted" in state
        ? [...identifiers(state.admitted)].some((id) =>
            identifiers(state.candidate).has(id),
          )
          ? 0
          : 2
        : 0;
    return {
      answers: {
        selection: {
          type: "choice",
          choice: `c${index}`,
          confidence: 0.97,
          probabilities: Object.fromEntries(
            [0, 1, 2].map((option) => [
              `c${option}`,
              option === index ? 0.97 : 0.015,
            ]),
          ),
        },
      },
    };
  });
}

const candidate = (orderId: string, amount = 24): ExtractedOrderCandidate => ({
  orderId,
  orderedAt: "2026-09-20T12:00:00Z",
  merchant: "Synthetic kettle shop",
  currency: "USD",
  printedGrandTotal: amount,
  lines: [
    { title: "Synthetic kettle", amount, quantity: 1, lineKind: "principal" },
  ],
  payments: [],
  allShipmentsDelivered: false,
});

describe("Mail import source admission", () => {
  const ctx = withTestDb();

  async function world() {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: "Synthetic kettle shop",
        website: "https://kettle.example.test",
      },
    });
    return { party, vendor };
  }

  async function retain(
    partyId: LedgerPartyId,
    messageId: string,
    body: string,
    overrides: {
      mailboxId?: string;
      threadId?: string;
      headers?: Record<string, string>;
      sender?: string;
      orderKeys?: string[];
    } = {},
  ) {
    return retainedMailFixture(ctx.db, {
      ledgerPartyId: partyId,
      mailboxId: overrides.mailboxId ?? mailboxId,
      messageId,
      threadId: overrides.threadId,
      checksum: await sha256Hex(`${messageId}:${body}`),
      sender: overrides.sender ?? "orders@kettle.example.test",
      orderKeys: overrides.orderKeys,
      content: {
        snippet: null,
        bodyText: body,
        bodyHtml: null,
        headers: overrides.headers,
      },
    });
  }

  async function mailRun(
    party: { id: LedgerPartyId; shortcode: string; name: string },
    roster: readonly RetainedMail[],
    trigger: "discovery" | "foreground",
  ) {
    const owner = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      status: "running",
      trigger,
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: "member",
      input: mailResearchRunInput.parse({
        kind: "mail_research",
        sources: roster.map((mail) => ({
          orderMailId: mail.id,
          checksum: mail.rawChecksum,
        })),
      }),
    });
    for (const mail of roster)
      await getDb(ctx.db)
        .update(emailTable)
        .set({ runId: owner.id, status: "researching" })
        .where(eq(emailTable.orderMailId, mail.id));
    const actor: ActorContext = { ...ctx.actor, runId: owner.id };
    return { id: owner.id, actor };
  }

  function prepareInput(
    runId: RunId,
    key: string,
    vendorId: string,
    mail: RetainedMail,
    orderId: string,
    via?: readonly RetainedMail[],
  ) {
    return preparePurchaseImportInput.parse({
      _runExecution: {
        runId,
        operationId: `prepare:${key}`,
        itemOperationIds: [`item:${key}`],
      },
      orders: [
        {
          stableOrderId: key,
          itemOperationId: `item:${key}`,
          vendorId,
          source: mailSource(mail),
          via: via?.map(({ mailboxId, messageId }) => ({
            mailboxId,
            messageId,
          })),
          evidenceChecksum: mail.rawChecksum,
          extractionRevision: "synthetic@1",
          extraction: {
            status: "ready" as const,
            candidate: candidate(orderId),
          },
          lineIds: [`${key}:line-1`],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    });
  }

  async function emailRow(mail: RetainedMail) {
    const [row] = await getDb(ctx.db)
      .select({ runId: emailTable.runId, status: emailTable.status })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    return row;
  }

  async function rosterOf(runId: RunId) {
    const [row] = await getDb(ctx.db)
      .select({ input: run.input })
      .from(run)
      .where(eq(run.id, runId));
    return mailResearchRunInput
      .parse(row?.input)
      .sources.map((source) => source.orderMailId);
  }

  it("reads a same-mailbox original outside the roster for context but writes only admitted Email", async () => {
    const { party } = await world();
    const admitted = await retain(
      party.id,
      "admitted-shipment",
      "Shipped SYN-1",
    );
    const found = await retain(party.id, "found-original", "Order SYN-1");
    const elsewhere = await retain(party.id, "other-mailbox", "Order SYN-2", {
      mailboxId: "synthetic-unadmitted-mailbox",
    });
    const { actor } = await mailRun(party, [admitted], "discovery");

    await expect(
      readMail(ctx.db, { mailboxId, messageId: found.messageId }, actor),
    ).resolves.toMatchObject({
      boundToRun: false,
      checksum: found.rawChecksum,
      content: { bodyText: "Order SYN-1" },
    });
    await expect(
      readMail(ctx.db, { mailboxId, messageId: admitted.messageId }, actor),
    ).resolves.toMatchObject({ boundToRun: true });
    await expect(
      readMail(
        ctx.db,
        { mailboxId: elsewhere.mailboxId, messageId: elsewhere.messageId },
        actor,
      ),
    ).rejects.toThrow(/mailboxes it admitted/);
    await expect(
      resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: found.messageId,
          checksum: found.rawChecksum,
          disposition: {
            kind: "unresolved",
            category: "unknown" as const,
            reason: "Synthetic context",
          },
        },
        actor,
      ),
    ).rejects.toThrow(/did not admit/);
    expect(await emailRow(found)).toEqual({ runId: null, status: "pending" });
  });

  it("withholds a forwarded third-party confirmation from automatic import and links it without a VendorAccount", async () => {
    const { party, vendor } = await world();
    const forwarded = await retain(
      party.id,
      "forwarded-receipt",
      "---------- Forwarded message ---------\nFrom: orders@kettle.example.test\nTo: relative@example.test\nOrder SYN-3 for Relative: Synthetic kettle USD 24.00",
    );
    const { id, actor } = await mailRun(party, [forwarded], "discovery");
    const port = decisions({ attribution: "third_party" });

    await expect(
      preparePurchaseImport(
        ctx.db,
        prepareInput(id, "forwarded", vendor.shortcode, forwarded, "SYN-3"),
        actor,
        port,
      ),
    ).rejects.toThrow(/attribution is third_party/);
    expect(await getDb(ctx.db).select().from(importPreparedOrder)).toEqual([]);
    expect(await emailRow(forwarded)).toEqual({
      runId: id,
      status: "researching",
    });

    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYN-3",
    });
    await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: forwarded.messageId,
        checksum: forwarded.rawChecksum,
        disposition: {
          kind: "linked",
          purchaseIds: [existing.shortcode],
          event: "confirmation",
        },
      },
      actor,
      undefined,
      port,
    );
    expect(
      await getDb(ctx.db)
        .select()
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.ledgerPartyId, party.id),
            notDeleted(vendorAccount),
          ),
        ),
    ).toEqual([]);
  });

  it("never binds the recipient's Vendor Account for a receipt the other member forwarded", async () => {
    const { party, vendor } = await world();
    const otherUserId = testUserId("admission-other-member");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Other Synthetic Member",
      email: "other-member@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Other Synthetic Member",
      kind: "member",
      userId: otherUserId,
    });
    // The other member's own mailbox runs Mail import: their original can
    // supply the proof, so the forward waits for it.
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: "synthetic-other-mailbox",
      providerId: "google",
      userId: otherUserId,
      refreshToken: "synthetic-refresh",
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-other-mailbox",
      enabled: true,
    });
    const [recipient] = await getDb(ctx.db)
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, ctx.actor.userId));
    const forwarded = await retain(
      party.id,
      "household-forward",
      "---------- Forwarded message ---------\nFrom: orders@kettle.example.test\nOrder SYN-21 Synthetic kettle USD 24.00",
      {
        headers: {
          from: "Other Synthetic Member <other-member@example.test>",
          to: recipient!.email,
          subject: "Fwd: Order SYN-21",
        },
      },
    );
    const { id, actor } = await mailRun(party, [forwarded], "discovery");
    // A household forward reads as the household's purchase to the model.
    const port = decisions({ attribution: "recipient" });
    await preparePurchaseImport(
      ctx.db,
      prepareInput(id, "household", vendor.shortcode, forwarded, "SYN-21"),
      actor,
      port,
    );
    await expect(
      commitPurchaseImport(
        ctx.db,
        {
          _runExecution: { runId: id, operationId: "commit:household" },
          prepareOperationId: "prepare:household",
          defaultTrade: "other",
          resolutions: [
            {
              stableOrderId: "household",
              stableLineId: "household:line-1",
              resolution: {
                kind: "unresolved",
                reason: "Synthetic kettle identity is unconfirmed.",
              },
            },
          ],
        },
        actor,
        port,
      ),
    ).rejects.toMatchObject({
      reason: "PURCHASER_EVIDENCE_REQUIRED",
      message: expect.stringContaining("absent=household_forward"),
    });
    const ownAccounts = () =>
      getDb(ctx.db)
        .select()
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.ledgerPartyId, party.id),
            notDeleted(vendorAccount),
          ),
        );
    expect(await ownAccounts()).toEqual([]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(purchase)
        .where(and(eq(purchase.orderId, "SYN-21"), notDeleted(purchase))),
    ).toEqual([]);

    // A link to the order's existing Purchase evidences it and binds nothing.
    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYN-21",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", endedAt: new Date() })
      .where(eq(run.id, id));
    await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: forwarded.messageId,
        checksum: forwarded.rawChecksum,
        disposition: {
          kind: "linked",
          purchaseIds: [existing.shortcode],
          event: "confirmation",
        },
      },
      ctx.actor,
      undefined,
      port,
    );
    expect(await ownAccounts()).toEqual([]);
  });

  // A member's purchaser answer settles the Email it names and binds that
  // member; it never covers another Email or stands as a precedent.
  it("binds the member a purchaser answer names, for that Email only", async () => {
    const { party, vendor } = await world();
    const otherUserId = testUserId("admission-cc-member");
    const otherAddress = "cc-member@example.test";
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Other Synthetic Member",
      email: otherAddress,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Other Synthetic Member",
      kind: "member",
      userId: otherUserId,
    });
    const [recipient] = await getDb(ctx.db)
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, ctx.actor.userId));
    const resent = (
      messageId: string,
      orderId: string,
      sender = "Synthetic Sender <synthetic-receipts@gmail.com>",
      cc?: string,
    ) =>
      retain(
        party.id,
        messageId,
        `Order ${orderId} Synthetic kettle USD 24.00`,
        {
          sender,
          orderKeys: [orderId],
          headers: {
            from: sender,
            to: recipient!.email,
            subject: `Your order ${orderId}`,
            ...(cc ? { cc } : {}),
          },
        },
      );
    const answered = await resent("answered-resend", "SYN-31");
    // The purchaser decision for one receipt does not cover another one.
    const unanswered = await resent(
      "shared-receipt",
      "SYN-32",
      "Synthetic Receipt <payments@messaging.squareup.com>",
      otherAddress,
    );
    const { id, actor } = await mailRun(
      party,
      [answered, unanswered],
      "discovery",
    );
    const port = decisions({ attribution: "recipient" });
    const commit = async (key: string, mail: RetainedMail, orderId: string) => {
      await preparePurchaseImport(
        ctx.db,
        prepareInput(id, key, vendor.shortcode, mail, orderId),
        actor,
        port,
      );
      return commitPurchaseImport(
        ctx.db,
        {
          _runExecution: { runId: id, operationId: `commit:${key}` },
          prepareOperationId: `prepare:${key}`,
          defaultTrade: "other",
          resolutions: [
            {
              stableOrderId: key,
              stableLineId: `${key}:line-1`,
              resolution: {
                kind: "unresolved",
                reason: "Synthetic kettle identity is unconfirmed.",
              },
            },
          ],
        },
        actor,
        port,
      );
    };
    await expect(commit("before", answered, "SYN-31")).rejects.toMatchObject({
      reason: "PURCHASER_EVIDENCE_REQUIRED",
    });
    const [row] = await getDb(ctx.db)
      .select({ id: emailTable.id, checksum: emailTable.checksum })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, answered.id));
    await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: answered.messageId,
        checksum: answered.rawChecksum,
        disposition: {
          kind: "unresolved",
          category: "identity_ambiguity",
          question: "purchaser",
          reason: "Synthetic purchaser question",
        },
      },
      actor,
    );
    // The member answers the purchaser question for this Email only.
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `email:${row!.id}`,
        field: "purchaser",
        value: { partyId: party.id, checksum: row!.checksum },
      },
    ]);
    await commit("after", answered, "SYN-31");
    expect(
      await getDb(ctx.db)
        .select({ partyId: vendorAccount.ledgerPartyId })
        .from(vendorAccount)
        .where(notDeleted(vendorAccount)),
    ).toEqual([{ partyId: party.id }]);
    await expect(commit("other", unanswered, "SYN-32")).rejects.toMatchObject({
      reason: "PURCHASER_EVIDENCE_REQUIRED",
    });
  });

  async function ownInvoice(
    partyId: LedgerPartyId,
    messageId: string,
    body = "Invoice attached.",
  ) {
    const [owner] = await getDb(ctx.db)
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, ctx.actor.userId));
    // An invoice whose body is only its PDF: headers are the whole evidence.
    return retain(partyId, messageId, body, {
      headers: {
        from: "Synthetic kettle shop <orders@kettle.example.test>",
        to: owner!.email.toUpperCase(),
      },
    });
  }

  it("refuses own mail the model confidently attributes to a third party", async () => {
    const { party, vendor } = await world();
    const invoice = await ownInvoice(party.id, "own-invoice-for-other");
    const { id, actor } = await mailRun(party, [invoice], "discovery");
    await expect(
      preparePurchaseImport(
        ctx.db,
        prepareInput(id, "other", vendor.shortcode, invoice, "SYN-10"),
        actor,
        decisions({ attribution: "third_party" }),
      ),
    ).rejects.toThrow(/attribution is third_party; owner_default/);
  });

  it("imports a direct platform receipt for the mailbox owner and replays without another admission", async () => {
    const { party, vendor } = await world();
    const shipment = await retain(
      party.id,
      "anchor-shipment",
      "Your order SYN-5 has shipped",
      { threadId: "synthetic-thread-5" },
    );
    const original = await retain(
      party.id,
      "supporting-original",
      "Order SYN-5 confirmed: Synthetic kettle USD 24.00",
      {
        threadId: "synthetic-thread-5",
        sender: "Synthetic Receipt <payments@messaging.squareup.com>",
      },
    );
    const { id, actor } = await mailRun(party, [shipment], "discovery");
    const port = decisions({
      attribution: "recipient",
      relation: "same_purchase",
    });
    const input = prepareInput(
      id,
      "supporting",
      vendor.shortcode,
      original,
      "SYN-5",
    );
    const prepared = await preparePurchaseImport(ctx.db, input, actor, port);
    expect(await rosterOf(id)).toEqual([shipment.id, original.id]);
    expect(await emailRow(original)).toEqual({
      runId: id,
      status: "researching",
    });
    const unavailable = vi.fn<DecisionPort>(async () => {
      throw new Error("Synthetic decision service unavailable on replay");
    });
    await expect(
      preparePurchaseImport(ctx.db, input, actor, unavailable),
    ).resolves.toEqual(prepared);
    expect(unavailable).not.toHaveBeenCalled();
    expect(await rosterOf(id)).toEqual([shipment.id, original.id]);

    const committed = await commitPurchaseImport(
      ctx.db,
      {
        _runExecution: { runId: id, operationId: "commit:supporting" },
        prepareOperationId: "prepare:supporting",
        defaultTrade: "other",
        resolutions: [
          {
            stableOrderId: "supporting",
            stableLineId: "supporting:line-1",
            resolution: {
              kind: "unresolved",
              reason: "Synthetic kettle identity is unconfirmed.",
            },
          },
        ],
      },
      actor,
      port,
    );
    expect(committed.items[0]?.outcome).toBe("created");
    expect(
      await getDb(ctx.db)
        .select({ purchaser: vendorAccount.ledgerPartyId })
        .from(purchase)
        .innerJoin(
          vendorAccount,
          eq(vendorAccount.id, purchase.vendorAccountId),
        )
        .where(and(eq(purchase.orderId, "SYN-5"), notDeleted(purchase))),
    ).toEqual([{ purchaser: party.id }]);
  });

  it.each([
    ["another purchase", { attribution: "recipient", relation: "different" }],
    [
      "a third-party copy",
      { attribution: "third_party", relation: "same_purchase" },
    ],
  ] as const)(
    "refuses a supporting original that is %s and leaves the roster unchanged",
    async (_, answers) => {
      const { party, vendor } = await world();
      const shipment = await retain(party.id, "anchor-6", "Shipped SYN-6");
      const other = await retain(party.id, "other-6", "Order SYN-7 confirmed");
      const { id, actor } = await mailRun(party, [shipment], "discovery");
      await expect(
        preparePurchaseImport(
          ctx.db,
          prepareInput(id, "other", vendor.shortcode, other, "SYN-7"),
          actor,
          decisions(answers),
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        reason: "MAIL_SOURCE_ADMISSION_REFUSED",
        message: expect.stringMatching(/same purchase|attribute/),
      });
      expect(await rosterOf(id)).toEqual([shipment.id]);
      expect(await emailRow(other)).toEqual({ runId: null, status: "pending" });
    },
  );

  it("refuses a supporting original another Run holds, naming that Run", async () => {
    const { party, vendor } = await world();
    const shipment = await retain(party.id, "anchor-8", "Shipped SYN-8");
    const original = await retain(
      party.id,
      "held-8",
      "Order SYN-8 confirmed: Synthetic kettle USD 24.00",
    );
    const holder = await mailRun(party, [original], "discovery");
    await getDb(ctx.db)
      .update(run)
      .set({ status: "paused_auth" })
      .where(eq(run.id, holder.id));
    const [{ shortcode } = { shortcode: "" }] = await getDb(ctx.db)
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, holder.id));
    const { id, actor } = await mailRun(party, [shipment], "discovery");
    await expect(
      preparePurchaseImport(
        ctx.db,
        prepareInput(id, "held", vendor.shortcode, original, "SYN-8"),
        actor,
        decisions({ attribution: "recipient", relation: "same_purchase" }),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "MAIL_SOURCE_HELD_BY_RUN",
      message: expect.stringContaining(`${shortcode}, paused_auth`),
    });
    expect(await rosterOf(id)).toEqual([shipment.id]);
    expect(await emailRow(original)).toEqual({
      runId: holder.id,
      status: "researching",
    });
  });

  it.each(["stated", "incurred"] as const)(
    "refuses to reuse a thread Purchase whose %s total differs from a numberless receipt",
    async (basis) => {
      const { party, vendor } = await world();
      const threadId = "synthetic-numberless-thread";
      const notice = await retain(
        party.id,
        "numberless-anchor",
        "Order SYN-71 shipped",
        { threadId },
      );
      const original = await retain(
        party.id,
        "numberless-receipt",
        "Synthetic kettle USD 24.00\nShipping USD 2.00\nTotal USD 26.00",
        { threadId },
      );
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: "SYN-71",
        purchaserOverrideId: party.id,
        date: "2026-09-20",
        statedTotal: basis === "stated" ? 2500n : null,
      });
      await createPurchaseEventRecord(ctx.db, "expense", {
        purchaseId: target.id,
        name: "Synthetic kettle",
        cost: 2400n,
        future: false,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        date: "2026-09-20",
      });
      await resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: notice.messageId,
          checksum: notice.rawChecksum,
          disposition: {
            kind: "linked",
            purchaseIds: [target.shortcode],
            event: "shipped",
          },
        },
        ctx.actor,
      );
      const repair = fromPartial<ReceiptRepairHandoff>({
        scope: {},
        member: { userId: ctx.actor.userId, ledgerPartyId: party.id },
        purchaserPartyId: party.id,
      });
      const receipt = {
        ...candidate("SYN-71", 26),
        orderId: null,
        lines: [
          ...candidate("SYN-71").lines,
          { title: "Shipping", amount: 2, lineKind: "shipping" as const },
        ],
      };
      await expect(
        numberlessReceiptPurchase(ctx.db, repair, vendor.id, original, receipt),
      ).rejects.toThrow(/may already hold this receipt/);
    },
  );

  it("reuses one preparation when concurrent envelopes submit the same item", async () => {
    const { party, vendor } = await world();
    const source = await retain(
      party.id,
      "concurrent-prepare",
      "Order SYN-71: Synthetic kettle USD 24.00",
    );
    const { id, actor } = await mailRun(party, [source], "foreground");
    const request = prepareInput(
      id,
      "concurrent",
      vendor.shortcode,
      source,
      "SYN-71",
    );
    const prepare = (operationId: string) =>
      preparePurchaseImport(
        ctx.db,
        {
          ...request,
          _runExecution: { ...request._runExecution, operationId },
        },
        actor,
        decisions({ attribution: "recipient" }),
      );
    const [first, second] = await Promise.all([
      prepare("prepare:concurrent-one"),
      prepare("prepare:concurrent-two"),
    ]);
    expect(second).toEqual(first);
    expect(await getDb(ctx.db).select().from(importPreparedOrder)).toHaveLength(
      1,
    );
  });

  it("admits the supporting original before writing its verified Purchase link", async () => {
    const { party, vendor } = await world();
    const notice = await retain(
      party.id,
      "notice-for-link",
      "Delivery for tracking TRK-12",
    );
    const bridge = await retain(
      party.id,
      "bridge-for-link",
      "Order SYN-12 shipped with tracking TRK-12",
    );
    const original = await retain(
      party.id,
      "original-for-link",
      "Order SYN-12 confirmed: Synthetic kettle USD 24.00",
    );
    const target = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYN-12",
    });
    const { id, actor } = await mailRun(party, [notice], "discovery");
    await expect(
      resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: original.messageId,
          checksum: original.rawChecksum,
          disposition: {
            kind: "linked",
            purchaseIds: [target.shortcode],
            event: "confirmation",
            via: [{ mailboxId, messageId: bridge.messageId }],
          },
        },
        actor,
        undefined,
        sharedIdentifierDecisions(),
      ),
    ).resolves.toMatchObject({
      status: "completed",
      purchaseIds: [target.shortcode],
    });
    expect(await rosterOf(id)).toEqual([notice.id, bridge.id, original.id]);
  });

  it("admits an order traced from a carrier notice through the shipping Email naming both identifiers", async () => {
    const { party, vendor } = await world();
    const notice = await retain(
      party.id,
      "carrier-notice",
      "Expected delivery today for tracking TRK-12",
    );
    const bridge = await retain(
      party.id,
      "fulfilment-notice",
      "Order SYN-12 shipped with tracking TRK-12",
    );
    const original = await retain(
      party.id,
      "traced-original",
      "Order SYN-12 confirmed: Synthetic kettle USD 24.00",
    );
    const { id, actor } = await mailRun(party, [notice], "discovery");
    const port = sharedIdentifierDecisions();
    await expect(
      preparePurchaseImport(
        ctx.db,
        prepareInput(id, "traced", vendor.shortcode, original, "SYN-12"),
        actor,
        port,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "MAIL_SOURCE_ADMISSION_REFUSED",
      message: expect.stringMatching(/same purchase.*via/),
    });
    expect(await rosterOf(id)).toEqual([notice.id]);

    const prepared = await preparePurchaseImport(
      ctx.db,
      prepareInput(id, "traced", vendor.shortcode, original, "SYN-12", [
        bridge,
      ]),
      actor,
      port,
    );
    expect(prepared.orders).toHaveLength(1);
    expect(await rosterOf(id)).toEqual([notice.id, bridge.id, original.id]);
    expect(await emailRow(bridge)).toEqual({
      runId: id,
      status: "researching",
    });
  });

  it.each([
    ["original first", ["original", "forwarded"]],
    ["forwarded copy first", ["forwarded", "original"]],
  ] as const)(
    "converges an order's original and self-forwarded copy on one Purchase and one spend (%s)",
    async (_, order) => {
      const { party, vendor } = await world();
      const sources = {
        original: await retain(
          party.id,
          "order-original",
          "Order SYN-8 confirmed: Synthetic kettle USD 24.00",
        ),
        forwarded: await retain(
          party.id,
          "order-forwarded",
          "Fwd: Order SYN-8 confirmed: Synthetic kettle USD 24.00",
        ),
      };
      for (const key of order)
        await memberImport(ctx.db, ctx.actor, {
          key,
          orders: [
            {
              stableOrderId: key,
              vendorId: vendor.shortcode,
              source: mailSource(sources[key]),
              extraction: { status: "ready", candidate: candidate("SYN-8") },
            },
          ],
          defaultTrade: "other",
        });
      const purchases = await getDb(ctx.db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(and(eq(purchase.orderId, "SYN-8"), notDeleted(purchase)));
      expect(purchases).toHaveLength(1);
      const spend = await getDb(ctx.db)
        .select({ cost: expense.cost })
        .from(expense)
        .where(
          and(eq(expense.purchaseId, purchases[0]!.id), notDeleted(expense)),
        );
      expect(
        spend.reduce((sum, row) => sum + Number(row.cost ?? 0n) / 100, 0),
      ).toBe(24);
    },
  );
});
