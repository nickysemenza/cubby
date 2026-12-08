import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  evidenceBinding,
  manualEntry,
  drift,
  recordKey,
  scopeDirty,
  scopeState,
} from "~/server/db/kernel-schema";
import { getRelationalDb } from "~/server/db/relational";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { financialTransaction, financialAccount } from "~/server/db/schema";
import {
  purchase as purchaseTable,
  purchasePaymentEvidence,
  sourceTransactionRecord,
  vendor as vendorTable,
} from "~/server/db/schema";
import {
  accountAliasKeeperField,
  accountAliasPrefix,
  keepAccountAlias,
} from "~/server/domains/financial-account/repo/account-alias-claims";
import { updateFinancialAccount } from "~/server/domains/financial-account/repo/financial-account";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { updateFinancialTransaction } from "~/server/domains/financial-transaction/repo/financial-transaction";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  changed,
  decide,
  needsYou,
  reconcileNow,
  resolveForRead,
} from "~/server/kernel/api";
import { productionKernel } from "~/server/kernel/kernel";
import { createReads, KeyLedger } from "~/server/kernel/reads";

import { recordSourceTransactionRecords } from "./source-transaction-record";
import { acceptStatementHistory } from "./statement-history";
import { createStatementSpendingHelpers } from "./statement-spending.fixtures";

