import type { EntityId } from "@cubby/schemas/identifiers";
import type {
  ExpenseAttributionId,
  ExpenseId,
  FinancialTransactionId,
  LedgerPartyId,
  PurchaseId,
  SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import type { ContributionRole } from "@cubby/schemas/ledger-party";
import { contributionRole } from "@cubby/schemas/ledger-party-fields";
import { sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  baseTimestamps,
  namedFk,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";
import {
  expense,
  financialTransaction,
  ledgerParty,
  purchase,
  sourceTransactionRecord,
  transactionImport,
} from "~/server/generated/entity-table-definitions.gen";

import { externalSource } from "../external-identifier-tables";
import { sqlEnumList } from "../sql-enum";

export const financialTransactionAllocation = pgTable(
  "FinancialTransactionAllocation",
  {
    id: pkUuid(),
    transactionId: uuid("transactionId")
      .notNull()
      .$type<FinancialTransactionId>(),
    purchaseId: uuid("purchaseId").notNull().$type<PurchaseId>(),
    amountMinor: bigint("amountMinor", { mode: "bigint" }).notNull(),
    confirmsMerchant: boolean("confirmsMerchant")
      .notNull()
      .default(sql`false`),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.transactionId, financialTransaction.id),
    namedFk(table.purchaseId, purchase.id),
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
    id: pkUuid<ExpenseAttributionId>(),
    expenseId: uuid("expenseId").notNull().$type<ExpenseId>(),
    role: text("role").notNull().$type<ContributionRole>(),
    ledgerPartyId: uuid("ledgerPartyId").$type<LedgerPartyId>(),
    weight: bigint("weight", { mode: "number" }).notNull(),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.expenseId, expense.id),
    namedFk(table.ledgerPartyId, ledgerParty.id),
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

export const financialEvidenceAlias = pgTable(
  "FinancialEvidenceAlias",
  {
    id: pkUuid(),
    source: text("source").notNull(),
    kind: text("kind").notNull(),
    value: text("value").notNull(),
    observationId: uuid("observationId").$type<SourceTransactionRecordId>(),
    eventId: uuid("eventId").$type<SourceTransactionRecordId>(),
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
    namedFk(table.source, externalSource.slug).onUpdate("cascade"),
    namedFk(table.observationId, sourceTransactionRecord.id),
    namedFk(table.eventId, sourceTransactionRecord.id),
    namedFk(table.historicalTransactionId, financialTransaction.id),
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
    index("FinancialEvidenceAlias_event_idx").on(table.eventId),
    index("FinancialEvidenceAlias_historical_transaction_idx").on(
      table.historicalTransactionId,
    ),
    check(
      "FinancialEvidenceAlias_owner_check",
      sql`num_nonnulls(${table.observationId}, ${table.eventId}, ${table.historicalTransactionId}) >= 1`,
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
    namedFk(table.importId, transactionImport.id),
    namedFk(table.statementRowId, sourceTransactionRecord.id),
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
    id: pkUuid(),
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
