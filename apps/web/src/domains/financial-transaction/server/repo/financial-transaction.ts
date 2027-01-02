import type { ActorContext } from "@cubby/schemas/context";
import { financialTransactionRawOut as rawFinancialTransactionOut } from "@cubby/schemas/entity-contracts/financialTransaction";
import type {
  FinancialTransactionCreateInput,
  FinancialTransactionSourceOptionsOut,
  FinancialTransactionUpdateData,
  PurchasePaymentStateOut,
} from "@cubby/schemas/financial-transaction";
import {
  financialTransactionAllocationIntegrity,
  financialTransactionKind,
  financialTransactionSettlementViolation,
  mergeFinancialTransactionsInput,
  mergeFinancialTransactionsOut,
} from "@cubby/schemas/financial-transaction";
import {
  descriptorProcessors,
  financialTransactionStatus,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction-fields";
import {
  type FinancialTransactionId,
  type FinancialTransactionShortcode,
  parseShortcodeFor,
  type PurchaseId,
  type PurchaseShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { and, getTableColumns, inArray, isNotNull, sql } from "drizzle-orm";
import { countBy, sortBy, uniq } from "es-toolkit";
import { z } from "zod";

import {
  emptySpendingCategorySummary,
  loadTransactionSpendingCategorySummaries,
} from "~/domains/expense/server/repo/expense-category-summary";
import { describeLikelyPurchaserBasis } from "~/domains/financial-transaction/server/policy/likely-purchaser";
import {
  createBankTransactions,
  updateBankTransactions,
} from "~/domains/financial-transaction/server/repo/bank-mutations";
import { allocationIntegrityDefectSql } from "~/domains/financial-transaction/server/repo/financial-allocation-integrity";
import { lockFinancialEvidenceKeys } from "~/domains/financial-transaction/server/repo/financial-evidence";
import { financialTransactionItemizationSql } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import {
  acceptFreshFinancialSources,
  assertFinancialSourceRefsAvailableFor,
  financialSourceRefsFor,
  financialSourceReferenceRows,
  lockFreshFinancialSources,
  refuseFinancialSource,
  replaceFinancialSourceRefsFor,
  lockFinancialSourceOccurrences,
} from "~/domains/financial-transaction/server/repo/financial-source-evidence";
import {
  type AllocationInput,
  type AllocationSnapshot,
  allocationChangeAudits,
  allocationConfirmsMerchant,
  applyAllocationChanges,
  assertAllocationSetValid,
  assertPurchasesLive,
  countLiveAllocations,
  readAllocations,
  refuseNewSettlementConflicts,
  resolveAllocationInputs,
  writeAllocationSets,
} from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  mergeFinancialTransactionsCore,
  previewFinancialTransactionMergeBlockers,
} from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import { financialTransactionSearch } from "~/domains/financial-transaction/server/repo/search-read-financial-transaction";
import { refuseSettlementConflictsFor } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import type { FinancialTransactionDollars } from "~/domains/financial-transaction/server/repo/transaction-money";
import { transactionDollars } from "~/domains/financial-transaction/server/repo/transaction-money";
import { snapForeignPurchasesFxAfterCommit } from "~/domains/fx/server/repo/fx-snap";
import { recordPartyField } from "~/domains/ledger-party/server/repo/record-party";
import {
  financialTransactionCoverageSql,
  financialTransactionRequiresBookingSql,
  financialTransactionEvidenceFieldResolutionsSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { evidenceAuditEntries } from "~/domains/transaction-import/server/repo/intake-audit";
import { enrichFinancialTransactionVendorRead } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import {
  financialTransactionRepositoryReadSchema,
  financialTransactionSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.financialTransaction.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { sourceTransactionSettlements } from "~/server/db/computed/source-transaction-settlement-sql";
import { trimTextSql } from "~/server/db/computed/text-whitespace";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  getDb,
  isTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer, quotedTable } from "~/server/db/helpers/related";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import {
  financialAllocationItems,
  possibleVendorLabel,
  sourceRefsLabel,
} from "~/server/entity-kernel/repo/detail-display-labels";
import {
  readMutationById,
  asActor,
  createEntityReader,
  defineMutationWriter,
  type MutationReceipt,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { WriteLayer } from "~/server/entity-kernel/repo/write-layer";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  resolveAllOrThrow,
  resolveLiveShortcode,
  resolveLiveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import {
  EMPTY_LIKELY_PURCHASER_BASIS,
  likelyPurchaserCertaintyDerivedSql,
  likelyPurchaserIdDerivedSql,
  loadFinancialTransactionLikelyPurchasers,
} from "./likely-purchaser";
import { moneyPatchSql, rethrowMoneyRefusal } from "./money-patches";
import { refreshPaidPurchases } from "./spending-predictions";
import {
  financialTransactionAccountOwnerSetSql,
  financialTransactionAccountOwnerSql,
  unmatchedPurchaseChargeSql,
} from "./unmatched-purchase-charge-sql";

const accountName = sql<string | null>`(
  SELECT fa.name FROM "FinancialAccount" fa
  WHERE fa.id = "FinancialTransaction"."accountId" AND ${notDeleted("fa")}
)`;

// Mirrors `parseBankDescriptor`: the same POSIX patterns, first match wins.
const descriptorProcessorSql = sql`CASE ${sql.join(
  descriptorProcessors.map(
    (processor) =>
      sql`WHEN ${financialTransaction.rawDescription} ~* ${processor.pattern} THEN ${processor.value}::text`,
  ),
  sql` `,
)} END`;

// Partial bindings retain field validators; full reads retain settlement refinements.
const transactionFields = z.object(rawFinancialTransactionOut.shape);

const effectiveDate = sql`coalesce(${outer(financialTransaction.postedDate)}, ${outer(financialTransaction.transactionDate)})`;

// A split settlement has no single purchaseId. Use the list's live-allocation
// predicate so it disappears from unmatched spending on the first link.
export async function readUnmatchedSpending(
  db: Database,
  from: string,
  to: string,
) {
  const [summary] = await getDb(db)
    .select({
      count: sql<number>`count(*)::int`,
      netCents:
        sql<number>`coalesce(sum(${financialTransaction.amount}), 0)`.mapWith(
          Number,
        ),
    })
    .from(financialTransaction)
    .where(
      and(
        notDeleted(financialTransaction),
        financialTransactionScaffold.where({
          status: ["posted"],
          purchasePresenceFilter: "none",
        }),
        financialTransactionRequiresBookingSql("FinancialTransaction"),
        sql`${effectiveDate} BETWEEN ${from} AND ${to}`,
      ),
    );
  return summary;
}

export const financialTransactionScaffold = listScaffold(
  "financialTransaction",
  financialTransaction,
  {
    readSchema: financialTransactionRepositoryReadSchema,
    rows: {
      settlementRefs: sql`SELECT owner,source,"externalId" FROM ${financialSourceReferenceRows} reference`,
      acceptedSourceRecords: sql`SELECT "transaction" AS "owner", "record" FROM (${sourceTransactionSettlements}) accepted`,
    },
    derived: {
      // An unnamed merchant leads a descending list.
      merchant: { sql: sql`${financialTransaction.merchant}`, nulls: "high" },
      merchantExact: sql`NULLIF(${trimTextSql(financialTransaction.merchant)}, '')`,
      effectiveDate,
      cardholderId: recordPartyField(
        "financialTransaction",
        sql`${financialTransaction.id}`,
      ),
      likelyPurchaserId: likelyPurchaserIdDerivedSql,
      likelyPurchaserCertainty: likelyPurchaserCertaintyDerivedSql,
      accountOwnerId: {
        value: financialTransactionAccountOwnerSql("FinancialTransaction"),
        set: financialTransactionAccountOwnerSetSql,
      },
      unmatchedPurchaseCharge: unmatchedPurchaseChargeSql(
        "FinancialTransaction",
      ),
      itemization: sql`${financialTransactionItemizationSql('"FinancialTransaction"."id"')}`,
      // Live: an integrity defect must surface without waiting for a quality refresh.
      allocationIntegrity: sql`CASE WHEN ${allocationIntegrityDefectSql(quotedTable(financialTransaction))} THEN ${financialTransactionAllocationIntegrity.enum.defect}::text END`,
      descriptorProcessor: descriptorProcessorSql,
    },
    read: {
      search: financialTransactionSearch,
      // Keys outside the read schema are helper columns the bindings read.
      columns: {
        // `merchant`/`rawDescription` are both nullable statement fields;
        // `kind` is the last resort so an imported row with neither still
        // gets a non-blank identity.
        displayName: sql<string>`COALESCE(
          NULLIF(${trimTextSql(outer(financialTransaction.merchant))}, ''),
          NULLIF(${trimTextSql(outer(financialTransaction.rawDescription))}, ''),
          upper(left(${outer(financialTransaction.kind)}::text, 1)) || replace(substr(${outer(financialTransaction.kind)}::text, 2), '_', ' ')
        )`,
        effectiveDate: sql<string | null>`(${effectiveDate})::text`,
        spendingCategoryName: sql<
          string | null
        >`(SELECT name FROM "SpendingCategory" WHERE id = "FinancialTransaction"."spendingCategoryId" AND ${notDeleted("SpendingCategory")})`,
        fieldResolutions: financialTransactionEvidenceFieldResolutionsSql(
          "FinancialTransaction",
        ),
        accountName,
        coverageSummary: financialTransactionCoverageSql(
          "FinancialTransaction",
        ),
        ledgerTransferShortcode: sql<
          string | null
        >`(SELECT shortcode FROM "LedgerTransfer" WHERE id = "FinancialTransaction"."ledgerTransferId")`,
        spendingCategoryShortcode: sql<
          string | null
        >`(SELECT shortcode FROM "SpendingCategory" WHERE id = "FinancialTransaction"."spendingCategoryId" AND ${notDeleted("SpendingCategory")})`,
        merchantVendorShortcode: sql<
          string | null
        >`(SELECT shortcode FROM "Vendor" WHERE id = "FinancialTransaction"."merchantVendorId")`,
        merchantVendorName: sql<
          string | null
        >`(SELECT name FROM "Vendor" WHERE id = "FinancialTransaction"."merchantVendorId")`,
        accountShortcode: sql<string>`(SELECT fa.shortcode FROM "FinancialAccount" fa WHERE fa.id = "FinancialTransaction"."accountId")`,
        // Derived mirror, also the write receipt's value: the sole live
        // Purchase this transaction settles, NULL for none or several.
        purchaseId: sql<
          string | null
        >`(SELECT CASE WHEN count(*) = 1 THEN min(link.shortcode) END FROM (
          SELECT purchase.shortcode FROM "FinancialTransactionAllocation" allocation
          JOIN "Purchase" purchase ON purchase.id = allocation."purchaseId" AND ${notDeleted("purchase")}
          WHERE allocation."transactionId" = "FinancialTransaction"."id" AND ${notDeleted("allocation")}
          LIMIT 2
        ) link)`,
        // Live-allocation presence matching the `purchase` relation filter:
        // true for single or split live allocations, false when only deleted
        // Purchases remain in historical allocations.
        purchasePresence: sql<boolean>`EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" allocation
          JOIN "Purchase" purchase ON purchase.id = allocation."purchaseId" AND ${notDeleted("purchase")}
          WHERE allocation."transactionId" = "FinancialTransaction"."id" AND ${notDeleted("allocation")}
        )`,
        // The settlement history keeps codes for soft-deleted Purchases.
        // Order by shortcode so plan changes cannot reorder the public rows.
        allocationRows: sql<
          {
            purchaseId: string;
            amount: number;
            confirmsMerchant: boolean;
            vendorName: string | null;
            displayLabel: string | null;
            orderId: string | null;
            date: string | null;
          }[]
        >`COALESCE((
          SELECT jsonb_agg(jsonb_build_object('purchaseId', ap.shortcode, 'amount', (${minorToDollarsSql(sql`aa."amountMinor"`, "numeric")}), 'confirmsMerchant', aa."confirmsMerchant", 'vendorName', av."name", 'displayLabel', ap."displayLabel", 'orderId', ap."orderId", 'date', ap."date"::date::text) ORDER BY ap.shortcode)
          FROM "FinancialTransactionAllocation" aa
          JOIN "Purchase" ap ON ap."id" = aa."purchaseId"
          LEFT JOIN "Vendor" av ON av."id" = ap."vendorId"
          WHERE aa."transactionId" = "FinancialTransaction"."id" AND ${notDeleted("aa")}
        ), '[]'::jsonb)`,
      },
      bindings: (bind) => {
        const helper = z.object({
          coverageSummary: rawFinancialTransactionOut.shape.coverage,
          ledgerTransferShortcode: z.string().nullable(),
          merchantVendorShortcode: z.string().nullable(),
          spendingCategoryShortcode: z.string().nullable(),
          accountShortcode: z.string(),
          allocationRows: z.array(
            z.object({
              purchaseId: z.string(),
              amount: z.coerce.number(),
              confirmsMerchant: z.boolean(),
              vendorName: z.string().nullable(),
              displayLabel: z.string().nullable(),
              orderId: z.string().nullable(),
              date: z.string().nullable(),
            }),
          ),
        });
        const refs = bind.batch(({ db, rows }) =>
          financialSourceRefsFor(
            db,
            rows.map((row) => row.id),
          ),
        );
        const categories = bind.batch(({ db, rows }) =>
          loadTransactionSpendingCategorySummaries(
            db,
            rows.map((row) => row.id),
          ),
        );
        const likelyPurchasers = bind.batch(({ db, rows }) =>
          loadFinancialTransactionLikelyPurchasers(
            db,
            rows.map((row) => row.id),
          ),
        );
        const inferences = bind.batch(async ({ db, rows }) => {
          const enriched = await enrichFinancialTransactionVendorRead(
            db,
            rows.map((row) => {
              const values = helper.parse(row);
              return {
                id: parseShortcodeFor("financialTransaction", row.shortcode),
                kind: financialTransactionKind.parse(row.kind),
                status: rawFinancialTransactionOut.shape.status.parse(
                  row.status,
                ),
                // Generic entity reads already decode storage money.
                amount: rawFinancialTransactionOut.shape.amount.parse(
                  row.amount,
                ),
                merchant: row.merchant,
                allocations: values.allocationRows,
                ledgerTransferId: values.ledgerTransferShortcode,
              };
            }),
          );
          return new Map(
            rows.map((row, index) => [
              row.id,
              enriched[index]?.vendorInference,
            ]),
          );
        });
        return [
          bind(
            transactionFields.pick({
              coverage: true,
              bookingCoverage: true,
              documentCoverage: true,
              itemizationCoverage: true,
              productsCoverage: true,
            }),
            (row) => {
              const coverage = helper.parse(row).coverageSummary;
              return {
                coverage,
                bookingCoverage: coverage.booking,
                documentCoverage: coverage.document,
                itemizationCoverage: coverage.itemization,
                productsCoverage: coverage.products,
              };
            },
          ),
          bind(transactionFields.pick({ spendingCategoryId: true }), (row) => {
            const code = helper.parse(row).spendingCategoryShortcode;
            return {
              spendingCategoryId: code
                ? parseShortcodeFor("spendingCategory", code)
                : null,
            };
          }),
          bind(transactionFields.pick({ merchantVendorId: true }), (row) => {
            const code = helper.parse(row).merchantVendorShortcode;
            return {
              merchantVendorId: code ? parseShortcodeFor("vendor", code) : null,
            };
          }),
          bind(transactionFields.pick({ accountId: true }), (row) => ({
            accountId: parseShortcodeFor(
              "financialAccount",
              helper.parse(row).accountShortcode,
            ),
          })),
          refs.fields(
            transactionFields.pick({ sourceRefs: true, sourceRefsLabel: true }),
            (row, loaded) => {
              const sourceRefs = loaded.get(row.id) ?? [];
              return {
                sourceRefs,
                sourceRefsLabel: sourceRefsLabel(sourceRefs),
              };
            },
          ),
          bind(
            transactionFields.pick({
              allocations: true,
              allocationItems: true,
              ledgerTransferId: true,
            }),
            (row) => {
              const values = helper.parse(row);
              const allocations = values.allocationRows.map((value) => ({
                purchaseId: parseShortcodeFor("purchase", value.purchaseId),
                amount: value.amount,
                confirmsMerchant: value.confirmsMerchant,
              }));
              return {
                allocations,
                allocationItems: financialAllocationItems(
                  values.allocationRows,
                ),
                ledgerTransferId: values.ledgerTransferShortcode
                  ? parseShortcodeFor(
                      "ledgerTransfer",
                      values.ledgerTransferShortcode,
                    )
                  : null,
              };
            },
          ),
          categories.fields(
            transactionFields.pick({ spendingCategorySummary: true }),
            (row, loaded) => ({
              spendingCategorySummary:
                loaded.get(row.id) ?? emptySpendingCategorySummary(),
            }),
          ),
          inferences.fields(
            transactionFields.pick({
              vendorInference: true,
              possibleVendorLabel: true,
            }),
            (row, loaded) => {
              const vendorInference = loaded.get(row.id);
              if (vendorInference === undefined)
                throw new Error(
                  "Financial transaction vendor inference was not loaded",
                );
              return {
                vendorInference,
                possibleVendorLabel: possibleVendorLabel(vendorInference),
              };
            },
          ),
          likelyPurchasers.fields(
            transactionFields.pick({
              likelyPurchaserId: true,
              likelyPurchaserCertainty: true,
              likelyPurchaserBasis: true,
              likelyPurchaserLabel: true,
            }),
            (row, loaded) => {
              const resolved = loaded.get(row.id);
              const basis =
                resolved?.likelyPurchaserBasis ?? EMPTY_LIKELY_PURCHASER_BASIS;
              return {
                likelyPurchaserId: resolved?.likelyPurchaserId ?? null,
                likelyPurchaserCertainty:
                  resolved?.likelyPurchaserCertainty ?? null,
                likelyPurchaserBasis: basis,
                likelyPurchaserLabel: describeLikelyPurchaserBasis(basis),
              };
            },
          ),
        ];
      },
    },
  },
);

const financialTransactionReader = createEntityReader({
  entity: "financialTransaction",
  scaffold: financialTransactionScaffold,
  output: rawFinancialTransactionOut,
});

const getFinancialTransactionByID = financialTransactionReader.getByID;

export const createFinancialTransaction = defineMutationWriter({
  entity: "financialTransaction",
  read: async (
    receipt: MutationReceipt<"financialTransaction">,
    db: Database,
    _data: FinancialTransactionCreateInput,
    _actor: ActorContext,
  ) => readMutationById(getFinancialTransactionByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: FinancialTransactionCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      const [created] = await createFinancialTransactions(tx, [data], actor);
      if (!data.sourceRefs.length) await refuseRepeatedPayment(tx, created!);
      return created!;
    });
    return readOutput({ entityId: id });
  },
});

/**
 * Two open forms can save one payment twice. The money lock that the create
 * took makes the second save see the first.
 */
async function refuseRepeatedPayment(
  tx: DrizzleTransaction,
  id: FinancialTransactionId,
) {
  const { rows } = await tx.execute<{ shortcode: string }>(sql`
    SELECT other.shortcode FROM "FinancialTransaction" saved
    JOIN "FinancialTransactionAllocation" own ON own."transactionId" = saved.id
      AND ${notDeleted("own")}
    JOIN "FinancialTransactionAllocation" same ON same."purchaseId" = own."purchaseId"
      AND same."amountMinor" = own."amountMinor" AND ${notDeleted("same")}
    JOIN "FinancialTransaction" other ON other.id = same."transactionId"
      AND other.id <> saved.id AND ${notDeleted("other")}
      AND other.status NOT IN (${financialTransactionStatus.enum.void}, ${financialTransactionStatus.enum.expected})
    WHERE saved.id = ${id}
      AND (other."accountId", other.kind, other."transactionDate", other."postedDate",
        other.merchant, other."rawDescription", other.notes, other."amountMinor")
      IS NOT DISTINCT FROM (saved."accountId", saved.kind, saved."transactionDate", saved."postedDate",
        saved.merchant, saved."rawDescription", saved.notes, saved."amountMinor")
    LIMIT 1`);
  if (rows[0])
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `This Purchase already has this payment (${rows[0].shortcode}). If it was paid twice, say so in the notes.`,
    );
}

