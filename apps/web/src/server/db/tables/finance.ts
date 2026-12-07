import type { EntityId } from "@cubby/schemas/identifiers";
import type {
  ExpenseAttributionId,
  ExpenseId,
  FinancialAccountId,
  FinancialTransactionId,
  LedgerPartyId,
  PurchaseId,
  SourceOccurrenceId,
  SourceTransactionRecordId,
  TransactionImportId,
} from "@cubby/schemas/identifiers";
import type { ContributionRole } from "@cubby/schemas/ledger-party";
import { contributionRole } from "@cubby/schemas/ledger-party-fields";
import {
  sourceTransactionRecordDisposition,
  sourceTransactionRecordDispositionReason,
} from "@cubby/schemas/source-transaction-record-fields";
import { sql, getTableName } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { externalSource } from "../external-identifier-tables";
import {
  expense,
  financialAccount,
  financialTransaction,
  ledgerParty,
  purchase,
  sourceOccurrence,
  sourceTransactionRecord,
  transactionImport,
} from "../generated/entity-table-definitions.gen";
import { sqlEnumConstant, sqlEnumList } from "../sql-enum";

export const financialTransactionAllocation = pgTable(
  "FinancialTransactionAllocation",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    transactionId: uuid("transactionId")
      .notNull()
      .$type<FinancialTransactionId>(),
    purchaseId: uuid("purchaseId").notNull().$type<PurchaseId>(),
    amountMinor: bigint("amountMinor", { mode: "bigint" }).notNull(),
    confirmsMerchant: boolean("confirmsMerchant")
      .notNull()
      .default(sql`false`),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deletedAt", { mode: "date" }),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "FinancialTransactionAllocation",
        "transactionId",
        getTableName(financialTransaction),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.transactionId],
      foreignColumns: [financialTransaction.id],
    }),
    foreignKey({
      name: [
        "FinancialTransactionAllocation",
        "purchaseId",
        getTableName(purchase),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.purchaseId],
      foreignColumns: [purchase.id],
    }),
    uniqueIndex("FinancialTransactionAllocation_transactionId_purchaseId_key")
      .on(table.transactionId, table.purchaseId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("FinancialTransactionAllocation_transactionId_idx").on(
      table.transactionId,
    ),
    index("FinancialTransactionAllocation_purchaseId_idx").on(table.purchaseId),
    check(
      "FinancialTransactionAllocation_amount_minor_range_check",
      sql`${table.amountMinor} <> 0 AND abs(${table.amountMinor}) <= 100000000000000`,
    ),
  ],
);

export const expenseAttribution = pgTable(
  "ExpenseAttribution",
  {
    id: uuid("id")
      .primaryKey()
      .$type<ExpenseAttributionId>()
      .default(sql`gen_random_uuid()`),
    expenseId: uuid("expenseId").notNull().$type<ExpenseId>(),
    role: text("role").notNull().$type<ContributionRole>(),
    ledgerPartyId: uuid("ledgerPartyId").$type<LedgerPartyId>(),
    weight: bigint("weight", { mode: "number" }).notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deletedAt", { mode: "date" }),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ExpenseAttribution",
        "expenseId",
        getTableName(expense),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.expenseId],
      foreignColumns: [expense.id],
    }),
    foreignKey({
      name: [
        "ExpenseAttribution",
        "ledgerPartyId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("ExpenseAttribution_expenseId_role_ledgerPartyId_key")
      .on(table.expenseId, table.role, table.ledgerPartyId)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.ledgerPartyId} IS NOT NULL`,
      ),
    uniqueIndex("ExpenseAttribution_expenseId_role_unattributed_key")
      .on(table.expenseId, table.role)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.ledgerPartyId} IS NULL`,
      ),
    index("ExpenseAttribution_expenseId_idx").on(table.expenseId),
    index("ExpenseAttribution_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "ExpenseAttribution_role_check",
      sql`${table.role} IN (${sqlEnumList(contributionRole)})`,
    ),
    check(
      "ExpenseAttribution_weight_check",
      sql`${table.weight} > 0 AND ${table.weight} <= 9007199254740991`,
    ),
  ],
);

