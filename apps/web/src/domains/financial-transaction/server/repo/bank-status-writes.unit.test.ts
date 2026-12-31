import { fromPartial } from "@total-typescript/shoehorn";
import type { SQL } from "drizzle-orm";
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
  pageCacheCandidates,
  reconcileBankTransaction,
  type EnrichedAccount,
} from "./reconcile-bank-transaction";

type PageRows = NonNullable<Parameters<typeof buildBankReconcilePageCache>[1]>;
type SourceRow = NonNullable<PageRows["records"]>[number];
type TransactionRow = typeof financialTransaction.$inferSelect;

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
  options: { memberDecided?: boolean } = {},
) {
  let current = keeper;
  const patches: Partial<TransactionRow>[] = [];
  const audits: (typeof auditLog.$inferInsert)[] = [];
  const tx = fromPartial<DatabaseClient & { rollback: () => void }>({
    rollback: () => undefined,
    execute: async (_query: SQL, mode?: string) => {
      return mode === "objects" ? [] : { rows: [] };
    },
    select: () => ({
      from: (table: unknown) => ({
        innerJoin: () => ({ where: async () => [] }),
        where: () => {
          if (table === financialTransaction) {
            const rows = [current];
            return Object.assign(Promise.resolve(rows), {
              orderBy: () => ({
                for: async () => rows,
              }),
              limit: async () => {
                return [
                  { ...current, memberDecided: options.memberDecided ?? false },
                ];
              },
            });
          }
          if (table === financialTransactionAllocation)
            return Promise.resolve([]);
          if (table === decision) return { orderBy: async () => [] };
          if (table === expense) return Promise.resolve([]);
          if (table === purchase) {
            return Object.assign(Promise.resolve([]), {
              orderBy: () => ({ for: async () => [] }),
              limit: async () => [],
            });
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
      set: (patch: Partial<TransactionRow>) => ({
        where: () => {
          if (table === financialTransaction && patch.deletedAt === undefined) {
            patches.push(patch);
            current = { ...current, ...patch };
          }
          return Object.assign(Promise.resolve(), {
            returning: async () => {
              if (table === financialTransaction) return [current];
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
    keeper: () => current,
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