/**
 * Resolve named merchant Vendors in input order. The row lock keeps a
 * concurrent Vendor delete from passing its incoming-edge check first.
 */
const resolveMerchantVendors = async (
  tx: DrizzleTransaction,
  codes: readonly FinancialTransactionUpdateData["merchantVendorId"][],
): Promise<(VendorId | null | undefined)[]> => {
  const ids = await resolveAllOrThrow(
    tx,
    "vendor",
    codes.flatMap((code) => (code == null ? [] : [code])),
  );
  if (ids.length) {
    const live = await tx
      .select({ id: vendor.id })
      .from(vendor)
      .where(and(inArray(vendor.id, uniq(ids)), notDeleted(vendor)))
      .orderBy(vendor.id)
      .for("share");
    if (live.length !== new Set(ids).size)
      throw createAppError("VENDOR_NOT_FOUND", "The merchant vendor is gone.");
  }
  let next = 0;
  return codes.map((code) => (code == null ? code : ids[next++]!));
};

/**
 * Snapshot a Purchase's payment-relevant state (the Purchase row, its live
 * Expenses, and its live FinancialTransactionAllocations + linked transactions)
 * and derive a deterministic revision token. Any change to the Purchase's order
 * fields, expenses, or linked payments produces a different revision.
 */
async function readPurchasePaymentSnapshots(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
  options: { lock?: boolean } = {},
): Promise<Map<PurchaseId, PurchasePaymentStateOut>> {
  const uniqueIds = uniq([...purchaseIds]).toSorted();
  if (!uniqueIds.length) return new Map();
  const client = isTransaction(db) ? db : getDb(db);
  const { rows } = await client.execute<{
    id: PurchaseId;
    shortcode: string;
    date: string | null;
    statedTotalMinor: string | number | null;
    expenseCount: number;
    expenseTotalMinor: string | number;
    paymentCount: number;
    paymentTotalMinor: string | number;
    snapshot: unknown;
  }>(sql`
    SELECT
      p.id,
      p.shortcode,
      p.date::text AS date,
      p."statedTotalMinor",
      coalesce((
        SELECT count(*)::int FROM "Expense" e
        WHERE e."purchaseId" = p.id AND ${notDeleted("e")}
      ), 0) AS "expenseCount",
      coalesce((
        SELECT sum(coalesce(e."costMinor", 0))::bigint FROM "Expense" e
        WHERE e."purchaseId" = p.id AND ${notDeleted("e")}
      ), 0) AS "expenseTotalMinor",
      coalesce((
        SELECT count(*)::int
        FROM "FinancialTransactionAllocation" a
        JOIN "FinancialTransaction" ft ON ft.id = a."transactionId" AND ${notDeleted("ft")}
        WHERE a."purchaseId" = p.id AND ${notDeleted("a")}
          AND ft.status <> ${financialTransactionStatus.enum.void}
      ), 0) AS "paymentCount",
      coalesce((
        SELECT sum(a."amountMinor")::bigint
        FROM "FinancialTransactionAllocation" a
        JOIN "FinancialTransaction" ft ON ft.id = a."transactionId" AND ${notDeleted("ft")}
        WHERE a."purchaseId" = p.id AND ${notDeleted("a")}
          AND ft.status <> ${financialTransactionStatus.enum.void}
      ), 0) AS "paymentTotalMinor",
      jsonb_build_object(
        'purchase', to_jsonb(p),
        'expenses', coalesce((
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', e.id,
              'updatedAt', e."updatedAt",
              'costMinor', e."costMinor",
              'name', e.name,
              'date', e.date,
              'future', e.future,
              'lineKind', e."lineKind",
              'lineBasis', e."lineBasis",
              'economicRole', e."economicRole",
              'projectId', e."projectId",
              'productId', e."productId"
            )
            ORDER BY e.id
          )
          FROM "Expense" e
          WHERE e."purchaseId" = p.id AND ${notDeleted("e")}
        ), '[]'::jsonb),
        'allocations', coalesce((
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', a.id,
              'transactionId', a."transactionId",
              'amountMinor', a."amountMinor",
              'confirmsMerchant', a."confirmsMerchant",
              'updatedAt', a."updatedAt",
              'transaction', jsonb_build_object(
                'accountId', ft."accountId",
                'kind', ft.kind,
                'status', ft.status,
                'amountMinor', ft."amountMinor",
                'transactionDate', ft."transactionDate",
                'postedDate', ft."postedDate",
                'merchant', ft.merchant,
                'rawDescription', ft."rawDescription",
                'notes', ft.notes,
                'updatedAt', ft."updatedAt"
              )
            )
            ORDER BY a.id
          )
          FROM "FinancialTransactionAllocation" a
          JOIN "FinancialTransaction" ft ON ft.id = a."transactionId" AND ${notDeleted("ft")}
          WHERE a."purchaseId" = p.id AND ${notDeleted("a")}
        ), '[]'::jsonb)
      ) AS snapshot
    FROM "Purchase" p
    WHERE p.id = ANY(${uuidArrayParam(uniqueIds)}) AND ${notDeleted("p")}
    ORDER BY p.id
    ${options.lock ? sql`FOR SHARE OF p` : sql.empty()}
  `);
  return new Map(
    await Promise.all(
      rows.map(async (row) => {
        const revision = `1.${await sha256CanonicalJson(jsonSnapshot.parse(row.snapshot))}`;
        return [
          row.id,
          {
            purchaseId: parseShortcodeFor("purchase", row.shortcode),
            revision,
            date: row.date,
            statedTotal:
              row.statedTotalMinor === null
                ? null
                : minorToMoney(BigInt(row.statedTotalMinor)),
            expenseCount: Number(row.expenseCount),
            expenseTotal: minorToMoney(BigInt(row.expenseTotalMinor)),
            paymentCount: Number(row.paymentCount),
            paymentTotal: minorToMoney(BigInt(row.paymentTotalMinor)),
          } satisfies PurchasePaymentStateOut,
        ] as const;
      }),
    ),
  );
}