export const sourceObservationAnnotation = pgTable(
  "SourceObservationAnnotation",
  {
    observationId: uuid("observationId")
      .primaryKey()
      .$type<SourceTransactionRecordId>(),
    accountId: uuid("accountId").$type<FinancialAccountId>(),
    disposition: text("disposition").notNull().default("open"),
    dispositionReason: text("dispositionReason"),
    dispositionNote: text("dispositionNote"),
    supersededByObservationId: uuid(
      "supersededByObservationId",
    ).$type<SourceTransactionRecordId>(),
    notes: text("notes"),
    current: boolean("current").notNull().default(true),
    withdrawnAt: timestamp("withdrawnAt", { mode: "date" }),
    withdrawalImportId: uuid("withdrawalImportId").$type<TransactionImportId>(),
    lastObservedAt: timestamp("lastObservedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "SourceObservationAnnotation",
        "observationId",
        getTableName(sourceTransactionRecord),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.observationId],
      foreignColumns: [sourceTransactionRecord.id],
    }),
    foreignKey({
      name: [
        "SourceObservationAnnotation",
        "accountId",
        getTableName(financialAccount),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.accountId],
      foreignColumns: [financialAccount.id],
    }),
    foreignKey({
      name: [
        "SourceObservationAnnotation",
        "supersededByObservationId",
        getTableName(sourceTransactionRecord),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.supersededByObservationId],
      foreignColumns: [sourceTransactionRecord.id],
    }),
    foreignKey({
      name: [
        "SourceObservationAnnotation",
        "withdrawalImportId",
        getTableName(transactionImport),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.withdrawalImportId],
      foreignColumns: [transactionImport.id],
    }),
    index("SourceObservationAnnotation_account_idx").on(table.accountId),
    index("SourceObservationAnnotation_superseded_idx").on(
      table.supersededByObservationId,
    ),
    index("SourceObservationAnnotation_withdrawal_idx").on(
      table.withdrawalImportId,
    ),
    check(
      "SourceObservationAnnotation_disposition_check",
      sql`(${table.disposition} = ${sqlEnumConstant(sourceTransactionRecordDisposition, "open")} AND ${table.dispositionReason} IS NULL AND ${table.dispositionNote} IS NULL) OR (${table.disposition} = ${sqlEnumConstant(sourceTransactionRecordDisposition, "ignored")} AND ${table.dispositionReason} IN (${sqlEnumList(sourceTransactionRecordDispositionReason)}) AND ${table.dispositionNote} IS NOT NULL)`,
    ),
  ],
);

