import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it } from "vitest";

import { modelInput } from "~/server/ai/model-asks";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { ask } from "~/server/db/kernel-schema";
import { getRelationalDb } from "~/server/db/relational";
import {
  expense,
  financialTransaction,
  financialAccount,
} from "~/server/db/schema";
import {
  purchase as purchaseTable,
  sourceTransactionRecord,
  vendor as vendorTable,
} from "~/server/db/schema";
import {
  financialTransactionScaffold,
  updateFinancialTransaction,
} from "~/server/domains/financial-transaction/repo/financial-transaction";
import { readOrderReviewCandidates } from "~/server/domains/purchase-money/repo/order-purchase-review";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
import { changed, decide, reconcileNow } from "~/server/kernel/api";
import { runQueuedAsks } from "~/server/kernel/ask";
import { productionKernel } from "~/server/kernel/kernel";
import { updateThroughKernel } from "~/server/testing/entity-kernel";

import { recordSourceTransactionRecords } from "./source-transaction-record";
import { createStatementSpendingHelpers } from "./statement-spending.fixtures";

describe("statement spending booking, bank evidence, and voids", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));
  const { fixture, applyKernelCharge, ledgerRows, expectFixedPoint } =
    createStatementSpendingHelpers(ctx);

  it("stores statement lumps in cents and reports candidate amounts in dollars", async () => {
    const setup = await fixture("money-unit-boundary", "member", 19.99);
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const result = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "book", kindOverride: "purchase" },
      }),
    );
    expect(result.status).toBe("applied");
    const [seller] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    const [account] = await getDb(ctx.db)
      .select()
      .from(financialAccount)
      .where(eq(financialAccount.shortcode, setup.account.output.id));
    const candidates = await readOrderReviewCandidates(
      ctx.db,
      {
        ledgerPartyId: account!.ledgerPartyId!,
        vendorId: seller!.id,
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-order",
        threadId: null,
        receivedAt: new Date("2026-05-04T20:00:00Z"),
      },
      { lumpAmount: 19.99 },
    );
    expect(candidates).toEqual([
      expect.objectContaining({ basis: "statement_lump", amount: 19.99 }),
    ]);
    expect(
      await getDb(ctx.db)
        .select({ amountMinor: sql`sum(${expense.cost})::int` })
        .from(expense)
        .innerJoin(purchaseTable, eq(expense.purchaseId, purchaseTable.id)),
    ).toEqual([{ amountMinor: 1999 }]);
    await expectFixedPoint();
  });

  it.each([
    { dateKind: "posted", transactionDate: null, postedDate: "2026-05-04" },
    {
      dateKind: "transaction",
      transactionDate: "2026-05-04",
      postedDate: null,
    },
    { dateKind: "unknown", transactionDate: "2026-05-04", postedDate: null },
  ] as const)(
    "projects a $dateKind statement day into one date field",
    async ({ dateKind, transactionDate, postedDate }) => {
      const setup = await fixture(
        null,
        "member",
        42.5,
        true,
        undefined,
        dateKind,
      );
      const [observation] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord);
      const request = statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "create", kindOverride: "purchase" },
      });
      expect((await decideStatement(ctx.db, ctx.actor, request)).status).toBe(
        "applied",
      );
      const transactions = () =>
        getRelationalDb(ctx.db).query.financialTransaction.findMany();
      const before = await transactions();
      expect(before).toEqual([
        expect.objectContaining({
          transactionDate,
          postedDate,
          status: "posted",
          amount: 4250n,
        }),
      ]);
      await expectFixedPoint();
      expect(await transactions()).toEqual(before);

      const transactionCode = parseShortcodeFor(
        "financialTransaction",
        before[0]!.shortcode,
      );
      const updatedNotes = await updateFinancialTransaction(
        ctx.db,
        transactionCode,
        { notes: "Synthetic source note" },
        ctx.actor,
      );
      expect(updatedNotes.output).toMatchObject({
        status: "posted",
        amount: 42.5,
        transactionDate,
        postedDate,
      });

      const additionalDate = "2026-05-06";
      const independentDates =
        dateKind === "transaction"
          ? { transactionDate, postedDate: additionalDate }
          : { transactionDate: additionalDate, postedDate: "2026-05-04" };
      const edited = await updateFinancialTransaction(
        ctx.db,
        transactionCode,
        independentDates,
        ctx.actor,
      );
      expect(edited.output).toMatchObject({
        status: "posted",
        amount: 42.5,
        ...independentDates,
      });
      const withIndependentDates = await transactions();
      const scope = { kind: "bankEvent", key: observation!.eventId };
      if (dateKind === "unknown") {
        await decide(ctx.db, ctx.actor, [
          {
            channel: "assignment",
            kind: "release",
            subject: `financialTransaction:${before[0]!.id}`,
            field: "transactionDate",
            scopes: [scope],
          },
          {
            channel: "assignment",
            kind: "release",
            subject: `financialTransaction:${before[0]!.id}`,
            field: "postedDate",
            scopes: [scope],
          },
        ]);
      }
      const [reconciled] = await reconcileNow(ctx.db, [scope]);
      expect(reconciled?.gaps).toEqual([]);
      expect((await transactions())[0]).toMatchObject(independentDates);
      await expectFixedPoint();
      expect(await transactions()).toEqual(withIndependentDates);
    },
  );

  it("reopens accepted bank evidence for a posted batch and a revised statement amount", async () => {
    const setup = await fixture(
      "synthetic-rebatched-posting",
      "member",
      42.5,
      true,
      undefined,
      "unknown",
      "pending",
    );
    const db = getDb(ctx.db);
    const [original] = await db.select().from(sourceTransactionRecord);
    const scope = { kind: "bankEvent", key: original!.eventId };
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: original!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "create", kindOverride: "purchase" },
      }),
    );
    await reconcileNow(ctx.db, [scope]);
    expect((await ledgerRows()).transactions[0]?.postedDate).toBeNull();
    const postedImport = {
      ...setup.input.import,
      dateKind: "posted" as const,
      fingerprint: "synthetic-posted-batch",
    };
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        import: postedImport,
        rows: setup.input.rows.map((row) => ({
          ...row,
          providerStatus: "posted" as const,
        })),
      },
      ctx.actor,
    );
    const [posted] = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.providerStatus, "posted"));
    await updateThroughKernel(
      ctx.db,
      ctx.actor,
      "sourceTransactionRecord",
      parseShortcodeFor("sourceTransactionRecord", original!.shortcode),
      {
        supersededByRowId: parseShortcodeFor(
          "sourceTransactionRecord",
          posted!.shortcode,
        ),
      },
    );
    await reconcileNow(ctx.db, [scope]);
    expect((await ledgerRows()).transactions[0]?.postedDate).toBe("2026-05-04");

    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        import: {
          ...postedImport,
          fingerprint: "synthetic-posted-amount-revision",
        },
        rows: setup.input.rows.map((row) => ({
          ...row,
          providerAmount: -43,
          providerStatus: "posted" as const,
        })),
      },
      ctx.actor,
    );
    const [revised] = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.amount, 4300n));
    await updateThroughKernel(
      ctx.db,
      ctx.actor,
      "sourceTransactionRecord",
      parseShortcodeFor("sourceTransactionRecord", posted!.shortcode),
      {
        supersededByRowId: parseShortcodeFor(
          "sourceTransactionRecord",
          revised!.shortcode,
        ),
      },
    );
    await reconcileNow(ctx.db, [scope]);
    expect((await ledgerRows()).transactions[0]?.amount).toBe(4300n);
  });

  it("updates independently proven bank facts when an untyped revision conflicts with recorded dates", async () => {
    const setup = await fixture(
      "synthetic-untyped-revision",
      "member",
      42.5,
      true,
      undefined,
      "unknown",
      "pending",
    );
    const [original] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const request = statementDecisionInput.parse({
      observationId: original!.shortcode,
      accountId: setup.account.output.id,
      application: { action: "create", kindOverride: "purchase" },
    });
    const initial = await decideStatement(ctx.db, ctx.actor, request);
    const [first] = (await ledgerRows()).transactions;
    const transactionId = parseShortcodeFor(
      "financialTransaction",
      first!.shortcode,
    );
    const scope = { kind: "bankEvent", key: original!.eventId };
    await updateFinancialTransaction(
      ctx.db,
      transactionId,
      { transactionDate: "2026-05-02" },
      ctx.actor,
    );
    const [memberEdited] = await reconcileNow(ctx.db, [scope]);
    expect(memberEdited?.gaps).toEqual([]);
    expect((await ledgerRows()).transactions[0]).toMatchObject({
      id: first!.id,
      transactionDate: "2026-05-02",
      postedDate: null,
    });
    await updateFinancialTransaction(
      ctx.db,
      transactionId,
      { transactionDate: original!.statementDate },
      ctx.actor,
    );
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "release",
        subject: `financialTransaction:${first!.id}`,
        field: "transactionDate",
        scopes: [scope],
      },
    ]);
    let priorShortcode = original!.shortcode;
    for (const statementDate of ["2026-05-05", "2026-05-07"]) {
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...setup.input,
          import: {
            ...setup.input.import,
            fingerprint: `synthetic-untyped-revised-day-${statementDate}`,
          },
          rows: setup.input.rows.map((row) => ({
            ...row,
            providerAmount: -43,
            providerStatus: "posted" as const,
            statementDate,
            merchant: "Synthetic Orchard Revised",
          })),
        },
        ctx.actor,
      );
      const revision = (
        await getDb(ctx.db).select().from(sourceTransactionRecord)
      ).find((row) => row.statementDate === statementDate)!;
      await updateThroughKernel(
        ctx.db,
        ctx.actor,
        "sourceTransactionRecord",
        parseShortcodeFor("sourceTransactionRecord", priorShortcode),
        {
          supersededByRowId: parseShortcodeFor(
            "sourceTransactionRecord",
            revision.shortcode,
          ),
        },
      );
      const [reconciled] = await reconcileNow(ctx.db, [scope]);
      expect(reconciled?.gaps).toContainEqual(
        expect.objectContaining({
          input:
            "Whether the revised statement day is a transaction or posting date",
        }),
      );
      expect((await ledgerRows()).transactions[0]).toMatchObject({
        id: first!.id,
        amount: 4300n,
        status: "posted",
        merchant: "Synthetic Orchard Revised",
        transactionDate: "2026-05-04",
        postedDate: null,
      });
      priorShortcode = revision.shortcode;
    }
    expect(initial.transactionId).toBe(transactionId);
    await expectFixedPoint();
    const later = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: setup.account.output.id,
      amount: 30,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-07",
    });
    const statementList = {
      pagination: { pageIndex: 0, pageSize: 10 },
      filters: { accountId: setup.account.output.id },
      sorts: [
        { orderBy: "effectiveDate" as const, direction: "desc" as const },
      ],
    };
    const chronological = await financialTransactionScaffold.read(
      ctx.db,
      statementList,
    );
    expect(chronological.data.map((row) => row.id)).toEqual([
      later.output.id,
      transactionId,
    ]);
    const byPostingDay = await financialTransactionScaffold.read(ctx.db, {
      ...statementList,
      filters: { ...statementList.filters, postedDateFrom: "2026-05-01" },
    });
    expect(byPostingDay.data.map((row) => row.id)).toEqual([later.output.id]);
  });

  it.each(["attach", "supersede"] as const)(
    "keeps a known target posting date on public %s without posting evidence",
    async (action) => {
      const setup = await fixture(
        "synthetic-no-posting-day",
        "member",
        42.5,
        true,
        undefined,
        "transaction",
      );
      const [observation] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord);
      const target = await createRepoIdentity(ctx, "financialTransaction", {
        accountId: setup.account.output.id,
        amount: 42.5,
        kind: "purchase",
        status: "posted",
        transactionDate: "2026-05-04",
        postedDate: "2026-05-06",
        merchant: "Synthetic Orchard",
      });
      const request = statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: {
          action,
          transactionId: target.output.id,
          fields: ["postedDate"],
        },
      });
      expect(
        (await decideStatement(ctx.db, ctx.actor, request)).transactionId,
      ).toBe(target.output.id);
      expect(
        (await ledgerRows()).transactions.filter((row) => !row.deletedAt),
      ).toEqual([
        expect.objectContaining({
          shortcode: target.output.id,
          amount: 4250n,
          postedDate: "2026-05-06",
        }),
      ]);
      expect(
        (await decideStatement(ctx.db, ctx.actor, request)).transactionId,
      ).toBe(target.output.id);
      await expectFixedPoint();
    },
  );

  it("books a statement charge with stable linked records through the kernel", async () => {
    const setup = await fixture("kernel-charge-one");
    // A retired Vendor default is no category: the charge books Uncategorized.
    await getDb(ctx.db).execute(
      sql`UPDATE "SpendingCategory" SET "deletedAt"=now() WHERE shortcode=${setup.categoryId}`,
    );
    await getDb(ctx.db).execute(
      sql`UPDATE "Vendor" SET "defaultSpendingCategoryId"=(SELECT id FROM "SpendingCategory" WHERE shortcode=${setup.categoryId}) WHERE name='Synthetic Orchard'`,
    );
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const applied = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "book", kindOverride: "purchase" },
      }),
    );
    expect(applied.status).toBe("applied");
    const transactions = await getRelationalDb(
      ctx.db,
    ).query.financialTransaction.findMany();
    expect(transactions).toHaveLength(1);
    const scope = { kind: "purchaseEvent", key: transactions[0]!.id };
    const outcomes = await reconcileNow(ctx.db, [scope]);
    expect(outcomes[0]?.error).toBeUndefined();
    expect(outcomes[0]?.gaps).toEqual([]);
    const before = await getDb(ctx.db).execute<{
      id: string;
      expense: string;
      allocation: string;
      costMinor: string;
      amountMinor: string;
    }>(
      sql`SELECT p.id, e.id AS expense, a.id AS allocation, e."costMinor", a."amountMinor" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId"=p.id JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id`,
    );
    expect(before.rows).toHaveLength(1);
    expect(before.rows[0]).toMatchObject({
      costMinor: "4250",
      amountMinor: "4250",
    });
    expect(
      await getDb(ctx.db)
        .select({ spendingCategoryId: expense.spendingCategoryId })
        .from(expense),
    ).toEqual([{ spendingCategoryId: null }]);
    const ledgerBeforeReplay = await ledgerRows();
    await recordSourceTransactionRecords(ctx.db, setup.input, ctx.actor);
    await reconcileNow(ctx.db, [scope]);
    expect(await ledgerRows()).toEqual(ledgerBeforeReplay);
    const after = await getDb(ctx.db).execute<{
      id: string;
      expense: string;
      allocation: string;
      costMinor: string;
      amountMinor: string;
    }>(
      sql`SELECT p.id, e.id AS expense, a.id AS allocation, e."costMinor", a."amountMinor" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId"=p.id JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id`,
    );
    expect(after.rows).toEqual(before.rows);
    await expectFixedPoint();
  });
  it("files statement and merchant Asks and keeps abstentions and peer transfers unbooked", async () => {
    const setup = await fixture("synthetic-producer", "member", 42.5, false);
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    const scope = { kind: "bankEvent", key: occurrence!.id };
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "accountId",
        value: setup.account.output.id,
      },
    ]);
    const [waitingForEvidence] = await reconcileNow(ctx.db, [scope]);
    expect(waitingForEvidence?.gaps).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "answer" })]),
    );
    expect(waitingForEvidence?.gaps.every((gap) => gap.actor !== "you")).toBe(
      true,
    );
    const kernel = await productionKernel();
    let kind: string | null = null;
    let party = "business";
    const called: string[] = [];
    const registry = {
      ...kernel.registry,
      asks: new Map(
        [...kernel.registry.asks].map(([feature, spec]) => [
          feature,
          {
            ...spec,
            admit: undefined,
            produce: async (raw: unknown) => {
              const input = modelInput.parse(raw);
              called.push(feature);
              if (input.kind !== "choice")
                return {
                  output: {
                    value: {
                      name: "Synthetic Orchard",
                      confidence: "high",
                      counterparty: "business",
                    },
                    model: "synthetic",
                  },
                };
              const choice =
                feature === "statement-counterparty"
                  ? party
                  : feature === "merchant-identity-support"
                    ? "supported_business"
                    : kind;
              return {
                output: {
                  value: {
                    selectedIndex:
                      choice === null ? null : input.choices.indexOf(choice),
                    confidence: "high",
                  },
                  model: "synthetic",
                },
              };
            },
          },
        ]),
      ),
    };
    await runQueuedAsks(ctx.db, registry, 4);
    expect(called).toEqual(
      expect.arrayContaining([
        "statement-transaction-kind",
        "statement-counterparty",
      ]),
    );
    const abstention = await reconcileNow(ctx.db, [scope]);
    expect(abstention[0]?.gaps.length).toBeGreaterThan(0);
    expect((await ledgerRows()).transactions).toHaveLength(0);
    // A new input envelope gets a fresh producer answer for the peer rail case.
    const peerInput = {
      ...setup.input,
      import: { ...setup.input.import, fingerprint: "synthetic-peer-import" },
      rows: setup.input.rows.map((row) => ({
        ...row,
        providerTransactionId: "synthetic-peer",
        rawDescription: "VENMO PAYMENT SYNTHETIC PERSON",
        sourceCategory: "Transfer",
      })),
    };
    await recordSourceTransactionRecords(ctx.db, peerInput, ctx.actor);
    const [peer] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          isNotNull(sourceTransactionRecord.identityKind),
          eq(sourceTransactionRecord.providerIdentity, "synthetic-peer"),
        ),
      );
    const peerScope = { kind: "bankEvent", key: peer!.id };
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${peer!.id}`,
        field: "accountId",
        value: setup.account.output.id,
      },
    ]);
    await reconcileNow(ctx.db, [peerScope]);
    kind = "account_transfer";
    party = "person";
    await runQueuedAsks(ctx.db, registry, 4);
    const peerResult = await reconcileNow(ctx.db, [peerScope]);
    expect(peerResult[0]?.gaps.length).toBeGreaterThan(0);
    expect((await ledgerRows()).transactions).toHaveLength(0);
    // Member classification lets the original charge reach merchant identity.
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "kind",
        value: "purchase",
      },
    ]);
    await reconcileNow(ctx.db, [scope]);
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    const [merchantResearch] = await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: transaction!.id },
    ]);
    expect(merchantResearch?.gaps).toContainEqual(
      expect.objectContaining({
        actor: "agent",
        input:
          "Research the statement seller and submit the supported Vendor shortcodes as candidates on this answer.",
        actions: [
          expect.objectContaining({
            field: "groupAnswer",
            value: expect.objectContaining({
              answerTarget: "vendor",
              choice: "researchStatementSeller",
            }),
          }),
        ],
      }),
    );
    expect((await ledgerRows()).expenses).toHaveLength(0);
    expect(
      (await getDb(ctx.db).select().from(ask)).map((row) => row.feature),
    ).toContain("merchant-identity");
    await runQueuedAsks(ctx.db, registry, 4);
    expect(called).toContain("merchant-identity");
    // Apply the newly published Answer before comparing unchanged visits.
    await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: transaction!.id },
    ]);
    await expectFixedPoint();
  });
  it("books a unique merchant-name match and saves the statement alias", async () => {
    const setup = await fixture(
      null,
      "member",
      23.4,
      true,
      "SYNTHETIC FARM STAND",
      "unknown",
      null,
    );
    await applyKernelCharge(setup, "create");
    const [charge] = (await ledgerRows()).transactions;
    if (!charge) throw new Error("Expected the recorded CSV charge");
    await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: charge.id }]);
    expect((await ledgerRows()).purchases).toHaveLength(1);
    const [seller] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    expect(seller?.aliases).toContain("synthetic farm stand");
  });

  it("records a researched seller shortlist once and saves the selected Vendor alias", async () => {
    const setup = await fixture(
      null,
      "member",
      42.5,
      false,
      "SYNTHETIC FARM STAND",
    );
    await applyKernelCharge(setup, "create");
    const [charge] = (await ledgerRows()).transactions;
    if (!charge) throw new Error("Expected the recorded charge");
    const scope = { kind: "purchaseEvent", key: charge.id };
    const { groupAnswer, GROUP_ANSWER_FIELD } =
      await import("@cubby/schemas/kernel/stage");
    const { machineryHandlers } =
      await import("~/server/domains/work/operations/machinery.server");
    const { systemPrincipal } = await import("~/server/http/authenticate");
    const { output: seller } = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Farm Shop",
    });
    const { output: alternative } = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Farm Alternative",
    });
    const [research] = await reconcileNow(ctx.db, [scope]);
    const offer = research?.gaps
      .flatMap((gap) => gap.actions)
      .find((action) => action.field === GROUP_ANSWER_FIELD);
    if (!offer) throw new Error("Expected an offered seller research action");
    const draft = groupAnswer.parse(offer.value);
    const request = (actorContext: typeof ctx.actor) => ({
      headers: new Headers(),
      signal: new AbortController().signal,
      principal: systemPrincipal({
        ...buildKernelContext(ctx.db, ctx.actor.userId),
        actorContext,
      }),
    });
    const answer = (
      action: typeof offer,
      value: NonNullable<typeof offer.value>,
    ) => ({
      entity: "financialTransaction" as const,
      id: parseShortcodeFor("financialTransaction", charge.shortcode),
      decisions: [
        {
          channel: action.channel,
          kind: action.kind,
          subject: action.subject,
          field: action.field,
          value,
        },
      ],
    });
    const researched = await machineryHandlers.operations.decide({
      data: answer(offer, {
        ...draft,
        candidates: [seller.id, alternative.id],
      }),
      request: request({ ...ctx.actor, agentId: "pi:synthetic" }),
    });
    expect(researched.ok).toBe(true);
    const [held] = await reconcileNow(ctx.db, [scope]);
    const choices =
      held?.gaps
        .flatMap((gap) => gap.actions)
        .filter((action) => action.field === GROUP_ANSWER_FIELD) ?? [];
    expect(
      choices.map((action) => groupAnswer.parse(action.value).choice).sort(),
    ).toEqual(
      [seller.id, alternative.id, "waitForStatementSellerEvidence"].sort(),
    );
    const choice = choices.find(
      (action) => groupAnswer.parse(action.value).choice === seller.id,
    );
    if (!choice?.value)
      throw new Error("Expected the researched Vendor choice");
    const approved = await machineryHandlers.operations.decide({
      data: answer(choice, choice.value),
      request: request(ctx.actor),
    });
    if (!approved.ok)
      throw new Error(approved.error.reason + " " + approved.error.message);
    const [updated] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.shortcode, seller.id));
    expect(updated?.aliases).toContain("synthetic farm stand");
    expect((await reconcileNow(ctx.db, [scope]))[0]?.gaps).not.toEqual(
      held?.gaps,
    );
  });
  it("retains a statement rejection through a kernel replay", async () => {
    const setup = await fixture("kernel-reject");
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const result = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        application: { action: "reject" },
      }),
    );
    expect(result.status).toBe("rejected");
    await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: observation!.eventId },
    ]);
    expect(await ledgerRows()).toEqual({
      transactions: [],
      purchases: [],
      expenses: [],
      allocations: [],
    });
    expect(setup.recorded).toBeDefined();
    await expectFixedPoint();
  });
  it("attaches statement evidence to the older reviewed bank event", async () => {
    const setup = await fixture("kernel-attach");
    const target = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: setup.account.output.id,
      amount: 42.5,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-04",
      transactionDate: "2026-05-04",
      merchant: "Synthetic Orchard",
    });
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const result = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: {
          action: "attach",
          kindOverride: "purchase",
          transactionId: target.output.id,
          fields: ["amount", "status"],
        },
      }),
    );
    expect(result.transactionId).toBe(target.output.id);
    const live = (await ledgerRows()).transactions.filter(
      (row) => row.deletedAt === null,
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.shortcode).toBe(target.output.id);
    const [first] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    const secondInput = {
      ...setup.input,
      import: {
        ...setup.input.import,
        source: "mint",
        fingerprint: "synthetic-cross-source",
      },
    };
    await recordSourceTransactionRecords(ctx.db, secondInput, ctx.actor);
    const [other] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          isNotNull(sourceTransactionRecord.identityKind),
          eq(sourceTransactionRecord.source, "mint"),
        ),
      );
    const second = other!.id;
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({
        acceptedTransactionId: live[0]!.id,
        accountId: live[0]!.accountId,
        reviewState: "ready",
      })
      .where(eq(sourceTransactionRecord.id, second));
    await changed(ctx.db, {
      table: sourceTransactionRecord,
      ids: [second],
      columns: ["acceptedTransactionId", "accountId", "reviewState"],
    });
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: second }]);
    await recordSourceTransactionRecords(ctx.db, setup.input, ctx.actor);
    await recordSourceTransactionRecords(ctx.db, secondInput, ctx.actor);
    await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: first!.id },
      { kind: "bankEvent", key: second },
    ]);
    const after = await ledgerRows();
    expect(after.transactions.filter((row) => !row.deletedAt)).toHaveLength(1);
    expect(after.purchases.filter((row) => !row.deletedAt)).toHaveLength(1);
    expect(after.expenses.filter((row) => !row.deletedAt)).toHaveLength(1);

    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(sourceTransactionRecord)
          .where(isNotNull(sourceTransactionRecord.identityKind))
      )[0]?.acceptedTransactionId,
    ).toBe(live[0]?.id);
    await expectFixedPoint();
  });
  it.each([
    { flow: "an attach", bare: [], action: "attach" },
    {
      flow: "a create after a bare attach",
      bare: ["attach"],
      action: "create",
    },
  ] as const)(
    "projects the posted observation's status onto an observed transaction on $flow",
    async ({ bare, action }) => {
      const setup = await fixture("observed-to-posted");
      const target = await createRepoIdentity(ctx, "financialTransaction", {
        accountId: setup.account.output.id,
        amount: 42.5,
        kind: "purchase",
        status: "observed",
        transactionDate: "2026-05-04",
        merchant: "Synthetic Orchard",
      });
      const [observation] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord);
      expect(observation?.providerStatus).toBe("posted");
      const apply = (
        action: "attach" | "create",
        fields: ("status" | "amount")[],
      ) =>
        decideStatement(
          ctx.db,
          ctx.actor,
          statementDecisionInput.parse({
            observationId: observation!.shortcode,
            accountId: setup.account.output.id,
            application: {
              action,
              kindOverride: "purchase",
              transactionId: action === "attach" ? target.output.id : undefined,
              fields,
            },
          }),
        );
      const status = async () =>
        (await ledgerRows()).transactions
          .filter((row) => !row.deletedAt)
          .map((row) => [row.shortcode, row.status]);
      // A bare attach takes no observation field.
      for (const step of bare)
        expect((await apply(step, [])).transactionId).toBe(target.output.id);
      expect(await status()).toEqual([[target.output.id, "observed"]]);
      const applied = await apply(action, ["status", "amount"]);
      expect(applied.transactionId).toBe(target.output.id);
      expect(await status()).toEqual([[target.output.id, "posted"]]);
      expect((await apply(action, ["status", "amount"])).transactionId).toBe(
        target.output.id,
      );
      expect(await status()).toEqual([[target.output.id, "posted"]]);
      await expectFixedPoint();
    },
  );
  it("leaves a possible manual transaction duplicate unbooked until identity is decided", async () => {
    const setup = await fixture("manual-duplicate");
    const manual = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: setup.account.output.id,
      amount: 42.5,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-05-02",
      postedDate: "2026-05-02",
      merchant: "Synthetic Orchard",
    });
    const [manualTransaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: manualTransaction!.id },
    ]);
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "accountId",
        value: setup.account.output.id,
      },
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "kind",
        value: "purchase",
      },
    ]);
    const outcomes = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: occurrence!.id },
    ]);
    expect(
      outcomes
        .flatMap((row) => row.gaps)
        .flatMap((gap) => gap.actions)
        .map((action) => action.kind),
    ).toEqual(["same", "distinct"]);
    // Identity stays the member's; no paid advisory label is owed for it.
    expect(
      (await getDb(ctx.db).select().from(ask)).map((row) => row.feature),
    ).not.toContain("statement-charge-identity");
    expect((await ledgerRows()).transactions).toHaveLength(1);
    expect((await ledgerRows()).purchases).toHaveLength(1);
    expect((await ledgerRows()).expenses).toHaveLength(1);
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    expect(transaction!.shortcode).toBe(manual.output.id);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "same",
        subject: `bank:${occurrence!.id}`,
        field: `financialTransaction:${transaction!.id}`,
      },
    ]);
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: occurrence!.id }]);
    expect((await ledgerRows()).transactions).toHaveLength(1);
    expect((await ledgerRows()).purchases).toHaveLength(1);
    expect((await ledgerRows()).expenses).toHaveLength(1);
    await expectFixedPoint();
  });

  it.each(["member", "agent"] as const)(
    "voids an already-booked statement transaction via finance.apply (%s)",
    async (callerKind) => {
      const setup = await fixture(`void-booked-${callerKind}`);
      await applyKernelCharge(setup);
      const [obs] = await getDb(ctx.db).select().from(sourceTransactionRecord);
      const [before] = await getDb(ctx.db).select().from(financialTransaction);
      expect(before?.status).toBe("posted");
      const actor =
        callerKind === "agent"
          ? { ...ctx.actor, agentId: "member-session:synthetic" }
          : ctx.actor;
      const result = await decideStatement(
        ctx.db,
        actor,
        statementDecisionInput.parse({
          observationId: obs!.shortcode,
          application: { action: "void" },
        }),
      );
      expect(result.status).toBe("applied");
      const [after] = await getDb(ctx.db)
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, before!.id));
      expect(after?.status).toBe("void");
    },
  );

  it("voids an unaccepted statement observation via finance.apply as an agent", async () => {
    const setup = await fixture("void-unaccepted-agent");
    const [obs] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    const result = await decideStatement(
      ctx.db,
      { ...ctx.actor, agentId: "member-session:synthetic" },
      statementDecisionInput.parse({
        observationId: obs!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "void", kindOverride: "purchase" },
      }),
    );
    expect(result.status).toBe("applied");
    expect(result.transactionId).toBeTruthy();
    const [after] = await getDb(ctx.db).select().from(financialTransaction);
    expect(after?.status).toBe("void");
  });
});