/** Read a Purchase's current payment-state revision and summary for a payment form. */
export async function readPurchasePaymentState(
  db: Database,
  purchaseCode: PurchaseShortcode,
): Promise<PurchasePaymentStateOut> {
  const purchaseId = await resolveLiveShortcode(db, purchaseCode, "purchase");
  if (!purchaseId)
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      "This Purchase is no longer available.",
    );
  const snapshots = await readPurchasePaymentSnapshots(db, [purchaseId]);
  const state = snapshots.get(purchaseId);
  if (!state)
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      "This Purchase is no longer available.",
    );
  return state;
}

/**
 * Under the exclusive money lock and Purchase row share locks, verify that
 * every Purchase whose opening revision the caller supplied is still live and
 * unchanged since the form opened.
 */
async function assertExpectedPurchaseRevisions(
  tx: DrizzleTransaction,
  inputs: readonly FinancialTransactionCreateInput[],
): Promise<void> {
  const guarded = inputs.flatMap((data) => {
    if (data.expectedPurchaseRevision === undefined) return [];
    const purchaseCode =
      data.purchaseId ??
      (data.allocations.length === 1 ? data.allocations[0]!.purchaseId : null);
    if (!purchaseCode)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "expectedPurchaseRevision requires a single linked Purchase.",
      );
    return [{ purchaseCode, expectedRevision: data.expectedPurchaseRevision }];
  });
  if (!guarded.length) return;
  await acquireMoneyLock(tx);
  const liveByCode = await resolveLiveShortcodes(
    tx,
    guarded.map(({ purchaseCode }) => purchaseCode),
    "purchase",
  );
  const purchaseIds = guarded.map(({ purchaseCode }) => {
    const id = liveByCode.get(purchaseCode);
    if (!id)
      throw createAppError(
        "RECORD_EDIT_STALE",
        "This Purchase changed or is no longer available since the form opened. Reload the Purchase before saving.",
      );
    return id;
  });
  const currentById = await readPurchasePaymentSnapshots(tx, purchaseIds, {
    lock: true,
  });
  for (const [index, entry] of guarded.entries()) {
    const current = currentById.get(purchaseIds[index]!);
    if (!current || current.revision !== entry.expectedRevision) {
      throw createAppError(
        "RECORD_EDIT_STALE",
        "This Purchase changed since the form opened. Reload the Purchase before saving.",
      );
    }
  }
}