export const financialEvidenceAlias = pgTable(
  "FinancialEvidenceAlias",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    source: text("source").notNull(),
    kind: text("kind").notNull(),
    value: text("value").notNull(),
    observationId: uuid("observationId").$type<SourceTransactionRecordId>(),
    occurrenceId: uuid("occurrenceId").$type<SourceOccurrenceId>(),
    historicalTransactionId: uuid(
      "historicalTransactionId",
    ).$type<FinancialTransactionId>(),
    provenanceKey: text("provenanceKey").notNull(),
    provenance: jsonb("provenance").notNull(),
    scopeEvidence: jsonb("scopeEvidence").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    deletedAt: timestamp("deletedAt", { mode: "date" }),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "FinancialEvidenceAlias",
        "source",
        getTableName(externalSource),
        "slug",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.source],
      foreignColumns: [externalSource.slug],
    }).onUpdate("cascade"),
    foreignKey({
      name: [
        "FinancialEvidenceAlias",
        "observationId",
        getTableName(sourceTransactionRecord),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.observationId],
      foreignColumns: [sourceTransactionRecord.id],
    }),
    foreignKey({
      name: [
        "FinancialEvidenceAlias",
        "occurrenceId",
        getTableName(sourceOccurrence),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.occurrenceId],
      foreignColumns: [sourceOccurrence.id],
    }),
    foreignKey({
      name: [
        "FinancialEvidenceAlias",
        "historicalTransactionId",
        getTableName(financialTransaction),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.historicalTransactionId],
      foreignColumns: [financialTransaction.id],
    }),
    uniqueIndex("FinancialEvidenceAlias_provenance_key").on(
      table.provenanceKey,
    ),
    uniqueIndex("FinancialEvidenceAlias_live_manual_reference_key")
      .on(table.source, table.value)
      .where(
        sql`${table.kind} = 'transaction_ref' AND ${table.deletedAt} IS NULL AND ${table.provenance}->>'kind' = 'explicit_transaction_reference'`,
      ),
    index("FinancialEvidenceAlias_lookup_idx").on(table.source, table.value),
    index("FinancialEvidenceAlias_observation_idx").on(table.observationId),
    uniqueIndex("FinancialEvidenceAlias_observation_kind_key")
      .on(table.observationId, table.kind)
      .where(
        sql`${table.kind} IN ('externalId', 'legacyExternalId', 'legacyReference', 'chargeKey')`,
      ),
    index("FinancialEvidenceAlias_occurrence_idx").on(table.occurrenceId),
    index("FinancialEvidenceAlias_historical_transaction_idx").on(
      table.historicalTransactionId,
    ),
  ],
);

export const transactionImportRecord = pgTable(
  "TransactionImportRecord",
  {
    importId: uuid("importId").notNull().$type<EntityId<"transactionImport">>(),
    statementRowId: uuid("statementRowId")
      .notNull()
      .$type<EntityId<"sourceTransactionRecord">>(),
    rowPosition: integer("rowPosition"),
    requestFingerprint: text("requestFingerprint"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "TransactionImportRecord",
        "importId",
        getTableName(transactionImport),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.importId],
      foreignColumns: [transactionImport.id],
    }),
    foreignKey({
      name: [
        "TransactionImportRecord",
        "statementRowId",
        getTableName(sourceTransactionRecord),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.statementRowId],
      foreignColumns: [sourceTransactionRecord.id],
    }),
    uniqueIndex("TransactionImportRecord_import_row_key").on(
      table.importId,
      table.statementRowId,
    ),
    index("TransactionImportRecord_row_idx").on(table.statementRowId),
    uniqueIndex("TransactionImportRecord_position_key")
      .on(table.importId, table.rowPosition)
      .where(sql`${table.rowPosition} IS NOT NULL`),
    check(
      "TransactionImportRecord_position_check",
      sql`${table.rowPosition} IS NULL OR ${table.rowPosition} > 0`,
    ),
  ],
);

/**
 * One daily reference FX rate: `rate` quote units per one base unit on
 * `rateDate` (YYYY-MM-DD), from `source`. Estimates for foreign-currency
 * purchases read it; settled amounts come from the posted charge instead.
 */
export const exchangeRate = pgTable(
  "ExchangeRate",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    rateDate: text("rateDate").notNull(),
    baseCurrency: text("baseCurrency").notNull(),
    quoteCurrency: text("quoteCurrency").notNull(),
    rate: doublePrecision("rate").notNull(),
    source: text("source").notNull(),
    fetchedAt: timestamp("fetchedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("ExchangeRate_date_pair_key").on(
      table.rateDate,
      table.baseCurrency,
      table.quoteCurrency,
    ),
    index("ExchangeRate_pair_date_idx").on(
      table.baseCurrency,
      table.quoteCurrency,
      table.rateDate,
    ),
    check(
      "ExchangeRate_currency_check",
      sql`${table.baseCurrency} ~ '^[A-Z]{3}$' AND ${table.quoteCurrency} ~ '^[A-Z]{3}$' AND ${table.baseCurrency} <> ${table.quoteCurrency}`,
    ),
    check(
      "ExchangeRate_rate_check",
      sql`${table.rate} > 0 AND ${table.rate} < 1000000`,
    ),
  ],
);
