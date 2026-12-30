import { fromPartial } from "@total-typescript/shoehorn";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db/database";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import {
  auditLog,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import {
  buildBankReconcilePageCache,
  mergeTwinFinancialTransactions,
  pageCacheCandidates,
  reconcileBankTransaction,
  type EnrichedAccount,
} from "./reconcile-bank-transaction";

type PageRows = NonNullable<Parameters<typeof buildBankReconcilePageCache>[1]>;
type SourceRow = NonNullable<PageRows["records"]>[number];
type TransactionRow = typeof financialTransaction.$inferSelect;
type AllocationRow = typeof financialTransactionAllocation.$inferSelect;

const account = fromPartial<EnrichedAccount>({
  id: "00000000-0000-4000-8000-000000000101",
  shortcode: "ACC-SYN01",
  name: "Pine Bank",
  identity: { kind: "credit_card", network: "visa" },
  cardNumbers: [],
  sourceAliases: [],
  ledgerParty: null,
  vendorName: null,
  vendorAliases: null,
  institutions: [],
});
const booking = fromPartial<TransactionRow>({
  id: "00000000-0000-4000-8000-000000000201",
  shortcode: "FTX-SYN01",
  accountId: account.id,
  amount: 1850n,
  kind: "purchase",
  status: "pending",
  proofTier: "member_pinned",
  transactionDate: "2026-03-10",
  postedDate: null,
  merchant: "Juniper Bakery",
  rawDescription: "JUNIPER BAKERY",
  sourceCategory: "Bakery",
  ledgerTransferId: null,
  deletedAt: null,
});
const postedDate = "2026-03-11";
const observation = fromPartial<SourceRow>({
  id: "00000000-0000-4000-8000-000000000301",
  eventId: "00000000-0000-4000-8000-000000000301",
  currentObservationId: "00000000-0000-4000-8000-000000000301",
  batchId: "00000000-0000-4000-8000-000000000401",
  source: "monarch",
  identityKind: "reviewed",
  reviewState: "ready",
  disposition: "open",
  providerStatus: "posted",
  providerAmount: -1850n,
  providerData: {},
  providerAccountId: null,
  physicalImportId: null,
  accountDescriptor: account.name,
  accountId: account.id,
  acceptedTransactionId: null,
  statementDate: postedDate,
  rawDescription: "JUNIPER BAKERY",
  merchant: "Juniper Bakery from bank",
  sourceCategory: "Food",
  deletedAt: null,
  retiredAt: null,
  withdrawnAt: null,
  supersededByEventId: null,
});
const promotion = {
  status: { from: "pending", to: "posted" },
  postedDate: { from: null, to: postedDate },
};