/**
 * The create path for one or many transactions: one account resolution, one
 * locked occurrence proof, one identity insert, one acceptance statement and
 * one audit insert. Named allocations follow as one set. Rows are created and
 * returned in input order.
 */
export async function createFinancialTransactions(
  tx: DrizzleTransaction,
  inputs: readonly FinancialTransactionCreateInput[],
  actor: ActorContext,
): Promise<FinancialTransactionId[]> {
  if (!inputs.length) return [];
  const accountIds = await resolveAllOrThrow(
    tx,
    "financialAccount",
    inputs.map((data) => data.accountId),
  );
  await assertExpectedPurchaseRevisions(tx, inputs);
  const created = await createFinancialTransactionRows(
    tx,
    inputs.map((data, index) => ({ data, accountId: accountIds[index]! })),
    actor,
  );
  const merchantVendors = await resolveMerchantVendors(
    tx,
    inputs.map((data) => data.merchantVendorId),
  );
  // Fresh evidence can land on an existing transaction; its own link stays.
  const identified = created.flatMap((row, index) => {
    const merchantVendorId = merchantVendors[index];
    return merchantVendorId && row.merchantVendorId === null
      ? [{ id: row.id, merchantVendorId }]
      : [];
  });
  if (identified.length) {
    await tx.execute(
      moneyPatchSql(
        financialTransaction,
        identified.map(({ id, merchantVendorId }) => ({
          id,
          values: { merchantVendorId },
        })),
      ),
    );
    await logAuditEntries(
      tx,
      actor,
      identified.map(({ id, merchantVendorId }) => ({
        entityKind: "financialTransaction" as const,
        entityId: id,
        action: "update" as const,
        changes: { merchantVendorId: { from: null, to: merchantVendorId } },
      })),
    );
  }
  const named = await resolveAllocationInputs(
    tx,
    inputs.flatMap((data) =>
      data.allocations.length > 0
        ? data.allocations
        : data.purchaseId
          ? [{ purchaseId: data.purchaseId, amount: data.amount }]
          : [],
    ),
  );
  if (named.length) {
    // `purchaseId` is sugar for one allocation of the full amount; the zod
    // refinement has already rejected a purchaseId/allocations pair that
    // disagrees, so either source can be taken verbatim here.
    let offset = 0;
    const sets = inputs.flatMap((data, index) => {
      const count =
        data.allocations.length > 0
          ? data.allocations.length
          : data.purchaseId
            ? 1
            : 0;
      const next = named.slice(offset, (offset += count));
      return count ? [{ transactionId: created[index]!.id, data, next }] : [];
    });
    await assertPurchasesLive(
      tx,
      sets.flatMap(({ next }) => next.map((row) => row.purchaseId)),
    );
    for (const { data, next } of sets)
      assertAllocationSetValid({
        transactionAmount: data.amount,
        kind: data.kind,
        next,
      });
    await refuseSettlementConflictsFor(
      tx,
      sets.map(({ transactionId, next }) => ({
        transactionId,
        purchaseIds: next.map((row) => row.purchaseId),
      })),
    );
    await writeAllocationSets(tx, sets, new Map(), actor);
    const { affectedPurchaseIds } = await applyAllocationChanges(tx, {
      transactionIds: sets.map(({ transactionId }) => transactionId),
      before: new Map(),
      actor,
    });
    await snapForeignPurchasesFxAfterCommit(tx, affectedPurchaseIds);
  }
  return created.map((row) => row.id);
}

