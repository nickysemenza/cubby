import { transactionImportFiltersSchema as transactionImportFilters } from "@cubby/schemas/entities/transactionImport";
import { sourceTransactionRecordRawOut as rawSourceTransactionRecordOut } from "@cubby/schemas/entity-contracts/sourceTransactionRecord";
import { transactionImportRawOut as rawTransactionImportOut } from "@cubby/schemas/entity-contracts/transactionImport";
import type { PaginationParams, SortParams } from "@cubby/schemas/pagination";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import {
  sourceTransactionRecordFilters,
  type SourceTransactionRecordLegacyFilters,
} from "@cubby/schemas/source-transaction-record";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { buildKernelContext } from "tooling/scenarios/context";
import { TEST_ACTOR } from "tooling/test/test-setup";
import { z } from "zod";

import { createPostgresPool } from "#web/tooling/db/postgres-pool.ts";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { sourceTransactionRecord, transactionImport } from "~/server/db/schema";
import { ENTITY_KERNEL_BINDINGS } from "~/server/generated/entity-kernel-runtime.gen";

import { sourceTransactionRecordScaffold } from "./entity-repositories";
import { recordSourceTransactionRecords } from "./source-transaction-record";

export async function listSourceTransactionRecords(
  db: Database,
  filters: SourceTransactionRecordLegacyFilters,
  pagination: PaginationParams = { pageIndex: 0, pageSize: 50 },
  sort?: SortParams,
) {
  const page = await sourceTransactionRecordScaffold.read(db, {
    filters: sourceTransactionRecordFilters.parse({
      ...filters,
      statementDateFrom: filters.dateFrom,
      statementDateTo: filters.dateTo,
    }),
    sorts: sort ? [sort] : [],
    pagination,
  });
  return {
    ...page,
    data: page.data.map((row) => rawSourceTransactionRecordOut.parse(row)),
  };
}

const pooledDatabase = z.object({
  $client: z.object({
    options: z.custom<Parameters<typeof createPostgresPool>[0]>(
      (options) => typeof options === "object" && options !== null,
      "Historical fixture needs a pool",
    ),
  }),
});

/** Seed retained pre-boundary states directly; member writes still use the traced repository. */
export async function historicalEvidenceFixture<T>(
  database: Database,
  seed: (db: ReturnType<typeof drizzle>) => Promise<T>,
) {
  const { $client } = pooledDatabase.parse(getDb(database));
  const pool = createPostgresPool($client.options);
  try {
    await seed(drizzle({ client: pool }));
  } finally {
    await pool.end();
  }
}

/**
 * Resolves the account of an observation's occurrence without reconciling it:
 * the state reconciliation leaves for a member's manual acceptance. An ordinary
 * account update reconciles eagerly and books the transaction (ADR 0036).
 */
export async function resolveOccurrenceAccountForManualAcceptance(
  db: Database,
  /** The observation's id or shortcode. */
  observation: string,
  /** The account's id or shortcode. */
  accountId: string,
) {
  await getDb(db).execute(
    sql`UPDATE "SourceTransactionRecord" owner SET "accountId"=(SELECT account.id FROM "FinancialAccount" account WHERE ${accountId} IN (account.id::text, account.shortcode)), version=owner.version+1
    FROM "SourceTransactionRecord" observation
    WHERE ${observation} IN (observation.id::text, observation.shortcode) AND owner.id=observation."eventId"`,
  );
}

export async function listTransactionImports(db: Database, source?: string) {
  const page =
    await ENTITY_KERNEL_BINDINGS.transactionImport.repository.listRead(
      buildKernelContext(db, TEST_ACTOR.userId),
      transactionImportFilters.parse({ source }),
      [{ orderBy: "createdAt", direction: "desc" }],
      { pageIndex: 0, pageSize: 50 },
    );
  return {
    ...page,
    data: page.data.map((row) => rawTransactionImportOut.parse(row)),
  };
}

/** Shared valid evidence graph for liveness fixtures that subsequently seed invalid references. */
export async function createFinancialEvidenceFixture(
  db: Database,
  observation: { merchant?: string } = {},
) {
  const receipt = await recordSourceTransactionRecords(
    db,
    recordSourceTransactionRecordsInput.parse({
      import: {
        source: "synthetic-liveness",
        label: "Synthetic source evidence",
        fingerprint: crypto.randomUUID(),
      },
      rows: [
        {
          ...observation,
          rowPosition: 1,
          accountDescriptor: "Synthetic source account",
          statementDate: "2026-01-01",
          providerAmount: -1,
          rawDescription: "SYNTHETIC SOURCE EVIDENCE",
        },
      ],
    }),
    TEST_ACTOR,
  );
  const batchId = receipt.batchId;
  if (!batchId) throw new Error("Synthetic evidence import missing");
  const [record] = await getDb(db)
    .select()
    .from(sourceTransactionRecord)
    .where(eq(sourceTransactionRecord.batchId, batchId))
    .limit(1);
  const [collection] = await getDb(db)
    .select()
    .from(transactionImport)
    .where(eq(transactionImport.id, batchId))
    .limit(1);
  if (!record || !collection)
    throw new Error("Synthetic evidence graph missing");
  return { record, collection };
}
