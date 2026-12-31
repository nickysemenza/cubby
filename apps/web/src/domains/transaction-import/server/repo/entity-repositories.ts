import type { ActorContext } from "@cubby/schemas/context";
import { sourceTransactionRecordUpdateData } from "@cubby/schemas/entities/sourceTransactionRecord";
import { sourceTransactionRecordRawOut as rawSourceTransactionRecordOut } from "@cubby/schemas/entity-contracts/sourceTransactionRecord";
import type { ShortcodeFor } from "@cubby/schemas/identifiers";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { minorToMoney } from "@cubby/schemas/values/money";
import { getTableColumns, inArray, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { sourceTransactionRecordSearch } from "~/domains/transaction-import/server/repo/search-read-source-transaction-record";
import { transactionImportSearch } from "~/domains/transaction-import/server/repo/search-read-transaction-import";
import { resolveSourceIdentity } from "~/domains/transaction-import/server/repo/source-identity-resolution";
import {
  sourceObservationMatchStates,
  sourceObservationFacts,
  sourceObservationsForPage,
  sourceObservationField,
  sourceObservationColumns,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { merchantVendorInferences } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import {
  sourceTransactionRecordRepositoryReadSchema,
  sourceTransactionRecordSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.sourceTransactionRecord.gen";
import {
  transactionImportRepositoryReadSchema,
  transactionImportSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.transactionImport.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { externalSourceLabelSql } from "~/server/db/computed/external-source-label";
import { sourceTransactionSettlements } from "~/server/db/computed/source-transaction-settlement-sql";
import { unwrapDb, withTransactionOn } from "~/server/db/helpers/core";
import { outer } from "~/server/db/helpers/related";
import { sourceTransactionRecord, transactionImport } from "~/server/db/schema";
import {
  readMutationById,
  asActor,
  createEntityReader,
  defineMutationWriter,
  type MutationReceipt,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { listScaffold } from "~/server/generic/list/repo/list";
import { type ListReadOptions } from "~/server/generic/list/repo/list-projection";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { updateSourceObservationJudgments } from "./source-occurrence";
import { retireDeletedLegacyOwners } from "./source-transaction-record-lifecycle";

type ReaderDb = Database | DrizzleTransaction;
type SourceRow = Pick<
  typeof sourceTransactionRecord.$inferSelect,
  "id" | "merchant"
>;

const sourceTransactionRecordTitleSql = sql<string>`COALESCE(
  NULLIF(${outer(sourceTransactionRecord.rawDescription)}, ''),
  NULLIF(${outer(sourceTransactionRecord.merchant)}, ''),
  NULLIF(${outer(sourceTransactionRecord.accountDescriptor)}, ''),
  'Source transaction record'
)`;

const initialFingerprint = sql`(SELECT i.fingerprint FROM "TransactionImport" i WHERE i.id = "SourceTransactionRecord"."batchId")`;

/**
 * The reconciliation reference shortcodes over a record's facts. List reads
 * bind them to the selected record's lateral facts; write receipts to the
 * record's own facts. Their `public` references need no per-page lookup.
 */
const reconciliationShortcodes = (
  fact: (key: "accountId" | "supersededByRowId") => SQL,
) => ({
  accountId: sql`(-- includes-deleted: explicit source decisions retain their referenced account.
    SELECT account.shortcode FROM "FinancialAccount" account WHERE account.id = ${fact("accountId")})`,
  supersededByRowId: sql`(-- includes-deleted: retained replacement proof remains explainable.
    SELECT observation.shortcode FROM "SourceTransactionRecord" observation WHERE observation.id = ${fact("supersededByRowId")})`,
});

const sourceRead = {
  media: true,
  references: {
    source: { kind: "public" },
    eventId: { kind: "lookup", missing: "null", includeDeleted: true },
    accountId: { kind: "public" },
    batchId: { kind: "lookup", missing: "error", includeDeleted: true },
    withdrawalImportId: {
      kind: "lookup",
      missing: "null",
      includeDeleted: true,
    },
    supersededByRowId: { kind: "public" },
  },
  bindings: (bind) => {
    const state = bind.batch(async ({ db, rows }) => {
      if (!rows.length)
        return new Map<
          string,
          {
            matchState: unknown;
            reviewState: unknown;
            version: unknown;
            transactionId: unknown;
            historicalTransactionIds: unknown;
          }
        >();
      const result = await unwrapDb(db)
        .select({
          id: sourceObservationColumns.id,
          matchState: sourceObservationColumns.matchState,
          reviewState: sourceObservationColumns.reviewState,
          version: sourceObservationColumns.occurrenceVersion,
          transactionId: sourceObservationColumns.transactionShortcode,
          historicalTransactionIds:
            sourceObservationColumns.historicalTransactionIds,
        })
        .from(
          sql`${sourceObservationsForPage(rows.map((row) => row.id))} "SourceTransactionRecord"`,
        );
      return new Map(result.map((row) => [row.id, row]));
    });
    const related = bind.batch(async ({ db, rows }) => {
      if (!rows.length)
        return new Map<
          string,
          { importFingerprint: string; supersededBy: string | null }
        >();
      const result = await unwrapDb(db)
        .select({
          id: sourceTransactionRecord.id,
          importFingerprint: sql<string>`${initialFingerprint}`,
          supersededBy: sql<
            string | null
          >`(SELECT successor.value FROM "FinancialEvidenceAlias" successor WHERE successor."observationId" = ${sourceObservationField("supersededByRowId")} AND successor.kind = 'externalId')`,
        })
        .from(sourceTransactionRecord)
        .where(
          inArray(
            sourceTransactionRecord.id,
            rows.map((row) => row.id),
          ),
        );
      return new Map(result.map((row) => [row.id, row]));
    });
    const inference = bind.batch(async (page) => {
      const { db, rows } = page;
      const states = await state.load(page);
      const merchants = rows.flatMap((row) =>
        states.get(row.id)?.matchState === "unmatched" && row.merchant
          ? [row.merchant]
          : [],
      );
      return {
        states,
        inferences: await merchantVendorInferences(db, merchants),
      };
    });
    return [
      state.fields(
        rawSourceTransactionRecordOut.pick({
          matchState: true,
          reviewState: true,
          version: true,
          transactionId: true,
          historicalTransactionIds: true,
        }),
        (row, loaded) => ({
          historicalTransactionIds:
            rawSourceTransactionRecordOut.shape.historicalTransactionIds.parse(
              loaded.get(row.id)?.historicalTransactionIds ?? [],
            ),
          matchState: rawSourceTransactionRecordOut.shape.matchState.parse(
            loaded.get(row.id)?.matchState,
          ),
          reviewState: rawSourceTransactionRecordOut.shape.reviewState.parse(
            loaded.get(row.id)?.reviewState,
          ),
          version: rawSourceTransactionRecordOut.shape.version.parse(
            loaded.get(row.id)?.version,
          ),
          transactionId:
            rawSourceTransactionRecordOut.shape.transactionId.parse(
              loaded.get(row.id)?.transactionId ?? null,
            ),
        }),
      ),
      related.fields(
        rawSourceTransactionRecordOut.pick({
          importFingerprint: true,
          supersededBy: true,
        }),
        (row, loaded) => ({
          importFingerprint: loaded.get(row.id)?.importFingerprint ?? "",
          supersededBy: loaded.get(row.id)?.supersededBy ?? null,
        }),
      ),
      inference.fields(
        rawSourceTransactionRecordOut.pick({ vendorInference: true }),
        (row, loaded) => ({
          vendorInference:
            loaded.states.get(row.id)?.matchState === "unmatched" &&
            row.merchant
              ? rawSourceTransactionRecordOut.shape.vendorInference.parse(
                  loaded.inferences.get(statementMerchantKey(row.merchant)) ?? {
                    status: "none",
                    candidates: [],
                  },
                )
              : null,
        }),
      ),
    ];
  },
} satisfies ListReadOptions<SourceRow>;

export const sourceTransactionRecordScaffold = listScaffold<
  "sourceTransactionRecord",
  typeof sourceTransactionRecord,
  SourceRow
>("sourceTransactionRecord", sourceTransactionRecord, {
  readSchema: sourceTransactionRecordRepositoryReadSchema,
  rows: {
    reconciliation: sql`SELECT r.id AS owner, r."accountId" AS account, r."withdrawalImportId" AS withdrawal, r."supersededByRowId" AS successor FROM ${sourceObservationFacts} r`,
    acceptedTransactions: sql`SELECT "record" AS "owner", "transaction" FROM (${sourceTransactionSettlements}) accepted`,
  },
  derived: {
    matchState: {
      value: sourceObservationField("matchState"),
      // Fence the complete state set before filters or import membership
      // can turn its history join into a parameterized nested loop.
      set: sql`WITH match_states AS MATERIALIZED (
          SELECT observed.id, observed."matchState" AS value FROM ${sourceObservationMatchStates} observed
        ) SELECT id, value FROM match_states`,
    },
    reviewState: {
      value: sourceObservationField("reviewState"),
      set: sql`WITH review_states AS MATERIALIZED (
          SELECT observed.id, observed."reviewState" AS value FROM ${sourceObservationMatchStates} observed
        ) SELECT id, value FROM review_states`,
    },
    externalId: sourceObservationField("externalId"),
    legacyExternalId: sourceObservationField("legacyExternalId"),
    chargeKey: sourceObservationField("chargeKey"),
    current: sourceObservationField("current"),
    withdrawnAt: sourceObservationField("withdrawnAt"),
    lastObservedAt: sourceObservationField("lastObservedAt"),
    updatedAt: sourceObservationField("updatedAt"),
    notes: sourceObservationField("notes"),
    dispositionNote: sourceObservationField("dispositionNote"),
    disposition: sourceObservationField("disposition"),
    dispositionReason: sourceObservationField("dispositionReason"),
  },
  read: {
    ...sourceRead,
    // Write receipts select these; the custom `load` selects the same
    // shortcodes over its lateral facts.
    columns: {
      ...reconciliationShortcodes(sourceObservationField),
      displayName: sourceTransactionRecordTitleSql,
      sourceLabel: externalSourceLabelSql(sourceTransactionRecord.source),
      providerDataLabel: sql<
        string | null
      >`CASE WHEN ${sourceTransactionRecord.providerData} IS NULL THEN NULL ELSE jsonb_pretty(${sourceTransactionRecord.providerData}::jsonb) END`,
    },
    // Bind facts to one selected record; flattening can scan the whole population.
    // Raw timestamps and minor-unit money keep the plain reader's decoders.
    load: async (db, where) =>
      unwrapDb(db)
        .select({
          ...getTableColumns(sourceTransactionRecord),
          displayName: sourceTransactionRecordTitleSql,
          sourceLabel: externalSourceLabelSql(sourceTransactionRecord.source),
          providerDataLabel: sql<
            string | null
          >`CASE WHEN ${sourceTransactionRecord.providerData} IS NULL THEN NULL ELSE jsonb_pretty(${sourceTransactionRecord.providerData}::jsonb) END`,
          amount: sql<string>`${sourceTransactionRecord.amount}::text`.mapWith(
            (value) => minorToMoney(BigInt(value)),
          ),
          providerAmount:
            sql<string>`${sourceTransactionRecord.providerAmount}::text`.mapWith(
              (value) => minorToMoney(BigInt(value)),
            ),
          accountName: sql`(SELECT account.name FROM "FinancialAccount" account WHERE account.id=source_read_facts."accountId")`,
          externalId: sql`source_read_facts."externalId"`,
          legacyExternalId: sql`source_read_facts."legacyExternalId"`,
          chargeKey: sql`source_read_facts."chargeKey"`,
          current: sql`source_read_facts."current"`,
          withdrawnAt: sql`source_read_facts."withdrawnAt"`,
          lastObservedAt: sql`source_read_facts."lastObservedAt"`,
          updatedAt: sql`source_read_facts."updatedAt"`,
          notes: sql`source_read_facts."notes"`,
          dispositionNote: sql`source_read_facts."dispositionNote"`,
          disposition: sql`source_read_facts."disposition"`,
          dispositionReason: sql`source_read_facts."dispositionReason"`,
          withdrawalImportId: sql`source_read_facts."withdrawalImportId"`,
          version: sql`source_read_facts."occurrenceVersion"`,
          ...reconciliationShortcodes(
            (key) => sql`source_read_facts.${sql.identifier(key)}`,
          ),
        })
        .from(sourceTransactionRecord)
        .leftJoinLateral(
          sql`(SELECT facts.* FROM ${sourceObservationFacts} facts WHERE facts.id=${sourceTransactionRecord.id} OFFSET 0) source_read_facts`,
          sql`true`,
        )
        .where(where),
    search: sourceTransactionRecordSearch,
  },
});

const sourceReader = createEntityReader<
  unknown,
  z.output<typeof rawSourceTransactionRecordOut>,
  "sourceTransactionRecord",
  ReaderDb
>({
  entity: "sourceTransactionRecord",
  scaffold: sourceTransactionRecordScaffold,
  output: rawSourceTransactionRecordOut,
});

const updateSource = defineMutationWriter({
  entity: "sourceTransactionRecord",
  read: async (
    receipt: MutationReceipt<"sourceTransactionRecord">,
    db: ReaderDb,
    _code: ShortcodeFor<"sourceTransactionRecord">,
    _data: z.infer<typeof sourceTransactionRecordUpdateData>,
    _actor: ActorContext,
  ) => readMutationById(sourceReader.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: ReaderDb,
    code: ShortcodeFor<"sourceTransactionRecord">,
    input: z.infer<typeof sourceTransactionRecordUpdateData>,
    actor: ActorContext,
  ) => {
    const data = sourceTransactionRecordUpdateData.strict().parse(input);
    const id = await resolveOrThrow(db, "sourceTransactionRecord", code);
    return withTransactionOn(db, async (tx) => {
      if (data.identityResolution) {
        await resolveSourceIdentity(tx, id, data.identityResolution, actor);
      }
      await updateSourceObservationJudgments(
        tx,
        [id],
        {
          disposition: data.disposition,
          dispositionReason: data.dispositionReason,
          dispositionNote: data.dispositionNote,
          notes: data.notes,
          accountId:
            data.accountId === undefined
              ? undefined
              : data.accountId === null
                ? null
                : await resolveOrThrow(tx, "financialAccount", data.accountId),
          supersededByRowId:
            data.supersededByRowId === undefined
              ? undefined
              : data.supersededByRowId === null
                ? null
                : await resolveOrThrow(
                    tx,
                    "sourceTransactionRecord",
                    data.supersededByRowId,
                  ),
        },
        actor,
      );
      return readOutput({ entityId: id, shortcode: code });
    });
  },
});

export const sourceTransactionRecordRepository = defineRepository(
  "sourceTransactionRecord",
  {
    schemas: sourceTransactionRecordSchemaBindings,
    afterDelete: (ctx, ids) =>
      retireDeletedLegacyOwners(ctx.db, ids, ctx.actorContext),
    scaffold: sourceTransactionRecordScaffold,
    update: asActor(updateSource.read),
  },
);

export const transactionImportRepository = defineRepository(
  "transactionImport",
  {
    schemas: transactionImportSchemaBindings,
    scaffold: listScaffold("transactionImport", transactionImport, {
      readSchema: transactionImportRepositoryReadSchema,
      read: {
        media: true,
        search: transactionImportSearch,
        columns: {
          sourceLabel: externalSourceLabelSql(transactionImport.source),
          coverageLabel: sql<
            string | null
          >`CASE WHEN ${transactionImport.coverage} IS NULL THEN NULL ELSE jsonb_pretty(${transactionImport.coverage}::jsonb) END`,
        },
      },
    }),
  },
);