/**
 * Insert fresh transactions on resolved accounts and accept their sources:
 * the occurrence proof and row locks precede the insert, acceptance and the
 * create and evidence audits follow it. Returns the stored rows in input order.
 */
export async function createFinancialTransactionRows(
  tx: DrizzleTransaction,
  inputs: readonly {
    data: Omit<FinancialTransactionCreateInput, "accountId">;
    accountId: FinancialTransactionDbRow["accountId"];
  }[],
  actor: ActorContext,
) {
  if (!inputs.length) return [];
  await acquireMoneyLock(tx);
  // One locked occurrence FK owns acceptance; retained aliases never grant it.
  const proof = await lockFreshFinancialSources(
    tx,
    inputs.map(({ data, accountId }) => ({
      refs: data.sourceRefs,
      accountId,
      amount: data.amount,
    })),
  );
  if (proof.refusal) return refuseFinancialSource(proof.refusal);
  const layer = new WriteLayer(tx);
  const created = await insertFreshFinancialTransactions(
    layer,
    inputs,
    proof.owners,
    actor,
  );
  await layer.flushAudits();
  return created;
}

/**
 * Append validated bank inputs, accept their sources and stage provenance audits.
 */
export async function insertFreshFinancialTransactions(
  layer: WriteLayer,
  inputs: readonly {
    data: Omit<FinancialTransactionCreateInput, "accountId">;
    accountId: FinancialTransactionDbRow["accountId"];
  }[],
  owners: Awaited<ReturnType<typeof lockFreshFinancialSources>>["owners"],
  actor: ActorContext,
) {
  if (!inputs.length) return [];
  const created = await createBankTransactions(
    databaseForTransaction(layer.tx),
    inputs,
    actor,
  );
  const acceptedSourceChanges = await acceptFreshFinancialSources(
    layer.tx,
    created.map((row, index) => ({
      transactionId: row.id,
      refs: inputs[index]!.data.sourceRefs,
    })),
    owners,
  );
  layer.audit(
    actor,
    evidenceAuditEntries(
      "sourceTransactionRecord",
      acceptedSourceChanges.before,
      acceptedSourceChanges.after,
    ),
  );
  return created;
}

const allocationStateFields = [
  "allocations",
  "purchaseId",
  "amount",
  "kind",
  "status",
  "accountId",
  "transactionDate",
  "postedDate",
] satisfies readonly (keyof FinancialTransactionUpdateData)[];

type FinancialTransactionDbRow = FinancialTransactionDollars;

export const lockUpdatePurchases = async (
  tx: DrizzleTransaction,
  updates: readonly {
    id: FinancialTransactionId;
    data: FinancialTransactionUpdateData;
  }[],
) => {
  if (!updates.length) return;
  const incomingCodes = updates.flatMap(({ data }) => [
    ...(data.allocations?.map((row) => row.purchaseId) ?? []),
    ...(data.purchaseId ? [data.purchaseId] : []),
  ]);
  const current = await readAllocations(
    tx,
    updates.map(({ id }) => id),
  );
  const incoming = await resolveAllOrThrow(tx, "purchase", incomingCodes);
  await assertPurchasesLive(
    tx,
    uniq([
      ...[...current.values()].flat().map((row) => row.purchaseId),
      ...incoming,
    ]),
  );
};

export const assertLedgerTransferUpdateAllowed = (
  before: Pick<FinancialTransactionDbRow, "ledgerTransferId">,
  data: Partial<
    Pick<
      FinancialTransactionUpdateData,
      "accountId" | "status" | "amount" | "allocations" | "purchaseId"
    >
  >,
) => {
  if (before.ledgerTransferId === null) return;
  const changesEvidence =
    data.accountId !== undefined ||
    data.status !== undefined ||
    data.amount !== undefined ||
    data.allocations !== undefined ||
    data.purchaseId !== undefined;
  if (changesEvidence) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A financial transaction linked as ledger-transfer evidence cannot be changed in a way that could invalidate that evidence. Update the transfer evidence set first.",
    );
  }
};

const assertAllocationShorthandAgrees = (
  data: FinancialTransactionUpdateData,
) => {
  if (data.purchaseId === undefined || data.allocations === undefined) return;
  const single = data.allocations.length === 1 ? data.allocations[0] : null;
  const agrees =
    data.purchaseId === null
      ? data.allocations.length === 0
      : single?.purchaseId === data.purchaseId;
  if (!agrees) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "purchaseId and allocations disagree. purchaseId is shorthand for one allocation of the full amount — supply one or the other.",
    );
  }
};

const deriveUpdatedTransactionState = (
  allocationCount: number,
  before: FinancialTransactionDbRow,
  data: FinancialTransactionUpdateData,
) => {
  const nextStatus = data.status ?? before.status;
  const nextKind = data.kind ?? before.kind;
  const nextAmount = data.amount ?? before.amount;
  const nextPostedDate =
    data.postedDate === undefined ? before.postedDate : data.postedDate;
  const nextTransactionDate =
    data.transactionDate === undefined
      ? before.transactionDate
      : data.transactionDate;
  if (
    nextStatus === "posted" &&
    nextTransactionDate === null &&
    nextPostedDate === null
  ) {
    throw createAppError(
      "FINANCIAL_TRANSACTION_POSTED_DATE_REQUIRED",
      "Posted financial transactions require a transaction date or posting date.",
    );
  }
  const linked =
    data.allocations !== undefined
      ? data.allocations.length > 0
      : data.purchaseId !== undefined
        ? data.purchaseId !== null
        : allocationCount > 0;
  const settlementViolation = financialTransactionSettlementViolation({
    linked,
    kind: financialTransactionKind.parse(nextKind),
    amount: nextAmount,
  });
  if (settlementViolation) {
    throw createAppError("CONSTRAINT_VIOLATION", settlementViolation.message);
  }
  const amountChanged =
    moneyToMinor(nextAmount) !== moneyToMinor(before.amount);
  if (amountChanged && allocationCount >= 2) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `This transaction's amount is split across ${allocationCount} purchases. Re-allocate it first, then the amount will follow.`,
    );
  }
  return { nextKind, nextAmount, allocationCount, amountChanged };
};

/** The allocation rows an update names, before resolving their Purchases. */
const namedUpdateAllocations = (
  data: FinancialTransactionUpdateData,
  state: ReturnType<typeof deriveUpdatedTransactionState>,
) =>
  data.allocations !== undefined
    ? data.allocations
    : data.purchaseId
      ? [{ purchaseId: data.purchaseId, amount: state.nextAmount }]
      : data.purchaseId === null
        ? []
        : undefined;

const requestedUpdateAllocations = (
  id: FinancialTransactionId,
  state: ReturnType<typeof deriveUpdatedTransactionState>,
  before: Awaited<ReturnType<typeof readAllocations>>,
  named: AllocationInput[] | undefined,
): AllocationInput[] | null => {
  if (named !== undefined) return named;
  if (!state.amountChanged || state.allocationCount !== 1) return null;
  const sole = before.get(id)?.[0];
  return sole
    ? [
        {
          purchaseId: sole.purchaseId,
          amount: state.nextAmount,
          confirmsMerchant: sole.confirmsMerchant,
        },
      ]
    : null;
};