function fakeDatabase(
  keeper: TransactionRow,
  options: {
    memberDecided?: boolean;
    loser?: TransactionRow;
    allocation?: AllocationRow;
  } = {},
) {
  let current = keeper;
  let allocation = options.allocation;
  const patches: Partial<TransactionRow>[] = [];
  const audits: (typeof auditLog.$inferInsert)[] = [];
  const settlementReads: TransactionRow["status"][] = [];
  const fxPurchaseIds: unknown[] = [];
  const tx = fromPartial<DatabaseClient & { rollback: () => void }>({
    rollback: () => undefined,
    execute: async (query: SQL, mode?: string) => {
      const rendered = new PgDialect().sqlToQuery(query);
      if (
        allocation &&
        /^\s*UPDATE "FinancialTransactionAllocation" SET /u.test(
          rendered.sql,
        ) &&
        rendered.sql.includes('"transactionId"')
      ) {
        if (options.loser?.id !== allocation.transactionId)
          throw new Error("Allocation update loser mismatch");
        if (
          !rendered.sql.includes(
            '"FinancialTransactionAllocation".id = changes.id',
          )
        )
          throw new Error("Missing allocation id join predicate");
        const batch = JSON.parse(String(rendered.params[0])) as Array<{
          id?: unknown;
          patch?: { transactionId?: unknown; updatedAt?: unknown };
        }>;
        if (
          batch.length !== 1 ||
          batch[0]?.id !== allocation.id ||
          batch[0]?.patch?.transactionId !== current.id ||
          typeof batch[0]?.patch?.updatedAt !== "string"
        )
          throw new Error(
            `Unexpected allocation batch payload: ${String(rendered.params[0])}`,
          );
        allocation = { ...allocation, transactionId: current.id };
      }
      return mode === "objects" ? [] : { rows: [] };
    },
    select: (columns?: unknown) => ({
      from: (table: unknown) => ({
        innerJoin: () => ({
          where: () =>
            Promise.resolve(
              allocation
                ? [
                    {
                      id: allocation.id,
                      transactionId: allocation.transactionId,
                      purchaseId: allocation.purchaseId,
                      purchaseShortcode: "PUR-SYNA2",
                      amountMinor: allocation.amountMinor,
                      confirmsMerchant: allocation.confirmsMerchant ?? false,
                    },
                  ]
                : [],
            ),
        }),
        where: (condition: SQL) => {
          if (table === financialTransaction) {
            const rows = options.loser ? [current, options.loser] : [current];
            return Object.assign(Promise.resolve(rows), {
              orderBy: () => ({
                for: async () => rows,
              }),
              limit: async () => {
                if (options.loser && !columns)
                  settlementReads.push(current.status);
                return [
                  { ...current, memberDecided: options.memberDecided ?? false },
                ];
              },
            });
          }
          if (table === financialTransactionAllocation)
            return Promise.resolve(allocation ? [allocation] : []);
          if (table === decision) return { orderBy: async () => [] };
          if (table === expense) return Promise.resolve([]);
          if (table === purchase) {
            const params = new PgDialect().sqlToQuery(condition).params;
            const liveRows = allocation
              ? [{ id: allocation.purchaseId, vendorId: null }]
              : [];
            return Object.assign(
              Promise.resolve().then(() => {
                if (columns) fxPurchaseIds.push(...params);
                return [];
              }),
              {
                orderBy: () => ({
                  for: async () => liveRows,
                }),
                limit: async () => [],
              },
            );
          }
          throw new Error("Unexpected SELECT");
        },
      }),
    }),
    selectDistinct: () => ({
      from: () => ({ where: async () => [{ source: "issuer-synthetic" }] }),
    }),
    insert: (table: unknown) => ({
      values: (
        row: typeof auditLog.$inferInsert | (typeof auditLog.$inferInsert)[],
      ) => {
        if (table === auditLog) {
          if (Array.isArray(row)) audits.push(...row);
          else audits.push(row);
          return { returning: async () => [] };
        }
        if (table === decision) return { returning: async () => [] };
        throw new Error("Unexpected INSERT");
      },
    }),
    update: (table: unknown) => ({
      set: (patch: Partial<TransactionRow> & Partial<AllocationRow>) => ({
        where: () => {
          if (table === financialTransaction && patch.deletedAt === undefined) {
            patches.push(patch);
            current = { ...current, ...patch };
          }
          if (table === financialTransactionAllocation && allocation)
            allocation = { ...allocation, ...patch };
          return Object.assign(Promise.resolve(), {
            returning: async () => {
              if (table === financialTransaction) return [current];
              if (table === financialTransactionAllocation && allocation)
                return [allocation];
              return [];
            },
          });
        },
      }),
    }),
  });
  const client = fromPartial<DatabaseClient>({
    select: tx.select,
    transaction: async (run: (inner: DatabaseClient) => Promise<unknown>) =>
      run(tx),
  });
  const db = createDatabase(() => ({
    client,
    withConnection: (run) => run(client),
  }));
  return {
    db,
    patches,
    audits,
    settlementReads,
    fxPurchaseIds,
    keeper: () => current,
    allocation: () => allocation,
  };
}

function reconcile(
  db: Database,
  record: SourceRow,
  candidate: TransactionRow,
  dateKind: NonNullable<PageRows["imports"]>[number]["dateKind"] = "posted",
) {
  const lookup = {
    accountId: account.id,
    date: record.statementDate,
    amount: candidate.amount,
  };
  const pageCache = buildBankReconcilePageCache(
    [
      {
        occurrenceId: record.eventId,
        observationId: record.id,
        ...lookup,
        amount: String(lookup.amount),
      },
    ],
    {
      records: [record],
      imports: [{ id: record.batchId, dateKind }],
      candidateTxs: [candidate],
      decisions: [
        fromPartial({
          subject: `bank:${record.id}`,
          channel: "identity",
          kind: "same",
          field: `financialTransaction:${candidate.id}`,
        }),
      ],
    },
  );
  return {
    result: reconcileBankTransaction(db, record.id, {
      pageCache,
      preloadedAccounts: [account],
      standingRules: [],
      skipDownstream: true,
    }),
    cached: () => pageCacheCandidates(pageCache, lookup)?.[0],
  };
}

