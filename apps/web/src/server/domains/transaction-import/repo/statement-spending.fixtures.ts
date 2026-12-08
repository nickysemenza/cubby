import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, inArray, isNotNull, sql } from "drizzle-orm";
import { createEntity } from "tooling/factories/create";
import { createRepoIdentity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import type { TestDbContext } from "tooling/test/test-setup";
import { expect, vi } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  evidenceBinding,
  drift,
  recordKey,
  scopeDirty,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import {
  purchase as purchaseTable,
  sourceTransactionRecord,
  vendor as vendorTable,
} from "~/server/db/schema";
import { statementAsks } from "~/server/domains/financial-transaction/service/statement-asks";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
import { decide, reconcileNow } from "~/server/kernel/api";
import { productionKernel } from "~/server/kernel/kernel";
import { runDispatchedPass } from "~/server/kernel/pass";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";

import { recordSourceTransactionRecords } from "./source-transaction-record";
import { acceptStatementHistory, CLASSIFY_HISTORY } from "./statement-history";

export function createStatementSpendingHelpers(ctx: TestDbContext) {
  async function fixture(
    providerTransactionId: string | null = null,
    ownerKind: "member" | "household" = "member",
    amount = 42.5,
    knownVendor = true,
    rawDescription = "SYNTHETIC ORCHARD",
    dateKind: "posted" | "transaction" | "unknown" = "posted",
    providerStatus: "posted" | "pending" | null = "posted",
  ) {
    const owner = await createRepoIdentity(ctx, "ledgerParty", {
      name: "Synthetic statement member",
      kind: ownerKind,
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic statement card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: owner.output.id,

      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic card 4242",
          externalAccountId: null,
        },
      ],
    });
    if (knownVendor)
      await createRepoIdentity(ctx, "vendor", { name: "Synthetic Orchard" });
    const category = await createEntity(
      buildKernelContext(ctx.db, ctx.actor.userId),
      "spendingCategory",
      {
        name: "Synthetic grocery spend",
      },
    );
    const input = recordSourceTransactionRecordsInput.parse({
      import: {
        source: "monarch",
        label: "synthetic-spending.csv",
        fingerprint: "synthetic-spending-import",
        dateKind,
        rowCountDeclared: null,
        notes: null,
      },
      rows: [
        {
          accountDescriptor: "Synthetic card 4242",
          statementDate: "2026-05-04",
          providerAmount: -amount,
          merchant: "Synthetic Orchard",
          rawDescription,
          sourceCategory: "Groceries",
          providerTransactionId,
          ...(providerTransactionId
            ? {
                providerAccountId: "synthetic-statement-account",
                providerData: {
                  id: providerTransactionId,
                  account_id: "synthetic-statement-account",
                },
              }
            : {}),
          providerStatus,
          providerNotes: null,
          rowPosition: 1,
        },
      ],
    });
    const recorded = await recordSourceTransactionRecords(
      ctx.db,
      input,
      ctx.actor,
    );
    return {
      input,
      recorded,
      account,
      categoryId: parseShortcodeFor("spendingCategory", category.id),
    };
  }
  async function retainedHistory(
    scenario: string,
    count = 1,
    providerId: string | null = null,
    followUpDate = "2026-05-04",
  ) {
    const setup = await fixture(
      providerId,
      "member",
      42.5,
      scenario !== "follow-on",
      `Synthetic Orchard ${scenario}`,
    );
    if (providerId)
      await decide(
        ctx.db,
        ctx.actor,
        (
          await getDb(ctx.db)
            .select()
            .from(sourceTransactionRecord)
            .where(isNotNull(sourceTransactionRecord.identityKind))
        ).map((row) => ({
          channel: "assignment",
          kind: "set",
          subject: `bank:${row.id}`,
          field: "accountId",
          value: setup.account.output.id,
        })),
      );
    if (count > 1)
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...setup.input,
          import: {
            ...setup.input.import,
            fingerprint: "synthetic-history-page",
          },
          rows: Array.from({ length: count - 1 }, (_, i) => ({
            ...setup.input.rows[0]!,
            merchant: "Synthetic Orchard",
            providerAmount: -10 - i,
            rowPosition: i + 1,
            statementDate: followUpDate,
          })),
        },
        ctx.actor,
      );
    const rows = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await getDb(ctx.db)
      .insert(evidenceBinding)
      .values(
        rows.map((row): typeof evidenceBinding.$inferInsert => ({
          factKind: "manualEntry",
          factId: crypto.randomUUID(),
          basis: "baseline",
          scopeKind: "bankEvent",
          scopeKey: row.id,
          eventKey: `baseline:empty:bankEvent:${row.id}`,
        })),
      );
    await reconcileNow(
      ctx.db,
      rows.map((row) => ({ kind: "bankEvent", key: row.id })),
    );
    const kernel = await productionKernel();
    const registry = {
      ...kernel.registry,
      passes: new Map([
        [CLASSIFY_HISTORY, kernel.registry.passes.get(CLASSIFY_HISTORY)!],
      ]),
    };
    const machinery = new HouseholdMachineryFake();
    setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
    const makeDueNow = () => {
      const row = machinery.passes.get(`${CLASSIFY_HISTORY}\u0000default`);
      if (row) {
        row.nextDueAt = new Date(0).toISOString();
        row.state = "due";
        row.waitCause = null;
        row.claimToken = null;
        row.claimDeadline = null;
      }
    };
    return {
      setup,
      rows,
      machinery,
      makeDueNow,
      accept: (date = "2026-05-04") =>
        acceptStatementHistory(ctx.db, ctx.actor, {
          accountId: setup.account.output.id,
          from: date,
          to: date,
        }),
      page: async () => {
        const target = machinery
          .claimDuePasses()
          .find((item) => item.name === CLASSIFY_HISTORY);
        if (!target) return false;
        return runDispatchedPass(ctx.db, registry, target);
      },
    };
  }
  const answerHistory = (
    counterparty: "business" | "person" | null = "business",
  ) =>
    vi.spyOn(statementAsks.historyAsk, "produce").mockResolvedValue({
      output: {
        value: { kind: "purchase", counterparty },
        model: "synthetic",
      },
    });
  /** While `refused` is set, the plan and paid rungs history may use both refuse. */
  async function refuseHistoryFunding() {
    const funding = await import("~/server/ai/funding");
    const read = funding.readAiFundingStatus;
    const unavailable = {
      usable: false,
      blocker: "provider_refused",
      until: null,
    } as const;
    const state = { refused: false };
    const spy = vi
      .spyOn(funding, "readAiFundingStatus")
      .mockImplementation(async (...args) => {
        const status = await read(...args);
        return state.refused
          ? {
              ...status,
              plan: { ...status.plan, availability: unavailable },
              paid: { ...status.paid, availability: unavailable },
            }
          : status;
      });
    return Object.assign(state, { restore: () => spy.mockRestore() });
  }
  async function crossSourceCandidate(
    scenario:
      | "five days apart"
      | "same date"
      | "different descriptors"
      | "same descriptor two days apart"
      | "repeated same-source charge",
  ) {
    const history = await retainedHistory("cross-source");
    const { setup } = history;
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        rows: setup.input.rows.map((row) => ({
          ...row,
          statementDate:
            scenario === "five days apart"
              ? "2026-05-09"
              : scenario === "same date"
                ? row.statementDate
                : scenario === "different descriptors" ||
                    scenario === "same descriptor two days apart"
                  ? "2026-05-02"
                  : "2026-05-05",
          ...(scenario === "different descriptors"
            ? {
                rawDescription: "Synthetic Ferry Ticket",
                merchant: "Synthetic Ferry",
              }
            : {}),
        })),
        import: {
          ...setup.input.import,
          source: "mint",
          fingerprint: "synthetic-history-copy",
        },
      },
      ctx.actor,
    );
    const [other] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.source, "mint"));
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: other!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "create", kindOverride: "purchase" },
      }),
    );
    const [existing] = (await ledgerRows()).transactions;
    const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
      preview: true,
    });
    return {
      history,
      setup,
      existing: existing!,
      counts: preview.preview?.accounts[setup.account.output.id],
    };
  }
  async function expectDuplicateHold(key: string) {
    const [result] = await reconcileNow(ctx.db, [{ kind: "bankEvent", key }]);
    expect(result?.gaps.flatMap((g) => g.actions)).toContainEqual(
      expect.objectContaining({ kind: "same" }),
    );
    expect(
      // includes-merged-record-key -- test helper asserts zero RecordKey rows exist for the held scope
      await getDb(ctx.db)
        .select()
        .from(recordKey)
        .where(eq(recordKey.scopeKey, key)),
    ).toHaveLength(0);
    expect((await ledgerRows()).transactions).toHaveLength(1);
  }
  const applyKernelCharge = async (
    setup: Awaited<ReturnType<typeof fixture>>,
    action: "create" | "book" = "book",
  ) => {
    const [row] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    return decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: row!.shortcode,
        accountId: setup.account.output.id,
        application: { action, kindOverride: "purchase" },
      }),
    );
  };
  const ledgerRows = async () => ({
    transactions: await getDb(ctx.db).select().from(financialTransaction),
    purchases: await getDb(ctx.db).select().from(purchaseTable),
    expenses: await getDb(ctx.db).select().from(expense),
    allocations: await getDb(ctx.db)
      .select()
      .from(financialTransactionAllocation),
  });
  const bankEventSeq = async (key: string) => {
    const dirty = await getDb(ctx.db).execute<{ seq: string | number }>(
      sql`SELECT coalesce(max(seq), 0) AS seq FROM "ScopeDirty" WHERE "scopeKind"='bankEvent' AND "scopeKey"=${key}`,
    );
    return Number(dirty.rows[0]!.seq);
  };

  const statementRow = async (
    fingerprint: string,
    row: {
      accountDescriptor: string;
      providerAccountId?: string;
      amount: number;
    },
  ) => {
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: `${fingerprint}.csv`,
          fingerprint,
          dateKind: "posted",
          rowCountDeclared: null,
          notes: null,
        },
        rows: [
          {
            accountDescriptor: row.accountDescriptor,
            statementDate: "2026-05-04",
            providerAmount: -row.amount,
            merchant: "Synthetic Orchard",
            rawDescription: "SYNTHETIC ORCHARD",
            sourceCategory: "Groceries",
            providerTransactionId: row.providerAccountId ? fingerprint : null,
            ...(row.providerAccountId
              ? {
                  providerAccountId: row.providerAccountId,
                  providerData: {
                    id: fingerprint,
                    account_id: row.providerAccountId,
                  },
                }
              : {}),
            providerStatus: "posted",
            providerNotes: null,
            rowPosition: 1,
          },
        ],
      }),
      ctx.actor,
    );
    const [occurrence] = (
      await repositoryQueries(ctx.db).execute<{ id: string }>(sql`
        SELECT o.id FROM "SourceTransactionRecord" o
        JOIN "SourceTransactionRecord" r ON r.id = o."currentObservationId"
        JOIN "TransactionImport" i ON i.id = r."batchId"
        WHERE o.id = o."eventId" AND i.fingerprint = ${fingerprint}`)
    ).rows;
    return occurrence!;
  };

  async function addSpending(
    setup: Awaited<ReturnType<typeof fixture>>,
    date: string,
    cost: number,
    payments: readonly number[] = [],
    order: { orderId?: string; purchaserOverrideId?: string } = {},
  ) {
    const [seller] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    const { output: purchase } = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller!.shortcode,
      date,
      ...order,
    });
    await createRepoIdentity(ctx, "expense", {
      name: "Synthetic recurring purchase",
      purchaseId: purchase.id,
      date,
      cost,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    for (const paid of payments)
      await createRepoIdentity(ctx, "financialTransaction", {
        accountId: setup.account.output.id,
        amount: paid,
        kind: "purchase",
        status: "posted",
        postedDate: date,
        allocations: [{ purchaseId: purchase.id, amount: paid }],
      });
    return purchase.id;
  }

  const decideObservation = (
    setup: Awaited<ReturnType<typeof fixture>>,
    observationId: string,
    action: "create" | "book",
    kindOverride: "purchase" | "account_transfer" = "purchase",
  ) =>
    decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId,
        accountId: setup.account.output.id,
        application: { action, kindOverride },
      }),
    );
  const liveMoney = async () => {
    const rows = await ledgerRows();
    return {
      transactions: rows.transactions.filter((row) => !row.deletedAt).length,
      purchases: rows.purchases.filter((row) => !row.deletedAt).length,
      cost: rows.expenses
        .filter((row) => !row.deletedAt)
        .reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
      allocated: rows.allocations
        .filter((row) => !row.deletedAt)
        .reduce((sum, row) => sum + row.amountMinor, 0n),
    };
  };
  /** A rerun over unchanged inputs is a fixed point: it writes and proposes nothing. */
  const expectFixedPoint = async () => {
    const scopes = [
      ...(
        await getDb(ctx.db)
          .select()
          .from(sourceTransactionRecord)
          .where(isNotNull(sourceTransactionRecord.identityKind))
      ).map((row) => ({
        kind: "bankEvent",
        key: row.id,
      })),
      ...(await getDb(ctx.db).select().from(financialTransaction)).map(
        (row) => ({ kind: "purchaseEvent", key: row.id }),
      ),
      ...(
        await getDb(ctx.db)
          .select()
          .from(scopeDirty)
          .where(inArray(scopeDirty.scopeKind, ["bankEvent", "purchaseEvent"]))
      ).map((row) => ({ kind: row.scopeKind, key: row.scopeKey })),
    ];
    const state = async () => ({
      ledger: await ledgerRows(),
      vendors: await getDb(ctx.db).select().from(vendorTable),
      bindings: await getDb(ctx.db).select().from(evidenceBinding),
      // includes-merged-record-key -- fixed-point helper snapshots the complete RecordKey table
      keys: await getDb(ctx.db).select().from(recordKey),
      drift: (
        await getDb(ctx.db)
          .select()
          .from(drift)
          .orderBy(drift.scopeKind, drift.scopeKey)
      ).map((row) => ({
        scope: `${row.scopeKind}:${row.scopeKey}`,
        proposalHash: row.proposalHash,
      })),
    });
    const settled = await reconcileNow(ctx.db, scopes);
    const before = await state();
    const rerun = await reconcileNow(ctx.db, scopes);
    expect(await state()).toEqual(before);
    const gaps = (outcomes: typeof rerun) =>
      Object.fromEntries(
        outcomes.map((outcome) => [
          `${outcome.scope.kind}:${outcome.scope.key}`,
          outcome.gaps.map((gap) => gap.input),
        ]),
      );
    expect(gaps(rerun)).toEqual(gaps(settled));
    // A scope that is waiting with no gap could not be claimed, and a scope
    // left dirty after its own run dirtied itself.
    expect(
      [...settled, ...rerun].filter(
        (outcome) => outcome.status === "waiting" && !outcome.gaps.length,
      ),
    ).toEqual([]);
    const ran = new Set(scopes.map((scope) => `${scope.kind}:${scope.key}`));
    expect(
      (await getDb(ctx.db).select().from(scopeDirty)).filter((row) =>
        ran.has(`${row.scopeKind}:${row.scopeKey}`),
      ),
    ).toEqual([]);
  };
  const recordRow = async (
    providerTransactionId: string,
    statementDate: string,
    amount: number,
  ) => {
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: `${providerTransactionId}.csv`,
          fingerprint: `synthetic-${providerTransactionId}`,
          dateKind: "posted",
          rowCountDeclared: null,
          notes: null,
        },
        rows: [
          {
            accountDescriptor: "Synthetic card 4242",
            statementDate,
            providerAmount: -amount,
            merchant: "Synthetic Orchard",
            rawDescription: "SYNTHETIC ORCHARD",
            sourceCategory: "Groceries",
            providerTransactionId,
            providerAccountId: "synthetic-statement-account",
            providerData: {
              id: providerTransactionId,
              account_id: "synthetic-statement-account",
            },
            providerStatus: "posted",
            providerNotes: null,
            rowPosition: 1,
          },
        ],
      }),
      ctx.actor,
    );
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(
          sourceTransactionRecord.providerTransactionId,
          providerTransactionId,
        ),
      );
    return observation!;
  };

  return {
    fixture,
    retainedHistory,
    answerHistory,
    refuseHistoryFunding,
    crossSourceCandidate,
    expectDuplicateHold,
    applyKernelCharge,
    ledgerRows,
    bankEventSeq,
    statementRow,
    addSpending,
    decideObservation,
    liveMoney,
    expectFixedPoint,
    recordRow,
  };
}