type AllocationUpdate = {
  shortcode?: string;
  id: FinancialTransactionId;
  data: FinancialTransactionUpdateData;
  state: ReturnType<typeof deriveUpdatedTransactionState>;
  priorCharge: FinancialTransactionDbRow;
};

/**
 * A settled charge that becomes non-spending (an ATM withdrawal booked as a
 * purchase) loses its Purchase, the only link to its Vendor. Keep the one
 * Vendor its confirmed allocations named; competing Vendors name none.
 */
const releasedMerchantVendors = async (
  tx: DrizzleTransaction,
  ids: readonly FinancialTransactionId[],
): Promise<Map<FinancialTransactionId, VendorId>> => {
  if (!ids.length) return new Map();
  const rows = await tx
    .selectDistinct({
      transactionId: financialTransactionAllocation.transactionId,
      vendorId: purchase.vendorId,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      purchase,
      and(
        sql`${purchase.id} = ${financialTransactionAllocation.purchaseId}`,
        notDeleted(purchase),
      ),
    )
    .innerJoin(
      vendor,
      and(sql`${vendor.id} = ${purchase.vendorId}`, notDeleted(vendor)),
    )
    .where(
      and(
        inArray(financialTransactionAllocation.transactionId, [...ids]),
        sql`${financialTransactionAllocation.confirmsMerchant}`,
        notDeleted(financialTransactionAllocation),
      ),
    );
  const seen = countBy(rows, (row) => row.transactionId);
  return new Map(
    rows.flatMap((row) =>
      seen[row.transactionId] === 1
        ? [[row.transactionId, row.vendorId] as const]
        : [],
    ),
  );
};

/** Every allocation-changing update's set, conflicts and follow-ups together. */
const applyUpdatedAllocations = async (
  tx: DrizzleTransaction,
  updates: readonly AllocationUpdate[],
  actor: ActorContext,
  options: FinancialTransactionUpdateOptions,
) => {
  if (!updates.length) return;
  const ids = updates.map(({ id }) => id);
  const before = await readAllocations(tx, ids);
  const named = updates.map(({ data, state }) =>
    namedUpdateAllocations(data, state),
  );
  const resolved = await resolveAllocationInputs(
    tx,
    named.flatMap((rows) => rows ?? []),
  );
  let offset = 0;
  const nexts = updates.map(({ id, state }, index) => {
    const rows = named[index];
    const inputs = rows && resolved.slice(offset, (offset += rows.length));
    return requestedUpdateAllocations(id, state, before, inputs);
  });
  await assertPurchasesLive(
    tx,
    nexts.flatMap((next) => next?.map((row) => row.purchaseId) ?? []),
  );
  await checkEachTransaction(
    updates,
    ({ id, state, priorCharge }, index) => {
      const next =
        nexts[index] ??
        (state.nextKind !== priorCharge.kind ? before.get(id) : undefined);
      if (next)
        assertAllocationSetValid({
          transactionAmount: state.nextAmount,
          kind: financialTransactionKind.parse(state.nextKind),
          next,
        });
    },
    true,
  );
  await writeAllocationSets(
    tx,
    updates.flatMap(({ id }, index) => {
      const next = nexts[index];
      return next === null || next === undefined
        ? []
        : [{ transactionId: id, next }];
    }),
    before,
    actor,
  );
  // Every write that names a purchase or changes the charge's account, kind
  // or dates is checked; a conflict the charge already carried before this
  // write (a statement re-import touching an already-wrong allocation) is
  // not new and stays visible through the Purchase conflict checks instead.
  if (!options.acknowledgeSettlementConflicts) {
    await refuseNewSettlementConflicts(
      tx,
      updates.map(({ id, data, priorCharge, shortcode }, index) => {
        const heldPurchaseIds = (before.get(id) ?? []).map(
          (row) => row.purchaseId,
        );
        return {
          transactionId: id,
          shortcode,
          heldPurchaseIds,
          nextPurchaseIds:
            nexts[index]?.map((row) => row.purchaseId) ?? heldPurchaseIds,
          chargeChanged: (
            ["accountId", "kind", "transactionDate", "postedDate"] as const
          ).some((key) => data[key] !== undefined),
          prior: {
            accountId: priorCharge.accountId,
            kind: financialTransactionKind.parse(priorCharge.kind),
            transactionDate:
              priorCharge.transactionDate ?? priorCharge.postedDate,
          },
        };
      }),
    );
  }
  // Status, amount and allocation changes all move what a foreign Purchase
  // settled for; its prior and next Purchases both re-snap after commit.
  const { affectedPurchaseIds } = await applyAllocationChanges(tx, {
    transactionIds: ids,
    before,
    actor,
  });
  await snapForeignPurchasesFxAfterCommit(tx, affectedPurchaseIds);
};

/**
 * Fresh bookings in a write layer: each transaction the layer created
 * allocates its full amount to one Purchase the layer created, so neither
 * side has prior allocations, competing settlements or another locker. The
 * update path's validation and allocation audit, with one allocation insert.
 */
export async function allocateFreshFinancialBookings(
  layer: WriteLayer,
  bookings: readonly {
    row: FinancialTransactionDbRow;
    purchase: { id: PurchaseId; shortcode: PurchaseShortcode };
    amount: number;
    confirmsMerchant?: boolean;
  }[],
  actor: ActorContext,
) {
  if (!bookings.length) return;
  const after: AllocationSnapshot = new Map();
  const sets = bookings.map(({ row, purchase, amount, confirmsMerchant }) => {
    const state = deriveUpdatedTransactionState(0, row, {
      allocations: [{ purchaseId: purchase.shortcode, amount }],
    });
    const next = [
      { purchaseId: purchase.id, amount: state.nextAmount, confirmsMerchant },
    ];
    assertAllocationSetValid({
      transactionAmount: state.nextAmount,
      kind: financialTransactionKind.parse(state.nextKind),
      next,
    });
    after.set(row.id, [
      {
        purchaseId: purchase.id,
        purchaseShortcode: purchase.shortcode,
        amount: minorToMoney(moneyToMinor(state.nextAmount)),
        confirmsMerchant: allocationConfirmsMerchant(
          undefined,
          next[0]!,
          actor,
        ),
      },
    ]);
    return { transactionId: row.id, next };
  });
  await writeAllocationSets(layer.tx, sets, new Map(), actor);
  const purchaseIds = bookings.map(({ purchase }) => purchase.id);
  await refreshPaidPurchases(layer.tx, purchaseIds);
  await snapForeignPurchasesFxAfterCommit(layer.tx, purchaseIds);
  layer.audit(
    actor,
    allocationChangeAudits(
      sets.map(({ transactionId }) => transactionId),
      new Map(),
      after,
    ).audits,
  );
}

/** Write-path options only `finance.allocate_settlement` sets. */
export type FinancialTransactionUpdateOptions = {
  /** The caller records the conflict's data exception in the same transaction. */
  acknowledgeSettlementConflicts?: boolean;
};

export const updateFinancialTransaction = defineMutationWriter({
  entity: "financialTransaction",
  read: async (
    receipt: MutationReceipt<"financialTransaction">,
    db: Database,
    _shortcode: FinancialTransactionShortcode,
    _data: FinancialTransactionUpdateData,
    _actor: ActorContext,
    _options: FinancialTransactionUpdateOptions = {},
  ) => readMutationById(getFinancialTransactionByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    shortcode: FinancialTransactionShortcode,
    data: FinancialTransactionUpdateData,
    actor: ActorContext,
    options: FinancialTransactionUpdateOptions = {},
  ) => {
    const [id] = await updateFinancialTransactions(
      db,
      [{ shortcode, data }],
      actor,
      options,
    );
    return readOutput({ entityId: id!, shortcode });
  },
});

const transactionColumns = Object.keys(getTableColumns(financialTransaction));

/** Run each record's checks in order; a refused batch names its record. */
async function checkEachTransaction<U extends { shortcode?: string }, T>(
  updates: readonly U[],
  check: (update: U, index: number) => T | Promise<T>,
  batch = updates.length > 1,
): Promise<T[]> {
  const results: T[] = [];
  for (const [index, update] of updates.entries()) {
    try {
      results.push(await check(update, index));
    } catch (error) {
      rethrowMoneyRefusal(batch ? update.shortcode : undefined, error);
    }
  }
  return results;
}

/**
 * The update path for one or many transactions under one set of locks: each
 * lock, read and check takes one statement for the whole set, row updates
 * with the same values share one statement, and allocation follow-ups run
 * together. Returns ids in input order; a transaction may appear once.
 */
export async function updateFinancialTransactions(
  db: Database,
  updates: readonly {
    shortcode: FinancialTransactionShortcode;
    data: FinancialTransactionUpdateData;
  }[],
  actor: ActorContext,
  options: FinancialTransactionUpdateOptions = {},
): Promise<FinancialTransactionId[]> {
  if (!updates.length) return [];
  if (
    new Set(updates.map((update) => update.shortcode)).size !== updates.length
  )
    throw new Error("One transaction update batch names a transaction twice");
  const ids = await resolveAllOrThrow(
    db,
    "financialTransaction",
    updates.map((update) => update.shortcode),
  );
  await withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    await lockFinancialEvidenceKeys(
      tx,
      "reviewed-booking",
      ids.map((id) => `transaction:${id}`),
    );
    const sourceOwners = await lockFinancialSourceOccurrences(
      tx,
      updates.flatMap(({ data }) => data.sourceRefs ?? []),
      ids,
    );
    // Funding-evidence advisory keys precede both entity rows and account keys.
    // Evidence creation uses the same order, so it cannot validate an old row
    // while this mutation commits a new amount/status/account.
    // LOCK ORDER: Purchase rows first, THEN the transaction row. Every purchase
    // operation locks purchases first (lockAndValidateForDelete, the merge) and
    // reaches FinancialTransaction afterwards via syncSettlementMirror, so
    // taking the transaction first here would form an ABBA cycle — updating a
    // transaction while one of its purchases is being deleted would deadlock and
    // postgres would abort one of them. Keep this order.
    //
    // The set locked here must cover every purchase this update could touch —
    // the ones it already allocates to AND the ones it is about to. Locking only
    // the current ones would leave a newly named purchase to be locked after the
    // transaction, reopening the cycle for exactly the interesting case.
    //
    // The pre-lock read is unlocked on purpose and is not a race: nothing adds
    // an allocation to this transaction without holding its FOR UPDATE lock,
    // which is taken below, and the set is re-read under that lock before
    // anything is written.
    const allocating = updates.flatMap(({ data }, index) =>
      allocationStateFields.some((field) => data[field] !== undefined)
        ? [{ id: ids[index]!, data }]
        : [],
    );
    await lockUpdatePurchases(tx, allocating);
    await tx
      .select({ id: financialTransaction.id })
      .from(financialTransaction)
      .where(
        and(
          inArray(financialTransaction.id, ids),
          notDeleted(financialTransaction),
        ),
      )
      .orderBy(financialTransaction.id)
      .for("update");
    const currentSourceOwners = await tx
      .select({ id: sourceTransactionRecord.id })
      .from(sourceTransactionRecord)
      .where(inArray(sourceTransactionRecord.acceptedTransactionId, ids));
    if (
      currentSourceOwners.some(
        (owner) => !sourceOwners.some((locked) => locked.id === owner.id),
      )
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Source ownership expanded while locking the transaction; retry with current evidence.",
      );
    const beforeRows = new Map(
      (
        await tx
          .select()
          .from(financialTransaction)
          .where(
            and(
              inArray(financialTransaction.id, ids),
              notDeleted(financialTransaction),
            ),
          )
      ).map((row) => [row.id, transactionDollars(row)]),
    );
    const befores = updates.map(({ shortcode }, index) => {
      const before = beforeRows.get(ids[index]!);
      if (!before)
        throw createAppError(
          "FINANCIAL_TRANSACTION_NOT_FOUND",
          `Financial transaction not found: ${shortcode}`,
        );
      return before;
    });
    const nonSpending = updates.flatMap(({ shortcode, data }) =>
      data.kind !== undefined &&
      !purchaseSettlementKinds.some((kind) => kind === data.kind)
        ? [shortcode]
        : [],
    );
    const booked = new Set(
      nonSpending.length
        ? (
            await tx
              .selectDistinct({ code: expense.bookingTransactionCode })
              .from(expense)
              .where(
                and(
                  sql`${expense.bookingTransactionCode} = ANY(${textArrayParam(nonSpending)})`,
                  notDeleted(expense),
                ),
              )
          ).map((row) => row.code)
        : [],
    );
    await checkEachTransaction(updates, ({ shortcode, data }, index) => {
      assertLedgerTransferUpdateAllowed(befores[index]!, data);
      if (booked.has(shortcode))
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "This transaction has booked Expenses. Review its spending correction before changing it to a non-spending kind.",
        );
    });
    const accountCodes = updates.flatMap(({ data }) =>
      data.accountId === undefined ? [] : [data.accountId],
    );
    const resolvedAccounts = await resolveAllOrThrow(
      tx,
      "financialAccount",
      accountCodes,
    );
    let account = 0;
    const accountIds = updates.map(({ data }, index) =>
      data.accountId === undefined
        ? befores[index]!.accountId
        : resolvedAccounts[account++]!,
    );
    const inspected = updates.flatMap(({ data }, index) =>
      data.sourceRefs === undefined ? [] : [ids[index]!],
    );
    const beforeSourceRefs = await financialSourceRefsFor(tx, inspected);
    await assertFinancialSourceRefsAvailableFor(
      tx,
      updates.flatMap(({ data }, index) =>
        data.sourceRefs === undefined
          ? []
          : [
              {
                refs: data.sourceRefs,
                exceptTransactionId: ids[index]!,
                shortcode:
                  updates.length > 1 ? updates[index]!.shortcode : undefined,
              },
            ],
      ),
    );

    const merchantVendors = await resolveMerchantVendors(
      tx,
      updates.map(({ data }) => data.merchantVendorId),
    );
    const released = await releasedMerchantVendors(
      tx,
      updates.flatMap(({ data }, index) =>
        !purchaseSettlementKinds.some(
          (kind) => kind === (data.kind ?? befores[index]!.kind),
        ) &&
        data.merchantVendorId === undefined &&
        befores[index]!.merchantVendorId === null
          ? [ids[index]!]
          : [],
      ),
    );

    // `purchaseId` is input sugar only — there is no such column any more, so it
    // never reaches the physical update. `sourceRefs` addresses occurrences or retained evidence aliases.
    const valuesFor = updates.map(({ data }, index) => {
      const {
        purchaseId: _sugarOnly,
        sourceRefs: _references,
        ...writableData
      } = data;
      return buildPartialUpdateValues({
        ...writableData,
        amount:
          data.amount === undefined ? undefined : moneyToMinor(data.amount),
        accountId: accountIds[index]!,
        // An explicit null clears the link; only silence keeps a released one.
        merchantVendorId:
          merchantVendors[index] === undefined
            ? released.get(ids[index]!)
            : merchantVendors[index],
      });
    });
    // The create input rejects a purchaseId/allocations pair that disagrees;
    // deriveUpdateData drops that refinement, so the same check belongs here
    // rather than silently letting one field win.
    await checkEachTransaction(updates, ({ data }) =>
      assertAllocationShorthandAgrees(data),
    );
    const allocationCounts = await countLiveAllocations(
      tx,
      allocating.map(({ id }) => id),
    );
    const states = await checkEachTransaction(updates, ({ data }, index) =>
      allocationStateFields.some((field) => data[field] !== undefined)
        ? deriveUpdatedTransactionState(
            allocationCounts.get(ids[index]!) ?? 0,
            befores[index]!,
            data,
          )
        : null,
    );
    // Reconciled values become decisions; the same writer audits every column.
    const columnValues = valuesFor.map((values) =>
      Object.fromEntries(
        Object.entries(values).filter(([key]) =>
          transactionColumns.includes(key),
        ),
      ),
    );
    await updateBankTransactions(
      databaseForTransaction(tx),
      updates.map((_update, index) => ({
        id: ids[index]!,
        values: columnValues[index]!,
      })),
      actor,
    );
    const acceptedSourceChanges = await replaceFinancialSourceRefsFor(
      tx,
      updates.flatMap(({ data }, index) =>
        data.sourceRefs === undefined
          ? []
          : [
              {
                transactionId: ids[index]!,
                refs: data.sourceRefs,
                shortcode:
                  updates.length > 1 ? updates[index]!.shortcode : undefined,
              },
            ],
      ),
    );
    const audits = evidenceAuditEntries(
      "sourceTransactionRecord",
      acceptedSourceChanges.before,
      acceptedSourceChanges.after,
    );
    for (const [index, { data }] of updates.entries()) {
      const id = ids[index]!;
      const beforeRefs = beforeSourceRefs.get(id) ?? [];
      // Stored references have no order; compare in the canonical order
      // `financialSourceRefsFor` reads them in, so a reordered resubmission is no diff.
      const canonicalRefs = sortBy(data.sourceRefs ?? beforeRefs, [
        (ref) => ref.source,
        (ref) => ref.externalId,
      ]);
      const changes = computeChanges(
        {
          sourceRefs:
            data.sourceRefs === undefined ? canonicalRefs : beforeRefs,
        },
        { sourceRefs: canonicalRefs },
        ["sourceRefs"],
      );
      if (changes)
        audits.push({
          entityKind: "financialTransaction",
          entityId: id,
          action: "update",
          changes,
        });
    }
    await logAuditEntries(tx, actor, audits);

    // Keep the allocations in step with what just changed, then let the shared
    // core own the follow-ups. This is the only door for setting a split — there
    // is deliberately no separate allocations endpoint, because `allocations` is
    // already part of this input and a second entry point would be a second
    // place to forget the lock and the invariant. Three triggers, in precedence
    // order:
    //   • an explicit `allocations` array — the general case;
    //   • an explicit `purchaseId` — the single-Purchase sugar, meaning "one
    //     slice for the whole amount", or clear it;
    //   • an amount change on a singly-allocated transaction, where the sole
    //     legal allocation value is the new amount.
    await applyUpdatedAllocations(
      tx,
      updates.flatMap(({ data }, index) => {
        const state = states[index];
        return state
          ? [
              {
                id: ids[index]!,
                data,
                state,
                priorCharge: befores[index]!,
                shortcode:
                  updates.length > 1 ? updates[index]!.shortcode : undefined,
              },
            ]
          : [];
      }),
      actor,
      options,
    );

    // Data-quality targets come from applyAllocationChanges, which knows the
    // union of before/after purchases; nothing else here can name one.
  });
  return ids;
}