describe("attaching a bank observation", () => {
  it.each([
    { proofTier: "member_pinned", memberDecided: false },
    { proofTier: "proven", memberDecided: true },
    { proofTier: "proven", memberDecided: false },
  ] as const)(
    "promotes settlement with $proofTier proof and member decision $memberDecided",
    async ({ proofTier, memberDecided }) => {
      const pending = { ...booking, proofTier };
      const { db, keeper, audits } = fakeDatabase(pending, { memberDecided });
      const { result, cached } = reconcile(db, observation, pending);

      await expect(result).resolves.toMatchObject({
        kind: "attached",
        transactionId: booking.id,
      });
      const posted = {
        status: "posted",
        postedDate,
        merchant: booking.merchant,
        sourceCategory: booking.sourceCategory,
      };
      expect(keeper()).toMatchObject(posted);
      expect(cached()).toMatchObject(posted);
      expect(audits).toContainEqual(
        expect.objectContaining({
          entityId: booking.id,
          changes: {
            ...promotion,
            upgradedBy: { from: null, to: observation.id },
          },
        }),
      );
    },
  );

  it("keeps a posting when a pending observation attaches", async () => {
    const posted = { ...booking, status: "posted" as const, postedDate };
    const { db, patches } = fakeDatabase(posted);
    const { result, cached } = reconcile(
      db,
      { ...observation, providerStatus: "pending" },
      posted,
    );

    await expect(result).resolves.toMatchObject({ kind: "attached" });
    expect(patches).toEqual([]);
    expect(cached()).toEqual(posted);
  });

  it("does not use a transaction date as the posting date", async () => {
    const { db, keeper } = fakeDatabase(booking);
    const { result } = reconcile(db, observation, booking, "transaction");

    await expect(result).resolves.toMatchObject({ kind: "attached" });
    expect(keeper()).toMatchObject({ status: "posted", postedDate: null });
  });
});

describe("refreshing an accepted observation", () => {
  it("promotes the existing transaction and updates the page cache", async () => {
    const { db, keeper, audits } = fakeDatabase(booking);
    const { result, cached } = reconcile(
      db,
      { ...observation, acceptedTransactionId: booking.id },
      booking,
    );
    await expect(result).resolves.toMatchObject({
      kind: "updated",
      changed: true,
    });
    expect(keeper()).toMatchObject({ status: "posted", postedDate });
    expect(cached()).toMatchObject({ status: "posted", postedDate });
    expect(audits).toContainEqual(
      expect.objectContaining({
        entityId: booking.id,
        changes: promotion,
      }),
    );
  });

  it("keeps the status and date when an older pending observation refreshes it", async () => {
    const posted = { ...booking, status: "posted" as const, postedDate };
    const { db, patches } = fakeDatabase(posted);
    const { result } = reconcile(
      db,
      {
        ...observation,
        acceptedTransactionId: booking.id,
        providerStatus: "pending",
        statementDate: booking.transactionDate!,
      },
      posted,
    );

    await expect(result).resolves.toMatchObject({
      kind: "updated",
      changed: false,
    });
    expect(patches).toEqual([]);
  });
});

describe("merging twin financial transactions", () => {
  const twin = {
    ...booking,
    id: "00000000-0000-4000-8000-000000000202" as TransactionRow["id"],
    shortcode: "FTX-SYN02" as TransactionRow["shortcode"],
  };

  it("carries a loser's posting to the keeper and recomputes settlement", async () => {
    const allocation = fromPartial<AllocationRow>({
      id: "00000000-0000-4000-8000-000000000601",
      transactionId: twin.id,
      amountMinor: booking.amount,
      purchaseId: "00000000-0000-4000-8000-000000000501",
    });
    const {
      db,
      keeper,
      audits,
      settlementReads,
      fxPurchaseIds,
      allocation: movedAllocation,
    } = fakeDatabase(booking, {
      loser: { ...twin, status: "posted", postedDate },
      allocation,
    });
    await expect(
      mergeTwinFinancialTransactions(db, booking.id, twin.id),
    ).resolves.toMatchObject({
      promotedToPosted: true,
    });
    expect(keeper()).toMatchObject({ status: "posted", postedDate });
    expect(audits).toContainEqual(
      expect.objectContaining({
        entityId: booking.id,
        changes: expect.objectContaining(promotion),
      }),
    );
    expect(movedAllocation()?.transactionId).toBe(booking.id);
    expect(settlementReads).toEqual(["posted"]);
    expect(fxPurchaseIds).toContain(allocation.purchaseId);
  });

  it("keeps a posting when merging a pending twin", async () => {
    const posted = { ...booking, status: "posted" as const, postedDate };
    const { db, patches, settlementReads, fxPurchaseIds } = fakeDatabase(
      posted,
      { loser: twin },
    );

    await expect(
      mergeTwinFinancialTransactions(db, posted.id, twin.id),
    ).resolves.toMatchObject({
      promotedToPosted: false,
    });
    expect(patches).toEqual([]);
    expect(settlementReads).toEqual([]);
    expect(fxPurchaseIds).toEqual([]);
  });
});
