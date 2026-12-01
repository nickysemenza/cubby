/**
 * Failures: a transfer, incoming payment or reimbursement Email can only stay
 * unresolved or becomes a Purchase/Expense; Pi associates it with a
 * transaction whose provider identifier, amount or direction differs, or whose
 * identifier another transaction also holds; a forwarded copy's event is
 * trusted; a member's explicit review is refused for lacking a model verdict.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, type RunId } from "@cubby/schemas/identifiers";
import {
  mailResolveInput,
  type MailFinancialEventModelOutput,
} from "@cubby/schemas/mailbox-research";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { workflowCommandBody } from "@cubby/schemas/workflow-command";
import { sha256Hex } from "@cubby/shared/sha256";
import { eq, like } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as decisionModel from "~/server/ai/decision-model";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import { getDb } from "~/server/db/helpers/core";
import {
  aiUsage,
  ask,
  auditLog,
  decision,
  email as emailTable,
  expense,
  financialTransactionAllocation,
  purchase,
  run as runTable,
  runOperation,
  vendor,
} from "~/server/db/schema";
import { emailFinancialAssociationsRead as emailFinancialAssociation } from "~/server/domains/email/repo/email-decision-sql";
import { emailReviewReport } from "~/server/domains/email/repo/report-email";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { createTestRequestContext } from "~/server/testing/request-context";

import { readMail, resolveMail } from "./mail-tool";
import {
  memberImportWorld,
  retainedMailFixture,
} from "./order-import.fixtures";

const mailboxId = "synthetic-financial-mailbox";
const body =
  "Synthetic Friend paid you $40.00 for dinner. Transaction ID SYN-P2P-77. Deposited to Synthetic checking.";

const attribution = (choice: "c0" | "c1") =>
  vi.fn<DecisionPort>(async () => ({
    answers: {
      selection: {
        type: "choice",
        choice,
        confidence: 0.97,
        probabilities: { c0: 0.01, c1: 0.01, c2: 0.01, [choice]: 0.97 },
      },
    },
  }));

const reported = (
  overrides: Partial<MailFinancialEventModelOutput> = {},
): MailFinancialEventModelOutput => ({
  kind: "reimbursement",
  confidence: "high",
  amountText: "$40.00",
  currency: "USD",
  sourceAccountLabel: "Synthetic checking",
  providerEventId: "SYN-P2P-77",
  occurredOn: null,
  counterpartyLabel: "Synthetic Friend",
  ...overrides,
});

describe("financial-only Email evidence", () => {
  const ctx = withTestDb();
  afterEach(() => vi.restoreAllMocks());

  async function world(
    transaction: {
      amount?: number;
      kind?: "income" | "purchase";
      ref?: string;
    } = {},
  ) {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic checking",
      identity: { kind: "cash" },
      ledgerPartyId: party.shortcode,
    });
    const posted = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: transaction.kind ?? "income",
      amount: transaction.amount ?? -40,
      status: "posted",
      transactionDate: "2026-09-10",
      postedDate: "2026-09-11",
      merchant: "Synthetic Friend",
      sourceRefs: [
        {
          source: "synthetic-p2p",
          externalId: transaction.ref ?? "SYN-P2P-77",
        },
      ],
    });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-p2p-notice",
      checksum: await sha256Hex(body),
      content: { snippet: null, bodyText: body, bodyHtml: null },
    });
    const owner = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      status: "running",
      trigger: "discovery",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: "member",
      input: mailResearchRunInput.parse({
        kind: "mail_research",
        sources: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
      }),
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({ runId: owner.id, status: "researching" })
      .where(eq(emailTable.orderMailId, mail.id));
    const pi: ActorContext = {
      ...ctx.actor,
      agentId: "pi:synthetic",
      runId: owner.id as RunId,
    };
    return { account, posted, mail, pi };
  }

  const resolveInput = (
    mail: Awaited<ReturnType<typeof world>>["mail"],
    transactionId: string,
  ) => ({
    mailboxId,
    messageId: mail.messageId,
    checksum: mail.rawChecksum,
    disposition: {
      kind: "financial" as const,
      transactionId: parseShortcodeFor("financialTransaction", transactionId),
      reason: "Synthetic reimbursement notice for this deposit",
    },
  });

  /** A member resolves only an Email no live Run holds. */
  const holdFor = (mail: { id: string }, runId: RunId | null) =>
    getDb(ctx.db)
      .update(emailTable)
      .set({ runId })
      .where(eq(emailTable.orderMailId, mail.id));

  async function associations() {
    return getDb(ctx.db)
      .select({
        transactionId: emailFinancialAssociation.transactionId,
        sourceAccountLabel: emailFinancialAssociation.sourceAccountLabel,
      })
      .from(emailFinancialAssociation);
  }

  it("reuses an accepted reimbursement mapping without spending, idempotently", async () => {
    const { account, posted, mail, pi } = await world();
    await holdFor(mail, null);
    await resolveMail(
      ctx.db,
      {
        ...resolveInput(mail, posted.output.id),
        disposition: {
          kind: "financial",
          transactionId: posted.output.id,
          reason: "Member verified the deposit",
          review: {
            reviewedAccountId: account.output.id,
            sourceAccountLabel: "Synthetic checking",
          },
        },
      },
      ctx.actor,
    );
    await holdFor(mail, pi.runId);
    vi.spyOn(runFeature, "runStructuredFeature").mockResolvedValue(reported());
    const input = resolveInput(mail, posted.output.id);
    await expect(
      resolveMail(ctx.db, input, pi, undefined, attribution("c0")),
    ).resolves.toMatchObject({ disposition: "financial", purchaseIds: [] });
    await resolveMail(ctx.db, input, pi, undefined, attribution("c0"));
    expect(await associations()).toEqual([
      {
        transactionId: expect.any(String),
        sourceAccountLabel: "Synthetic checking",
      },
    ]);
    expect(await getDb(ctx.db).select().from(purchase)).toEqual([]);
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);
  });

  it("refuses an unqualified equal provider id without an accepted cross-provider mapping", async () => {
    const { posted, mail, pi } = await world();
    vi.spyOn(runFeature, "runStructuredFeature").mockResolvedValue(reported());
    await expect(
      resolveMail(
        ctx.db,
        resolveInput(mail, posted.output.id),
        pi,
        undefined,
        attribution("c0"),
      ),
    ).rejects.toThrow(/cross-provider/);
    expect(await associations()).toEqual([]);
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);
  });

  it.each([
    ["a forwarded copy", attribution("c1"), reported(), {}],
    [
      "another identifier",
      attribution("c0"),
      reported(),
      { ref: "SYN-P2P-78" },
    ],
    ["another amount", attribution("c0"), reported(), { amount: -41 }],
    ["the opposite direction", attribution("c0"), reported(), { amount: 40 }],
    [
      "a purchase charge",
      attribution("c0"),
      reported(),
      { kind: "purchase" as const, amount: 40 },
    ],
  ] as const)(
    "refuses Pi's association for %s",
    async (_, decide, output, transaction) => {
      const { posted, mail, pi } = await world(transaction);
      vi.spyOn(runFeature, "runStructuredFeature").mockResolvedValue(output);
      await expect(
        resolveMail(
          ctx.db,
          resolveInput(mail, posted.output.id),
          pi,
          undefined,
          decide,
        ),
      ).rejects.toThrow(/verify|match|uniquely/);
      expect(await associations()).toEqual([]);
    },
  );

  const label = "Visa card ending in 2048";
  const noticeBody =
    "Your autopay of $40.00 to Visa card ending in 2048 is scheduled for September 10, 2026.";
  async function paymentWorld(
    options: {
      amount?: bigint;
      anotherAccount?: boolean;
      duplicate?: boolean;
      nonPayment?: boolean;
      printedLabel?: string;
      reportedLabel?: string;
      network?: "amex" | "visa";
      secondNetwork?: "visa" | "mastercard";
      otherIssuer?: boolean;
      legacySender?: boolean;
      sharedDomain?: "one-card" | "two-cards";
      fundingAccount?: boolean;
      fundingMatches?: 0 | 1 | 2;
    } = {},
  ) {
    const { party, vendor: issuer } = await memberImportWorld(
      ctx.db,
      ctx.actor,
      {
        vendor: {
          name: "Synthetic Bank A",
          website: "https://issuer-a.example",
        },
      },
    );
    const sender = options.otherIssuer
      ? "payments@issuer-b.example"
      : "payments@issuer-a.example";
    if (options.otherIssuer)
      await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Bank B",
        website: "https://issuer-b.example",
      });
    const merchant = options.legacySender
      ? await insertWithShortcode(ctx.db, "vendor", {
          name: "Synthetic Merchant",
          website: "https://merchant.example",
          orderEmailSenders: [sender],
        })
      : null;
    const printedLabel =
      options.printedLabel ??
      (options.fundingAccount ? "Synthetic checking" : label);
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: options.fundingAccount
        ? { kind: "bank_account", accountType: "checking" }
        : { kind: "credit_card", network: options.network ?? "visa" },
      providerVendorId: merchant?.id ?? issuer.id,
      sourceAliases: [
        {
          source: options.fundingAccount
            ? issuer.shortcode
            : "some-other-provider",
          alias: printedLabel,
          externalAccountId: null,
        },
      ],
      ledgerPartyId: party.id,
      cardNumbers: options.fundingAccount
        ? []
        : [
            {
              last4: "2048",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
    });
    if (options.secondNetwork)
      await insertWithShortcode(ctx.db, "financialAccount", {
        name: "Synthetic sibling card",
        identity: { kind: "credit_card", network: options.secondNetwork },
        providerVendorId: issuer.id,
        ledgerPartyId: party.id,
        cardNumbers: card.cardNumbers,
      });
    if (options.sharedDomain) {
      const brand = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Card Brand",
        website: "https://cards.issuer-a.example",
      });
      if (options.sharedDomain === "two-cards")
        await insertWithShortcode(ctx.db, "financialAccount", {
          name: "Synthetic brand card",
          identity: { kind: "credit_card", network: "visa" },
          providerVendorId: brand.id,
          ledgerPartyId: party.id,
          cardNumbers: card.cardNumbers,
        });
    }
    const other = options.anotherAccount
      ? await insertWithShortcode(ctx.db, "financialAccount", {
          name: "Synthetic second card",
          identity: { kind: "credit_card", network: "visa" },
          ledgerPartyId: party.id,
        })
      : null;
    const payment = () =>
      insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: other?.id ?? card.id,
        kind: "credit_card_payment",
        amount: options.amount ?? -4000n,
        postedDate: "2026-09-13",
        status: "posted",
      });
    const posted = await payment();
    if (options.duplicate) await payment();
    const funding = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic checking",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: party.id,
    });
    const fundingPayment = () =>
      insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: funding.id,
        kind: "credit_card_payment",
        amount: 4000n,
        postedDate: "2026-09-13",
        status: "posted",
      });
    const debit = options.fundingMatches === 0 ? null : await fundingPayment();
    if (options.fundingMatches === 2) await fundingPayment();
    const session = {
      ...ctx.actor,
      channel: "mcp" as const,
      oauthClientId: "synthetic-session",
      agentId: "member-session:synthetic-session",
    };
    vi.spyOn(runFeature, "runStructuredFeature").mockResolvedValue(
      reported({
        kind: options.nonPayment ? "none" : "card_repayment",
        sourceAccountLabel: options.reportedLabel ?? printedLabel,
        providerEventId: null,
        occurredOn: "September 10, 2026",
        counterpartyLabel: null,
      }),
    );
    async function notice(messageId: string) {
      const text = options.nonPayment
        ? "Your monthly newsletter is ready."
        : noticeBody.replace(label, printedLabel);
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId,
        checksum: await sha256Hex(text),
        bodyText: text,
        sender,
      });
      const input = resolveInput(mail, posted.shortcode);
      const expected = (await readMail(ctx.db, input, session)).state;
      const resolve = () =>
        resolveMail(
          ctx.db,
          {
            ...input,
            expected,
            _runExecution: { operationId: messageId },
          },
          session,
          undefined,
          attribution("c0"),
        );
      const preview = () =>
        resolveMail(
          ctx.db,
          { ...input, expected, dryRun: true },
          session,
          undefined,
          attribution("c0"),
        );
      return { input, resolve, preview, mail };
    }
    return {
      card,
      posted,
      debit,
      session,
      notice,
      ...(await notice("synthetic-payment-notice")),
    };
  }

  it("links the one posted payment as agent evidence and replays without a member review or spending", async () => {
    const { resolve, input, session, card, posted, debit, mail } =
      await paymentWorld({
        sharedDomain: "one-card",
        printedLabel: "Visa®\u00a0card  ending in 2048",
        reportedLabel: label,
      });
    const before = (await readMail(ctx.db, input, session)).state;
    const db = getDb(ctx.db);
    const snapshot = async () => ({
      runs: await db.select().from(runTable).orderBy(runTable.id),
      operations: await db.select().from(runOperation).orderBy(runOperation.id),
      audit: await db.select().from(auditLog).orderBy(auditLog.id),
      decisions: await db.select().from(decision).orderBy(decision.id),
      asks: await db.select().from(ask).orderBy(ask.id),
      usage: await db.select().from(aiUsage).orderBy(aiUsage.id),
      vendorSenders: await db
        .select({
          id: vendor.id,
          senders: vendor.orderEmailSenders,
          policies: vendor.orderEmailSenderPolicies,
        })
        .from(vendor)
        .orderBy(vendor.id),
    });
    const beforePreview = await snapshot();
    const [email] = await getDb(ctx.db)
      .select({ shortcode: emailTable.shortcode })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    const runChoices = decisionModel.runDecisionChoices;
    vi.spyOn(decisionModel, "runDecisionChoices").mockImplementation((args) =>
      runChoices(args.map((arg) => ({ ...arg, port: attribution("c0") }))),
    );
    const context = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const principal = systemPrincipal(
      {
        ...context,
        actorContext: {
          ...context.actorContext,
          channel: "api",
          agentId: "member-session:synthetic-cli",
        },
      },
      { channel: "cli", credential: "bearer" },
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () => principal,
    });
    const operation = "purchaseImport.mailResolve";
    const dryRun = await handleOperationRequest(
      new Request(`https://cubby.example/api/operations/${operation}`, {
        method: "POST",
        body: JSON.stringify({
          operation,
          input: { ...input, expected: before, dryRun: true },
        }),
      }),
    );
    expect(await dryRun.json()).toMatchObject({
      ok: true,
      data: {
        preview: {
          emailId: email?.shortcode,
          transactionId: posted.shortcode,
          matchedAccountId: card.shortcode,
          fundingTransactionId: debit?.shortcode,
        },
        financialAssociations: [],
      },
    });
    expect((await readMail(ctx.db, input, session)).state).toEqual(before);
    expect(await associations()).toEqual([]);
    expect(await snapshot()).toEqual(beforePreview);
    const result = await resolve();
    expect(await resolve()).toEqual(result);
    const { financialAssociations } = await readMail(ctx.db, input, session);
    expect(financialAssociations).toEqual([
      {
        proposedBy: "agent",
        authority: "automatic",
        matchedAccountId: card.shortcode,
        transactionId: posted.shortcode,
        sourceAccountLabel: label,
        evidenceChecksum: mail.rawChecksum,
        matchedAt: expect.any(String),
        currentAccountId: card.shortcode,
        matchedAccountDeleted: false,
        transactionDeleted: false,
        accountChanged: false,
        match: {
          amountMinor: 4000,
          currency: "USD",
          paymentDate: "2026-09-10",
          accountRule: "card_last_four",
        },
      },
    ]);
    const assignments = await getDb(ctx.db)
      .select({ actorKind: decision.actorKind, value: decision.value })
      .from(decision)
      .where(like(decision.field, "financial:%"));
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toMatchObject({
      actorKind: "agent",
      value: { proposedBy: "agent", authority: "automatic" },
    });
    expect(assignments[0]?.value).not.toHaveProperty("reviewedAccountId");
    expect(runFeature.runStructuredFeature).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ subscriptionRequired: true }),
    );
    expect(
      await getDb(ctx.db).select().from(financialTransactionAllocation),
    ).toEqual([]);
    expect(await getDb(ctx.db).select().from(purchase)).toEqual([]);
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);

    const report = await emailReviewReport(
      ctx.db,
      email!.shortcode,
      null,
      ctx.actor,
    );
    const correction = report
      .flatMap((block) => (block.kind === "records" ? block.rows : []))
      .flatMap((row) => row.commands ?? [])
      .find((command) => command.label === "Correct payment link");
    if (correction?.request.kind !== "operation")
      throw new Error("Missing payment correction command");
    const replacement = await insertWithShortcode(
      ctx.db,
      "financialTransaction",
      {
        accountId: card.id,
        kind: "credit_card_payment",
        amount: -4000n,
        postedDate: "2026-09-17",
        status: "posted",
      },
    );
    const corrected = await resolveMail(
      ctx.db,
      mailResolveInput.parse(
        workflowCommandBody(correction.request, {
          transaction: replacement.shortcode,
          account: card.shortcode,
          label,
          reason: "Member verified the later posting",
        }),
      ),
      ctx.actor,
    );
    expect(corrected.financialAssociations).toEqual([
      expect.objectContaining({
        transactionId: replacement.shortcode,
        reviewedAccountId: card.shortcode,
        reviewReason: "Member verified the later posting",
      }),
    ]);
  });

  it.each([
    [
      "two candidate payments",
      { duplicate: true },
      /more than one posted payment/i,
    ],
    ["an amount off by one cent", { amount: -4001n }, /to the cent/],
    [
      "a payment on another account",
      { anotherAccount: true },
      /different account/,
    ],
    [
      "a non-payment Email",
      { nonPayment: true },
      /does not confidently confirm one financial event/,
    ],
    [
      "a shared issuer domain with two matching cards",
      { sharedDomain: "two-cards" },
      /sender must uniquely identify/,
    ],
    [
      "a reported account ending with different digits",
      { reportedLabel: "Visa card ending in 2047" },
      /A reported value is not in the original/,
    ],
    [
      "a missing funding debit",
      { fundingMatches: 0 },
      /Exactly one posted funding debit/,
    ],
    [
      "two candidate funding debits",
      { fundingMatches: 2 },
      /Exactly one posted funding debit/,
    ],
  ] as const)("refuses %s as invalid input", async (_, options, message) => {
    const { resolve, preview } = await paymentWorld(options);
    const refusal = {
      code: "BAD_REQUEST",
      reason: "MAIL_REQUEST_REFUSED",
      message: expect.stringMatching(message),
    };
    await expect(preview()).rejects.toMatchObject(refusal);
    await expect(resolve()).rejects.toMatchObject(refusal);
    expect(await associations()).toEqual([]);
  });

  it.each([
    ["Account Ending: 72048", { network: "amex" }, true],
    ["Account Ending: 20489", { network: "amex" }, false],
    ["Account Ending: 772048", { network: "amex" }, false],
    ["Account Ending: 72048", { network: "visa" }, false],
    ["Card ending in 2048", {}, true],
    ["Card ending in 2048", { secondNetwork: "mastercard" }, false],
    ["Visa ending in 2048", { secondNetwork: "mastercard" }, true],
    ["Mastercard ending in 2048", {}, false],
    ["Master®card ending in 2048", {}, false],
  ] as const)(
    "matches scheduled payment label %s with %j (eligible %s)",
    async (printedLabel, options, eligible) => {
      const { resolve, posted } = await paymentWorld({
        ...options,
        printedLabel,
      });
      const result = await resolve().then(
        (out) => out.financialAssociations?.[0]?.transactionId,
        (error: unknown) => error,
      );
      const refusal = expect.objectContaining({
        reason: "MAIL_REQUEST_REFUSED",
        message: expect.stringMatching(/verified issuer/),
      });
      expect(result).toEqual(eligible ? posted.shortcode : refusal);
      expect(await associations()).toHaveLength(eligible ? 1 : 0);
    },
  );

  it.each([
    ["another issuer's notice", { otherIssuer: true }],
    ["a notice listed as a legacy merchant sender", { legacySender: true }],
  ] as const)(
    "refuses %s even when the label and posted payment fit the tracked card",
    async (_, options) => {
      const { resolve } = await paymentWorld(options);
      await expect(resolve()).rejects.toMatchObject({
        reason: "MAIL_REQUEST_REFUSED",
        message: expect.stringMatching(/verified issuer/),
      });
      expect(await associations()).toEqual([]);
    },
  );

  it.each([
    ["card-side reversal", { amount: 4000n }, /negative inflow/],
    [
      "funding account",
      { amount: 4000n, fundingAccount: true },
      /credit-card account receiving/,
    ],
  ] as const)("refuses the %s as the paid card", async (_, options, reason) => {
    const { resolve } = await paymentWorld(options);
    await expect(resolve()).rejects.toMatchObject({
      reason: "MAIL_REQUEST_REFUSED",
      message: expect.stringMatching(reason),
    });
    expect(await associations()).toEqual([]);
  });

  it.each(["member", "agent", "system"] as const)(
    "respects the %s author of an unresolved judgment",
    async (author) => {
      const { input, session } = await paymentWorld();
      const actor =
        author === "agent"
          ? session
          : author === "system"
            ? { ...ctx.actor, channel: "system" as const }
            : ctx.actor;
      const state = async () => (await readMail(ctx.db, input, session)).state;
      await resolveMail(
        ctx.db,
        {
          ...input,
          expected: await state(),
          _runExecution: { operationId: "set-wait" },
          disposition: {
            kind: "unresolved",
            category: "member_decision",
            reason: "Confirm which card was paid",
          },
        },
        actor,
      );
      const expected = await state();
      expect(expected?.status).toBe("unsettled");
      const link = resolveMail(
        ctx.db,
        { ...input, expected, _runExecution: { operationId: "link-payment" } },
        session,
        undefined,
        attribution("c0"),
      );
      const result = await link.then(
        (linked) => linked.disposition,
        (error: unknown) => error,
      );
      const refusal = expect.objectContaining({
        reason: "MAIL_REQUEST_REFUSED",
        message: expect.stringMatching(/member decision protects/i),
      });
      expect(result).toEqual(author === "member" ? refusal : "financial");
      expect(await associations()).toHaveLength(author === "member" ? 0 : 1);
      expect((await state())?.status).toBe(
        author === "member" ? "unsettled" : "completed",
      );
    },
  );

  it("refuses a payment already associated with a different notice", async () => {
    const { resolve, notice } = await paymentWorld();
    await resolve();
    const second = await notice("synthetic-second-notice");
    await expect(second.resolve()).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringMatching(/another payment notice/i),
    });
    expect(await associations()).toHaveLength(1);
  });

  it("records a member's explicit review without a model verdict", async () => {
    const { account, posted, mail } = await world({ ref: "SYN-UNRELATED" });
    await holdFor(mail, null);
    const structured = vi.spyOn(runFeature, "runStructuredFeature");
    const principal = systemPrincipal(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      { channel: "cli", credential: "api-key" },
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () => principal,
    });
    const operation = "purchaseImport.mailResolve";
    const refusal = await handleOperationRequest(
      new Request(`https://cubby.example/api/operations/${operation}`, {
        method: "POST",
        body: JSON.stringify({
          operation,
          input: resolveInput(mail, posted.output.id),
        }),
      }),
    );
    expect(refusal.status).toBe(400);
    expect(await refusal.json()).toMatchObject({
      reason: "MAIL_REQUEST_REFUSED",
      message: expect.stringContaining("Name the reviewed account"),
    });
    await resolveMail(
      ctx.db,
      {
        ...resolveInput(mail, posted.output.id),
        disposition: {
          kind: "financial",
          transactionId: posted.output.id,
          reason: "Member matched the reimbursement deposit",
          review: {
            reviewedAccountId: account.output.id,
            sourceAccountLabel: "Synthetic checking",
          },
        },
      },
      ctx.actor,
    );
    expect(
      (await readMail(ctx.db, resolveInput(mail, posted.output.id), ctx.actor))
        .financialAssociations,
    ).toEqual([
      expect.objectContaining({
        reviewedAccountId: account.output.id,
        reviewReason: "Member matched the reimbursement deposit",
      }),
    ]);
    expect(structured).not.toHaveBeenCalled();
    expect(await associations()).toHaveLength(1);
  });
});