/** Evidence for a ledger transfer stays until the transfer releases it. */
export const refuseTransferEvidence = async (
  tx: DrizzleTransaction,
  ids: FinancialTransactionId[],
) => {
  const [linkedEvidence] = await tx
    .select({ id: financialTransaction.id })
    .from(financialTransaction)
    .where(
      and(
        inArray(financialTransaction.id, ids),
        isNotNull(financialTransaction.ledgerTransferId),
      ),
    )
    .limit(1);
  if (linkedEvidence)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A financial transaction that evidences a ledger transfer cannot be deleted until the transfer releases it.",
    );
};

/**
 * Quality targets come from the allocations as well as the mirror: a
 * transaction split across two purchases has a NULL mirror, so reading only
 * that column would leave both purchases' data-quality exceptions stale.
 */
export const touchAllocatedPurchases = async (
  tx: DrizzleTransaction,
  ids: FinancialTransactionId[],
) => {
  // includes-deleted: this delete just tombstoned the allocations.
  const allocations = await tx
    .select({ purchaseId: financialTransactionAllocation.purchaseId })
    .from(financialTransactionAllocation)
    .where(inArray(financialTransactionAllocation.transactionId, ids));
  const purchaseIds = allocations.map((row) => row.purchaseId);
  await touchUpdatedAt(tx, purchase, purchaseIds);
  await refreshPaidPurchases(tx, purchaseIds);
};