describe("statement spending cross-source reconciliation and routing", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));
  const {
    fixture,
    retainedHistory,
    answerHistory,
    crossSourceCandidate,
    expectDuplicateHold,
    applyKernelCharge,
    ledgerRows,
    bankEventSeq,
    statementRow,
    addSpending,
    liveMoney,
    expectFixedPoint,
  } = createStatementSpendingHelpers(ctx);

  it("previews a booked cross-source twin five days outside the selected date", async () => {
    const { setup, existing } = await crossSourceCandidate("five days apart");
    const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accountId: setup.account.output.id,
      from: "2026-05-04",
      to: "2026-05-04",
      preview: true,
    });
    expect(preview.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 1,
      otherSourceBeyond3Days: 1,
      newBookings: 0,
    });
    expect((await ledgerRows()).transactions.map((t) => t.id)).toEqual([
      existing.id,
    ]);
  });
  it("previews collisions with eligible unbooked heads before the page cursor", async () => {
    const { setup, rows } = await retainedHistory("unbooked overlap");
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        rows: [
          setup.input.rows[0]!,
          {
            ...setup.input.rows[0]!,
            statementDate: "2026-05-08",
            providerAmount: -setup.input.rows[0]!.providerAmount,
            rowPosition: 2,
          },
        ],
        import: {
          ...setup.input.import,
          source: "mint",
          fingerprint: "synthetic-unbooked-overlap",
        },
      },
      ctx.actor,
    );
    const other = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.source, "mint"));
    await getDb(ctx.db)
      .insert(evidenceBinding)
      .values(
        other.map((row) => ({
          factKind: "manualEntry" as const,
          factId: crypto.randomUUID(),
          basis: "baseline" as const,
          scopeKind: "bankEvent",
          scopeKey: row.eventId,
          eventKey: `baseline:empty:bankEvent:${row.eventId}`,
        })),
      );
    await decide(
      ctx.db,
      ctx.actor,
      other.map((row) => ({
        channel: "assignment",
        kind: "set",
        subject: `bank:${row.eventId}`,
        field: "accountId",
        value: setup.account.output.id,
      })),
    );
    const select = {
      accounts: "all",
      preview: true,
      to: "2026-05-04",
    } as const;
    const all = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
      preview: true,
    });
    expect(all.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 3,
      newBookings: 0,
      selectionCollisions: 2,
      otherSourceWithin3Days: 2,
      otherSourceBeyond3Days: 2,
    });
    const first = await acceptStatementHistory(ctx.db, ctx.actor, select);
    expect(first.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 2,
      newBookings: 0,
      selectionCollisions: 2,
      otherSourceWithin3Days: 2,
      otherSourceBeyond3Days: 0,
    });
    const [sameDay] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(
          sourceTransactionRecord.id,
          other.find((row) => row.statementDate === select.to)!.eventId,
        ),
      );
    const [after] = [rows[0]!.shortcode, sameDay!.shortcode].sort();
    const page = await acceptStatementHistory(ctx.db, ctx.actor, {
      ...select,
      previewAfter: parseShortcodeFor("sourceTransactionRecord", after!),
    });
    expect(page.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 1,
      newBookings: 0,
      selectionCollisions: 1,
      otherSourceWithin3Days: 1,
    });
    await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
      from: "2026-05-08",
    });
    const pending = await acceptStatementHistory(ctx.db, ctx.actor, select);
    expect(pending.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 2,
      otherSourceBeyond3Days: 1,
    });
  });
  it("attaches an exact-date cross-source copy to its booked charge", async () => {
    const { history, existing, counts } =
      await crossSourceCandidate("same date");
    const call = answerHistory();
    try {
      expect(counts).toMatchObject({
        wouldAccept: 1,
        provenCopies: 1,
        duplicateHolds: 0,
      });
      await history.accept();
      await history.page();
      expect((await ledgerRows()).transactions.map((t) => t.id)).toEqual([
        existing.id,
      ]);
      expect(
        await getDb(ctx.db)
          .select()
          .from(recordKey)
          .where(eq(recordKey.scopeKey, history.rows[0]!.id)),
      ).toContainEqual(
        expect.objectContaining({ entityId: existing.id, minted: false }),
      );
    } finally {
      call.mockRestore();
    }
  });
  it.each(["different descriptors", "same descriptor two days apart"] as const)(
    "holds equal money two days apart: %s",
    async (scenario) => {
      const { history, counts } = await crossSourceCandidate(scenario);
      const call = answerHistory();
      try {
        expect(counts).toMatchObject({
          wouldAccept: 1,
          provenCopies: 0,
          duplicateHolds: 1,
        });
        await history.accept();
        await history.page();
        await expectDuplicateHold(history.rows[0]!.id);
      } finally {
        call.mockRestore();
      }
    },
  );
  it("never attaches two charges four days apart from one source to the same transaction", async () => {
    const { history, setup, existing } = await crossSourceCandidate(
      "repeated same-source charge",
    );
    const call = answerHistory();
    try {
      await history.accept();
      await history.page();
      expect(
        await getDb(ctx.db)
          .select()
          .from(recordKey)
          .where(eq(recordKey.scopeKey, history.rows[0]!.id)),
      ).toContainEqual(
        expect.objectContaining({ entityId: existing.id, minted: false }),
      );
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...setup.input,
          import: {
            ...setup.input.import,
            fingerprint: "synthetic-recurring-charge",
          },
          rows: setup.input.rows.map((row) => ({
            ...row,
            statementDate: "2026-05-08",
          })),
        },
        ctx.actor,
      );
      const [repeat] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.statementDate, "2026-05-08"));
      const key = repeat!.eventId;
      await getDb(ctx.db)
        .insert(evidenceBinding)
        .values({
          factKind: "manualEntry",
          factId: crypto.randomUUID(),
          basis: "baseline",
          scopeKind: "bankEvent",
          scopeKey: key,
          eventKey: `baseline:empty:bankEvent:${key}`,
        });
      expect(
        await acceptStatementHistory(ctx.db, ctx.actor, {
          accounts: "all",
          from: "2026-05-08",
        }),
      ).toMatchObject({ accepted: 1 });
      while (await history.page()) {
        /* Finish both selections. */
      }
      await expectDuplicateHold(key);
    } finally {
      call.mockRestore();
    }
  });
  it("holds ambiguous candidates for a member before the bulk-accepted head creates money", async () => {
    const history = await retainedHistory("ambiguous");
    await createRepoIdentity(ctx, "financialTransaction", {
      accountId: history.setup.account.output.id,
      amount: 42.5,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-05",
      transactionDate: "2026-05-05",
      merchant: "Synthetic possible copy",
    });
    const call = answerHistory();
    try {
      await history.accept();
      await history.page();
      const [observed] = await reconcileNow(ctx.db, [
        { kind: "bankEvent", key: history.rows[0]!.id },
      ]);
      expect(observed?.gaps).toContainEqual(
        expect.objectContaining({
          actor: "you",
          actions: expect.arrayContaining([
            expect.objectContaining({ kind: "same" }),
          ]),
        }),
      );
      expect((await ledgerRows()).transactions).toHaveLength(1);
    } finally {
      call.mockRestore();
    }
  });
  it("holds changed money after the first bulk-authorized booking", async () => {
    const history = await retainedHistory(
      "revision",
      1,
      "synthetic-history-revision",
    );
    const call = answerHistory();
    try {
      await history.accept();
      await history.page();
      const first = (await ledgerRows()).transactions[0]!;
      expect(first).toBeDefined();
      const scope = { kind: "bankEvent", key: history.rows[0]!.id };
      const input = history.setup.input;
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...input,
          import: { ...input.import, fingerprint: "synthetic-revised-history" },
          rows: input.rows.map((r) => ({ ...r, providerAmount: -99 })),
        },
        ctx.actor,
      );
      const [revision] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.providerAmount, -9900n));
      // A synthetic provider revision selects the new immutable head on the same occurrence.
      await getDb(ctx.db)
        .update(sourceTransactionRecord)
        .set({ currentObservationId: revision!.id, reviewState: "ready" })
        .where(eq(sourceTransactionRecord.id, history.rows[0]!.id));
      await reconcileNow(ctx.db, [scope]);
      expect(
        (await ledgerRows()).transactions.find((t) => t.id === first.id)
          ?.amount,
      ).toBe(4250n);
      expect(
        await getDb(ctx.db)
          .select()
          .from(drift)
          .where(eq(drift.scopeKey, scope.key)),
      ).toHaveLength(1);
    } finally {
      call.mockRestore();
    }
  });

  it("lets a newer finance apply kind override supersede a member edit", async () => {
    const setup = await fixture("synthetic-kind-override");
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "create", kindOverride: "other" },
      }),
    );
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", transaction!.shortcode),
      { kind: "adjustment" },
      ctx.actor,
    );
    expect((await ledgerRows()).transactions[0]?.kind).toBe("adjustment");
    await applyKernelCharge(setup);
    expect((await ledgerRows()).transactions[0]?.kind).toBe("purchase");
    await expectFixedPoint();
  });
  it("routes only unaccepted statements when a provider alias changes claimant", async () => {
    const setup = await fixture("synthetic-alias-first");
    const otherAccountId = "synthetic-unrelated-account";
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        ...setup.input,
        import: { ...setup.input.import, fingerprint: "synthetic-alias-other" },
        rows: setup.input.rows.map((row) => ({
          ...row,
          accountDescriptor: "Synthetic unrelated card",
          providerAmount: -175,
          providerTransactionId: "synthetic-alias-other",
          providerAccountId: otherAccountId,
          providerData: {
            id: "synthetic-alias-other",
            account_id: otherAccountId,
          },
        })),
      }),
      ctx.actor,
    );
    const occurrences = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    const first = occurrences.find(
      (row) => row.providerIdentity === "synthetic-alias-first",
    )!;
    const other = occurrences.find(
      (row) => row.providerIdentity === "synthetic-alias-other",
    )!;
    const inputs = [first, other].map((row) => ({
      kind: "bankEvent",
      key: row.id,
    }));
    await reconcileNow(ctx.db, inputs);
    expect(await bankEventSeq(first.id)).toBe(0);
    expect(await bankEventSeq(other.id)).toBe(0);

    await updateFinancialAccount(
      ctx.db,
      setup.account.output.id,
      {
        sourceAliases: [
          {
            source: "monarch",
            alias: "Synthetic card 4242",
            externalAccountId: "synthetic-statement-account",
          },
        ],
      },
      ctx.actor,
    );

    expect(await bankEventSeq(first.id)).toBeGreaterThan(0);
    expect(await bankEventSeq(other.id)).toBe(0);
    const [matched] = await reconcileNow(ctx.db, [inputs[0]!]);
    expect(matched?.gaps).not.toContainEqual(
      expect.objectContaining({ input: "the financial account" }),
    );
    expect((await ledgerRows()).transactions).toHaveLength(0);

    const db = getDb(ctx.db);
    const observation = await getRelationalDb(
      db,
    ).query.sourceTransactionRecord.findFirst({
      where: { eventId: first.id },
    });
    const accepted = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        application: { action: "create", kindOverride: "purchase" },
      }),
    );
    expect(accepted.status).toBe("applied");
    const before = await ledgerRows();
    const readAcceptedScope = () =>
      db.select().from(scopeState).where(eq(scopeState.scopeKey, first.id));
    const acceptedScope = await readAcceptedScope();
    const pendingSeq = await bankEventSeq(first.id);
    const loser = (await getRelationalDb(db).query.financialAccount.findFirst({
      where: { shortcode: setup.account.output.id },
    }))!;
    expect(before.transactions[0]?.accountId).toBe(loser.id);

    // Seed a legacy cross-Account collision, then use the published keeper choice.
    const winner = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic alias keeper",
      identity: loser.identity,
      ledgerPartyId: loser.ledgerPartyId,
      sourceAliases: loser.sourceAliases,
    });
    await changed(ctx.db, {
      table: financialAccount,
      ids: [winner.id],
      columns: ["sourceAliases"],
      after: [winner],
      created: true,
    });
    const [claim] = await db
      .select({ kind: scopeDirty.scopeKind, key: scopeDirty.scopeKey })
      .from(scopeDirty)
      .where(sql`starts_with(${scopeDirty.scopeKey}, ${accountAliasPrefix})`);
    if (!claim) throw new Error("Expected the new alias group to be queued");
    await reconcileNow(ctx.db, [claim]);
    const party = loser.ledgerPartyId!;
    const { items } = await needsYou(ctx.db, {
      memberPartyId: party,
      entities: ["financialAccount"],
    });
    const actions = items[0]?.actions ?? [];
    expect(actions.map(({ label }) => label).sort()).toEqual(
      [
        `Keep on ${loser.shortcode} (1 accepted)`,
        `Keep on ${winner.shortcode} (0 accepted)`,
      ].sort(),
    );
    const choice = actions.find(
      (action) =>
        action.field === accountAliasKeeperField &&
        action.subject === `financialAccount:${winner.id}`,
    );
    await keepAccountAlias(ctx.db, ctx.actor, party, choice?.value, winner.id);
    expect(await bankEventSeq(first.id)).toBe(pendingSeq);
    expect(await bankEventSeq(other.id)).toBe(0);
    expect(await ledgerRows()).toEqual(before);
    expect(await readAcceptedScope()).toEqual(acceptedScope);
    expect(await db.select().from(drift)).toEqual([]);
    expect(
      (await db.select().from(financialAccount))
        .map(({ sourceAliases }) => sourceAliases.length)
        .sort(),
    ).toEqual([0, 1]);
    expect(
      (
        await needsYou(ctx.db, {
          memberPartyId: party,
          entities: ["financialAccount"],
        })
      ).items,
    ).toEqual([]);
  });

  // A synthetic statement row on its own import, keyed by its fingerprint.
  it("routes a provider Vendor change only to statements on or matching its accounts", async () => {
    const setup = await fixture("synthetic-provider-booked");
    const issuer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Issuer",
    });
    await getDb(ctx.db)
      .update(financialAccount)
      .set({ providerVendorId: issuer.id })
      .where(eq(financialAccount.shortcode, setup.account.output.id));
    expect((await applyKernelCharge(setup)).status).toBe("applied");
    const [booked] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          isNotNull(sourceTransactionRecord.identityKind),
          eq(
            sourceTransactionRecord.providerIdentity,
            "synthetic-provider-booked",
          ),
        ),
      );
    // An unbooked statement naming the account's card ending, and one on an
    // account no provider issues.
    const pending = await statementRow("synthetic-provider-pending", {
      accountDescriptor: "Synthetic Issuer Visa 4242",
      amount: 31.5,
    });
    const unrelated = await statementRow("synthetic-provider-unrelated", {
      accountDescriptor: "Synthetic unrelated checking",
      amount: 64.25,
    });
    const keys = [booked!.id, pending.id, unrelated.id];
    await reconcileNow(
      ctx.db,
      keys.map((key) => ({ kind: "bankEvent", key })),
    );
    const seqs = () => Promise.all(keys.map(bankEventSeq));
    const settled = await seqs();

    // A merchant Vendor no account names as its provider reaches no statement.
    const [orchard] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    await changed(ctx.db, {
      table: vendorTable,
      ids: [orchard!.id],
      columns: ["aliases"],
    });
    expect(await seqs()).toEqual(settled);

    await getDb(ctx.db)
      .update(vendorTable)
      .set({ aliases: ["Synthetic Issuer Card Services"] })
      .where(eq(vendorTable.id, issuer.id));
    await changed(ctx.db, {
      table: vendorTable,
      ids: [issuer.id],
      columns: ["aliases"],
    });
    const [bookedSeq, pendingSeq, unrelatedSeq] = await seqs();
    expect(bookedSeq).toBeGreaterThan(settled[0]!);
    expect(pendingSeq).toBeGreaterThan(settled[1]!);
    expect(unrelatedSeq).toBe(settled[2]);
  });

  it("stops at a descriptor another provider account claims instead of a card match", async () => {
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic card member",
      kind: "member",
      userId: null,
    });
    const bank = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Bank",
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic bank card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: owner.id,
      providerVendorId: bank.id,
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Bank Visa 4242",
          externalAccountId: "synthetic-provider-a",
        },
      ],
    });
    // Provider account B reports the descriptor provider account A claims.
    const occurrence = await statementRow("synthetic-conflict-b", {
      accountDescriptor: "Synthetic Bank Visa 4242",
      providerAccountId: "synthetic-provider-b",
      amount: 17.25,
    });
    const [outcome] = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: occurrence.id },
    ]);
    expect(outcome?.gaps).toContainEqual(
      expect.objectContaining({ input: "the financial account" }),
    );
    expect(
      (await ledgerRows()).transactions.filter(
        (row) => row.accountId === card.id,
      ),
    ).toEqual([]);
  });

  it("learns no account for a statement row without a provider account id", async () => {
    const setup = await fixture();
    expect((await applyKernelCharge(setup)).status).toBe("applied");
    await updateFinancialAccount(
      ctx.db,
      setup.account.output.id,
      { sourceAliases: [] },
      ctx.actor,
    );
    const unscoped = await statementRow("synthetic-unmapped-card", {
      accountDescriptor: setup.input.rows[0]!.accountDescriptor,
      amount: 23.75,
    });
    const [outcome] = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: unscoped.id },
    ]);
    expect(outcome?.gaps).toContainEqual(
      expect.objectContaining({ input: "the financial account" }),
    );
  });

  it("dirties a bank event when a matching transaction appears on another day of its posting window", async () => {
    const setup = await fixture("window-candidate");
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: occurrence!.id }]);
    const transaction = {
      accountId: setup.account.output.id,
      kind: "purchase",
      status: "posted",
      merchant: "Synthetic Nursery",
    } as const;
    const settled = await bankEventSeq(occurrence!.id);
    await createRepoIdentity(ctx, "financialTransaction", {
      ...transaction,
      amount: 7.25,
      transactionDate: "2026-01-10",
      postedDate: "2026-01-10",
    });
    expect(await bankEventSeq(occurrence!.id)).toBe(settled);
    await createRepoIdentity(ctx, "financialTransaction", {
      ...transaction,
      amount: 42.5,
      transactionDate: "2026-05-05",
      postedDate: "2026-05-05",
    });
    expect(await bankEventSeq(occurrence!.id)).toBeGreaterThan(settled);
  });

  it("loads and invalidates manual history across merchant whitespace variants", async () => {
    const setup = await fixture("merchant-history");
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: occurrence!.id }]);
    const settled = await bankEventSeq(occurrence!.id);
    await createRepoIdentity(ctx, "financialTransaction", {
      accountId: setup.account.output.id,
      amount: 7.25,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-01-10",
      postedDate: "2026-01-10",
      merchant: "\u00a0synthetic\t ORCHARD\u00a0",
    });
    expect(await bankEventSeq(occurrence!.id)).toBeGreaterThan(settled);
    const { registry } = await productionKernel();
    const index = registry.indexes
      .get("ManualEntry")
      ?.find((index) => index.name === "manualTransaction.merchant");
    const reads = createReads(
      repositoryQueries(ctx.db),
      registry.reconcilers.get("bankEvent")!,
      [occurrence!.id],
      new KeyLedger(),
      { locked: false, hideBaseline: false },
    );
    expect(
      await reads.lookup(manualEntry, index!, [
        statementMerchantKey("Synthetic Orchard"),
      ]),
    ).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          merchant: expect.stringContaining("\t"),
        }),
      }),
    ]);
  });

  it.each([
    "older open remainder",
    "undated payment",
    "fully settled bank copy",
    "proven new order after a settled undated payment",
    "single exact Purchase missing a posted statement",
    "single exact Purchase missing a payment date",
    "single exact Purchase at a Vendor without dated payments",
    "manual charge with one exact Purchase",
    "statusless CSV charge with one exact Purchase",
  ])("checks settlement against a %s", async (kind) => {
    const newOrder =
      kind === "proven new order after a settled undated payment";
    const missingStatement =
      kind === "single exact Purchase missing a posted statement";
    const missingPayment =
      kind === "single exact Purchase missing a payment date";
    const undatedVendor =
      kind === "single exact Purchase at a Vendor without dated payments";
    const manual = kind === "manual charge with one exact Purchase";
    const csv = kind === "statusless CSV charge with one exact Purchase";
    const proveOrder =
      newOrder ||
      missingStatement ||
      missingPayment ||
      undatedVendor ||
      manual ||
      csv;
    const amount = proveOrder ? 50 : 60;
    const setup = await fixture(
      null,
      "member",
      amount,
      true,
      undefined,
      "posted",
      missingStatement ? "pending" : proveOrder && !csv ? "posted" : null,
    );
    const partial = kind === "older open remainder";
    const copy = kind === "fully settled bank copy";
    const code = await addSpending(
      setup,
      copy ? "2026-04-27" : missingPayment ? "2026-04-30" : "2026-04-01",
      partial ? 100 : newOrder ? 80 : missingPayment ? 25 : amount,
      partial ? [40] : copy ? [amount] : newOrder ? [30, 50] : [],
    );
    const payment = async (
      id: string,
      cents: bigint,
      chargedAt: Date | null,
      evidenceIndex = 0,
    ) => {
      const [purchase] = await getDb(ctx.db)
        .select({ id: purchaseTable.id })
        .from(purchaseTable)
        .where(eq(purchaseTable.shortcode, id));
      await getDb(ctx.db).insert(purchasePaymentEvidence).values({
        purchaseId: purchase!.id,
        amountMinor: cents,
        tender: "card",
        evidenceIndex,
        chargedAt,
      });
    };
    let target = code;
    if (newOrder || kind === "undated payment")
      await payment(code, BigInt(amount * 100), null);
    if (missingPayment)
      await payment(code, 2500n, new Date("2026-04-30T19:00:00Z"));
    if (proveOrder) {
      if (newOrder)
        await payment(code, 3000n, new Date("2026-04-01T19:00:00Z"), 1);
      const buyer = await insertWithShortcode(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Synthetic later buyer",
        userId: ctx.actor.userId,
      });
      await updateFinancialAccount(
        ctx.db,
        setup.account.output.id,
        { ledgerPartyId: buyer.shortcode },
        ctx.actor,
      );
      target = await addSpending(setup, "2026-05-04", amount, [], {
        orderId: "SYN-LATER-50",
        purchaserOverrideId: buyer.shortcode,
      });
      await payment(
        target,
        5000n,
        missingPayment || undatedVendor
          ? null
          : new Date("2026-05-04T19:00:00Z"),
      );
    }
    const before = await liveMoney();
    // The booked leg is a separate retained transaction, with no provider proof
    // tying it to the later copy or establishing that the two are distinct.
    const applied = manual ? null : await applyKernelCharge(setup);
    expect(applied?.status ?? "manual").toBe(
      manual ? "manual" : newOrder ? "applied" : "waiting",
    );
    const charge = manual
      ? await seedBankTransaction(ctx.db, {
          accountId: setup.account.entityId,
          amount: 5000n,
          postedDate: "2026-05-04",
          status: "posted",
          kind: "purchase",
          merchant: "Synthetic Orchard",
        })
      : await resolveForRead(ctx.db, applied!.transactionId!);
    const [outcome] = await reconcileNow(
      ctx.db,
      [{ kind: "purchaseEvent", key: charge!.id }],
      { sweep: true },
    );
    const agentGap = expect.objectContaining({
      actor: "agent",
      input: expect.stringContaining(
        manual || csv
          ? `matches Purchase ${target}; verify a matching posted statement head`
          : undatedVendor
            ? `matches Purchase ${target}; verify the payment date`
            : code,
      ),
      actions: expect.arrayContaining([
        expect.objectContaining({ channel: "identity", kind: "distinct" }),
      ]),
    });
    const evidenceGap = expect.objectContaining({
      kind: "evidence",
      input: missingStatement
        ? `a posted bank statement confirming the charge for Purchase ${target}`
        : `dated payment evidence confirming the charge for Purchase ${target}`,
    });
    const expectedGap =
      missingStatement || missingPayment ? evidenceGap : agentGap;
    expect(outcome?.gaps).toEqual(newOrder ? [] : [expectedGap]);
    const targetIdentity = await resolveForRead(ctx.db, target);
    const allocations = (await ledgerRows()).allocations
      .filter((row) => row.transactionId === charge!.id)
      .map(({ purchaseId, amountMinor }) => [purchaseId, amountMinor]);
    expect(allocations).toEqual(newOrder ? [[targetIdentity!.id, 5000n]] : []);
    expect(await liveMoney()).toEqual({
      ...before,
      transactions: before.transactions + 1,
      allocated: before.allocated + (newOrder ? 5000n : 0n),
    });
  });
});