/**
 * Distinct settlement-reference sources across live transactions, with the
 * number of transactions carrying each: one transaction carrying both a
 * `monarch` and a `zoro` reference counts once under each, which is what a
 * filter over "has a ref from this source" means.
 */
export async function financialTransactionSourceOptions(
  db: Database,
): Promise<FinancialTransactionSourceOptionsOut> {
  const rows = await getDb(db).execute<{ source: string; count: number }>(sql`
    SELECT evidence.source,count(DISTINCT evidence.owner)::int AS count FROM ${financialSourceReferenceRows} evidence
    JOIN "FinancialTransaction" ft ON ft.id=evidence.owner AND ${notDeleted("ft")}
    GROUP BY evidence.source ORDER BY count(DISTINCT evidence.owner) DESC,evidence.source
  `);
  return rows.rows.map((row) => ({
    source: row.source,
    count: Number(row.count),
  }));
}

export const financialTransactionRepository = defineRepository(
  "financialTransaction",
  {
    schemas: financialTransactionSchemaBindings,
    scaffold: financialTransactionScaffold,
    create: asActor(createFinancialTransaction.read),
    update: (ctx, fields, shortcode, data) =>
      updateFinancialTransaction.read(
        fields,
        ctx.db,
        shortcode,
        data,
        ctx.actorContext,
      ),
    // Bulk edits and homogeneous MCP batches share one set of locks and reads.
    updateMany: async (ctx, updates) => {
      const ids = await updateFinancialTransactions(
        ctx.db,
        updates.map(({ id, data }) => ({ shortcode: id, data })),
        ctx.actorContext,
      );
      return ids.map((entityId, index) => ({
        entityId,
        shortcode: updates[index]!.id,
      }));
    },
    merge: {
      input: mergeFinancialTransactionsInput,
      output: mergeFinancialTransactionsOut.extend({
        financialTransaction: rawFinancialTransactionOut,
      }),
      item: (output) => output.financialTransaction,
      summary: (output) => output.mergeSummary,
      execute: async (ctx, input) => {
        const { keepEntityId, mergeSummary } =
          await mergeFinancialTransactionsCore(ctx.db, input, ctx.actorContext);
        const financialTransaction = await getFinancialTransactionByID(
          ctx.db,
          keepEntityId,
        );
        return {
          output: { financialTransaction, mergeSummary },
          entityId: keepEntityId,
          detachedImageKeys: [],
        };
      },
      blockers: async (ctx, input) =>
        previewFinancialTransactionMergeBlockers(
          ctx.db,
          input,
          ctx.actorContext,
        ),
    },
  },
);

export const lockFinancialTransactionDeletion = async (
  tx: DrizzleTransaction,
  ids: FinancialTransactionId[],
): Promise<void> => {
  await lockFinancialEvidenceKeys(
    tx,
    "reviewed-booking",
    ids.map((id) => `transaction:${id}`),
  );
  const refs = await financialSourceRefsFor(tx, ids);
  await lockFinancialEvidenceKeys(
    tx,
    "transaction-ref",
    [...refs.values()]
      .flat()
      .map((ref) => JSON.stringify([ref.source, ref.externalId])),
  );
  await tx
    .select({ id: sourceTransactionRecord.id })
    .from(sourceTransactionRecord)
    .where(inArray(sourceTransactionRecord.acceptedTransactionId, ids))
    .orderBy(sourceTransactionRecord.id)
    .for("update");
};
