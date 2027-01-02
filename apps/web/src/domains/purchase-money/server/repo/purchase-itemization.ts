import {
  browserRepairUndoRecord,
  type PurchaseRunRepairWrite,
} from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import { emailImportOutcome } from "@cubby/schemas/email-fields";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  parseShortcodeFor,
  type ExpenseId,
  type PurchaseId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { contributionRole } from "@cubby/schemas/ledger-party-fields";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { purchaseSpendingCategoryOrigin } from "@cubby/schemas/purchase-fields";
import {
  holdForReview,
  importExtractionOutcome,
  isBrowserReviewHeld,
  withoutBrowserReviewHold,
  type ImportExtractionOutcome,
} from "@cubby/schemas/purchase-import";
import {
  and,
  desc,
  eq,
  getColumnTable,
  getTableColumns,
  gte,
  inArray,
  notInArray,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { emailLinkWithdrawals } from "~/domains/email/server/repo/email-link-write";
import { offerPurchases } from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { restoreSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  loadExpenseAllocations,
  type ExpenseAllocationRow,
} from "~/domains/household-contribution/server/repo/allocation";
import {
  dismissNeedsYouForRecord,
  reopenNeedsYouQuestion,
  watchNeedsYouQuestions,
} from "~/domains/needs-you/server/repo/needs-you";
import { madeProducts } from "~/domains/product/server/repo/repair-products";
import { outcomeDecision } from "~/domains/purchase-money/server/repo/mail-outcome";
import { purchaseDigestJsonSql } from "~/domains/purchase/server/repo/purchase-digest-sql";
import {
  softDeletePurchasesWithOrderIdentity,
  updatePurchaseRowWithOrderIdentity,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import { refreshPurchaseReadSnapshots } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import {
  closedImportReview,
  reopenImportReviews,
} from "~/domains/run/server/repo/import-review-gaps";
import type { Database } from "~/server/db";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  edgeScopeWhere,
  INCOMING_EDGES,
  type IncomingEdge,
} from "~/server/db/entity-incoming-edges";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  entityExternalId,
  expense,
  expenseAttribution,
  orderMailEvent,
  purchase,
  run,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { constraintViolation } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { jsonSnapshot } from "~/server/lib/canonical-json";

import { canonicalOrderId, normalizeOrderKey } from "../policy/order-identity";
import {
  hasExplicitAmazonSubstoreMerchant,
  isMoreSpecificSiblingVendor,
  siblingDomainFromMerchantName,
} from "../policy/sibling-retailers";
import { decisionActor, recordUndoneOrder } from "./itemization-undo";
import {
  hasUnsupportedDonorDependencies,
  joinOrderParts,
  loadProtectedExpenseIds,
  planOrderParts,
  restoreFoldedPurchases,
  softDeleteEntityRows,
  syncObservationFactKeys,
  type ReconcilePurchaseOrderOptions,
} from "./reconcile-purchase-order";
import { resolveSiblingDomainFromOrderMails } from "./sender-vendors";
import { loadVendorDomains } from "./sibling-vendors";

/**
 * The receipt and dependency-tested inverse of one itemization: the kernel
 * replaced a Purchase's bank placeholder (or filled an empty Purchase) with
 * the item lines of one order observation.
 */

const row = z.looseObject({ id: z.string() });
const decisionState = z.object({
  subject: z.string(),
  slot: z.string(),
  kind: decisionKind,
  value: z.json(),
  /** Who decided one of the Purchase's own fields. */
  by: z
    .object({ actorKind: decisionActorKind, actorId: z.string().nullable() })
    .optional(),
});
type DecisionState = z.output<typeof decisionState>;

const dependent = z.object({
  relation: z.string(),
  expenseId: z.string(),
  digest: z.string(),
});

const itemizationGraph = z.object({
  purchase: row,
  expenses: z.array(row),
  attributions: z.array(row.extend({ expenseId: z.string() })),
  allocations: z.array(row),
  transactions: z.array(row),
  observations: z.array(row),
  shipments: z.array(row),
  attachments: z.array(row),
  aliases: z.array(row),
  emailLinks: z.array(z.json()),
  decisions: z.array(decisionState),
  /** Rows of other tables that refer to one of the lines. */
  dependents: z.array(dependent),
});
/** `parts` are the graphs of the Purchases folded into this one, if any. */
export type ItemizationGraph = z.output<typeof itemizationGraph> & {
  parts?: ItemizationGraph[];
};

/**
 * Every live row that refers to one of these Expenses, whichever relation the
 * Expense deletion policy knows it by: a relation added there is covered here.
 */
function expenseDependentsSql(isOne: SQL): SQL {
  const relations = Object.entries(INCOMING_EDGES.expense).map(
    ([relation, edge]: [string, IncomingEdge]) => {
      const table = getColumnTable(edge.column);
      const columns = getTableColumns(table);
      const scope = edgeScopeWhere(edge);
      return sql`SELECT ${relation}::text AS relation, ${edge.column}::text AS "expenseId",
          md5((to_jsonb(${table}) - 'updatedAt')::text) AS digest
        FROM ${table}
        WHERE ${edge.column}::text ${isOne}
          ${scope ? sql`AND ${scope}` : sql``}
          ${columns.deletedAt ? sql`AND ${columns.deletedAt} IS NULL` : sql``}`;
    },
  );
  return sql`SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.relation, t."expenseId", t.digest), '[]'::jsonb)
    FROM (${sql.join(relations, sql` UNION ALL `)}) t`;
}

async function loadExpenseDependents(
  tx: Database,
  expenseIds: readonly string[],
): Promise<z.output<typeof dependent>[]> {
  if (!expenseIds.length) return [];
  const result = await repositoryQueries(tx).execute<{ dependents: unknown }>(
    sql`SELECT (${expenseDependentsSql(sql`= ANY(${textArrayParam(expenseIds)})`)}) AS dependents`,
  );
  return z.array(dependent).parse(result.rows[0]?.dependents);
}

/**
 * Everything live that hangs off one Purchase, as plain JSON without its
 * bookkeeping timestamps. `orderSubjects` names the order's decision subjects,
 * and the Purchase itself unless the receipt is older than its category's move.
 */
export async function loadItemizationGraph(
  tx: Database,
  purchaseId: PurchaseId,
  orderSubjects: readonly string[],
  partIds: readonly string[] = [],
): Promise<ItemizationGraph> {
  const all = (from: ReturnType<typeof sql>, omitUnknownUnit = false) =>
    sql`coalesce((SELECT jsonb_agg(to_jsonb(t) - 'updatedAt' ${
      omitUnknownUnit
        ? sql`- CASE WHEN t."productQuantityUnit" IS NULL THEN 'productQuantityUnit' ELSE '' END`
        : sql.empty()
    } ORDER BY t.id) FROM ${from}), '[]'::jsonb)`;
  const result = await repositoryQueries(tx).execute<{ graph: unknown }>(sql`
    WITH line AS MATERIALIZED (
      SELECT id FROM "Expense" t WHERE t."purchaseId" = ${purchaseId} AND ${notDeleted("t")}
    )
    SELECT jsonb_build_object(
      'purchase', (SELECT ${purchaseDigestJsonSql("t")} - 'updatedAt' FROM "Purchase" t WHERE t.id = ${purchaseId}),
      'expenses', ${all(sql`"Expense" t WHERE t.id IN (SELECT id FROM line)`, true)},
      'attributions', ${all(sql`"ExpenseAttribution" t WHERE t."expenseId" IN (SELECT id FROM line) AND ${notDeleted("t")}`)},
      'allocations', ${all(sql`"FinancialTransactionAllocation" t WHERE t."purchaseId" = ${purchaseId} AND ${notDeleted("t")}`)},
      'transactions', ${all(sql`"FinancialTransaction" t WHERE t.id IN (
        SELECT a."transactionId" FROM "FinancialTransactionAllocation" a
        WHERE a."purchaseId" = ${purchaseId} AND ${notDeleted("a")})`)},
      'observations', ${all(sql`(SELECT id, "purchaseId", checksum FROM "SourceOrderObservation" WHERE "purchaseId" = ${purchaseId}) t`)},
      'shipments', ${all(sql`"Shipment" t WHERE t."purchaseId" = ${purchaseId} AND ${notDeleted("t")}`)},
      'attachments', ${all(sql`"EntityAttachment" t WHERE ${notDeleted("t")}
        AND (t."entityId" = ${purchaseId} OR t."entityId" IN (SELECT id FROM line))`)},
      'aliases', ${all(sql`"EntityExternalId" t WHERE t."entityKind" = ${"purchase"} AND t."entityId" = ${purchaseId} AND ${notDeleted("t")}`)},
      'emailLinks', coalesce((
        SELECT jsonb_agg(to_jsonb(t) ORDER BY t."emailId", t.kind, t."eventId")
        FROM (SELECT "emailId", kind, "eventId" FROM "EmailPurchaseLink" WHERE "purchaseId" = ${purchaseId}) t
      ), '[]'::jsonb),
      'decisions', coalesce((
        SELECT jsonb_agg(jsonb_build_object('subject', t.subject, 'slot', t.slot, 'kind', t.kind, 'value', t.value)
          || CASE WHEN t."subjectType" = ${"purchase"}
            THEN jsonb_build_object('by', jsonb_build_object('actorKind', t."actorKind", 'actorId', t."actorId"))
            ELSE '{}' END ORDER BY t.subject, t.slot)
        FROM "DecisionCurrentState" t
        WHERE t.channel = ${decisionChannel.enum.assignment} AND (
          (t.subject = ANY(${textArrayParam(orderSubjects)})
            AND (t."subjectType" <> ${"purchase"} OR t.slot IN (${"spendingCategoryId"}, ${"spendingCategoryOrigin"})))
          OR (t."subjectType" = ${"email"} AND t.slot LIKE ${`link:${purchaseId}:%`})
          OR (t.kind <> ${decisionKind.enum.release} AND t."subjectType" = ${"expense"} AND t."subjectKey" IN (SELECT id::text FROM line)))
      ), '[]'::jsonb),
      'dependents', (${expenseDependentsSql(sql`IN (SELECT id::text FROM line)`)})
    ) AS graph`);
  return {
    ...itemizationGraph.parse(result.rows[0]?.graph),
    ...(partIds.length
      ? {
          parts: await Promise.all(
            partIds.map((id) =>
              loadItemizationGraph(tx, parseEntityId("purchase", id), []),
            ),
          ),
        }
      : {}),
  };
}

/**
 * One digest of every Purchase, Expense and allocation row but these
 * Purchases', taken before and after a write in the same transaction. It
 * reads each row's id and physical version (`ctid`), not its columns: an
 * insert or delete changes the set, and any update moves the row to a new
 * version that no open transaction lets Postgres reuse.
 */
export async function digestOtherPurchases(
  tx: Database,
  ...purchaseIds: PurchaseId[]
): Promise<string> {
  const own = textArrayParam(purchaseIds);
  const versions = (from: ReturnType<typeof sql>) =>
    sql`SELECT count(*) AS n, sum(hashtextextended(t.id::text || t.ctid::text, 0)) AS h FROM ${from}`;
  const result = await repositoryQueries(tx).execute<{ digest: string }>(sql`
    SELECT string_agg(n || ':' || coalesce(h, 0), ',' ORDER BY part) AS digest FROM (
      SELECT 1 AS part, p.* FROM (${versions(sql`"Purchase" t WHERE t.id::text <> ALL(${own})`)}) p
      UNION ALL
      SELECT 2, e.* FROM (${versions(sql`"Expense" t WHERE coalesce(t."purchaseId"::text, '') <> ALL(${own})`)}) e
      UNION ALL
      SELECT 3, a.* FROM (${versions(sql`"FinancialTransactionAllocation" t WHERE t."purchaseId"::text <> ALL(${own})`)}) a
    ) other`);
  return result.rows[0]!.digest;
}

/** Per-party cents by role, whatever lines carry them. */
export async function partyCents(
  tx: Database,
  graph: ItemizationGraph,
  counts: (row: ExpenseAllocationRow) => boolean = () => true,
): Promise<string> {
  const rows = await loadExpenseAllocations(tx, {
    expenseIds: graph.expenses.map((line) => parseEntityId("expense", line.id)),
    includeFuture: true,
  });
  const totals = new Map<string, bigint>();
  for (const row of rows.filter(counts)) {
    const key = `${row.role}:${row.ledgerPartyId ?? ""}`;
    totals.set(key, (totals.get(key) ?? 0n) + row.cents);
  }
  return digestValue(
    [...totals]
      .filter(([, cents]) => cents !== 0n)
      .map(([key, cents]) => `${key}=${cents}`)
      .toSorted(),
  );
}

/** `partyCents` for one charge that is split into lines. Rounding per line can
 * move a cent between its recorded beneficiaries, so while all lines have the
 * same ones with the same weights, these count instead of their cents. */
export async function splitShares(
  tx: Database,
  graph: ItemizationGraph,
): Promise<string> {
  const { beneficiary } = contributionRole.enum;
  const people = new Set(
    graph.expenses.map(({ id }) =>
      digestValue(
        graph.attributions
          .filter((row) => row.expenseId === id && row.role === beneficiary)
          .map((row) => [row.ledgerPartyId, row.weight].join("="))
          .toSorted(),
      ),
    ),
  );
  const cents = await partyCents(
    tx,
    graph,
    ({ role, basis }) =>
      people.size > 1 || role !== beneficiary || basis !== "recorded",
  );
  return digestValue([cents, ...[...people].toSorted()]);
}

const receiptMailEntry = z.object({
  emailId: z.string(),
  checksum: z.string(),
  status: emailStatus.optional(),
  /** The mail's own import wrote this, and linked the mail to it. */
  imported: z.literal(true).optional(),
  /** A one-off receipt repair settled into a preexisting order, which its
   * mail can still suggest once the link is withdrawn. `undoImport` takes
   * the repair back whole, never this itemization alone. */
  reuseExistingOrder: z.literal(true).optional(),
});
/** The Purchase fields order enrichment may fill, and undo puts back. */
const purchaseBefore = z.object({
  orderId: z.string().nullable(),
  statedTotalMinor: z.number().nullable(),
  vendorAccountId: z.string().nullable(),
  date: z.string().nullable(),
  purchaserOverrideId: z.string().nullable(),
  notes: z.string().nullable(),
  // Absent from receipts older than the move of a member's category.
  spendingCategoryId: z.string().nullable().optional(),
  spendingCategoryOrigin: purchaseSpendingCategoryOrigin.optional(),
});
const ENRICHED_FIELDS = new Set(Object.keys(purchaseBefore.shape));

const receiptSchema = z.object({
  receiptRef: z.string(),
  runId: z.string().nullable(),
  requestKey: z.string(),
  requestDigest: z.string(),
  expenseShortcodes: z.array(z.string()),
  purchaseBefore,
  /** The sibling store the Purchase was at, when this moved it. */
  movedFromVendorId: z.string().optional(),
  /** Allocations whose `confirmsMerchant` was downgraded when moving to a sibling store. */
  downgradedAllocationIds: z.array(z.string()).optional(),
  retiredExpenseIds: z.array(z.string()),
  retiredAttributionIds: z.array(z.string()),
  createdExpenseIds: z.array(z.string()),
  createdAliasIds: z.array(z.string()),
  /** The page the claim was proved against, and the read that stored it. */
  pageRef: z.string().nullable(),
  commandId: z.string().nullable(),
  /** The mail it was proved against instead, as it was then. */
  mail: receiptMailEntry.nullable().default(null),
  /** Additional emails of the same order when proved across a multi-parcel mail bundle. */
  extraMails: z.array(receiptMailEntry).optional(),
  /** Synthetic OrderMailEvent rows created to link previously unlinked multi-mail citations. */
  createdMailEventIds: z.array(z.string()).optional(),
  /** The open questions about the Purchase this write closed. */
  closedQuestions: z
    .array(z.object({ id: z.string(), updatedAt: z.iso.datetime() }))
    .default([]),
  /** The model behind the claim, the one behind the blind reading, and that
   * reading's digest. */
  claimModel: z.string().nullable(),
  readerModel: z.string().nullable(),
  readingDigest: z.string(),
  /** A printed discount the booked prices already contain, so not booked. */
  includedDiscount: z
    .object({ label: z.string(), amount: z.number() })
    .nullable()
    .default(null),
  generation: z.string(),
  observationId: z.string(),
  observationWasLinked: z.boolean(),
  /** The Purchase was made for this order, so an undo removes it again. */
  createdPurchase: z.literal(true).optional(),
  /** A free charge attached by this booking, before the itemization. */
  addedAllocationId: z.string().optional(),
  /** How it changed the order's saved link. `undoRepairWrite` puts it back. */
  orderLink: browserRepairUndoRecord
    .pick({ vendorId: true, orderKey: true, before: true, after: true })
    .optional(),
  /** The Products it made for the page's items, as it left them.
   * `undoRepairWrite` removes those that nobody edited or uses. The links and
   * photos they get later have repair receipts of their own. */
  madeProducts: madeProducts.optional(),
  /** The order's held copies this write settled, as they stood before it. */
  heldCopies: z
    .array(
      z.object({
        id: z.string(),
        was: z.object({
          purchaseId: z.string().nullable(),
          extraction: importExtractionOutcome,
          factKeys: z.array(z.string()),
        }),
        afterDigest: z.string(),
        /** The open question this write closed with it. */
        question: z
          .object({ id: z.string(), updatedAt: z.iso.datetime() })
          .nullable(),
      }),
    )
    .default([]),
  /** What the source's own import still asked, which this write closed. */
  closedReviews: z.array(closedImportReview).default([]),
  effectiveVendorId: z.string(),
  orderSubjects: z.array(z.string()),
  /** Each order or Email decision the write changed, as it stood before. */
  decisionsBefore: z.array(
    decisionState.extend({
      kind: decisionState.shape.kind.nullable(),
    }),
  ),
  beforeDigest: z.string(),
  afterDigest: z.string(),
  /** The order's other parts, folded into this Purchase first, or its own
   * further placeholders. The first carried the whole total until the items
   * replaced it. */
  joined: z
    .object({
      placeholderId: z.string(),
      costMinor: z.number(),
      partIds: z.array(z.string()),
      allocations: z.array(
        z.object({ allocationId: z.string(), purchaseId: z.string() }),
      ),
    })
    .nullable()
    .default(null),
});
type ItemizationReceipt = z.output<typeof receiptSchema>;

export const newItemizationRef = () =>
  `itemization_${crypto.randomUUID().replaceAll("-", "")}`;

const FIELD = "itemization";
const SUBJECT = "purchaseItemization";
const subjectOf = (purchaseId: string) => `${SUBJECT}:${purchaseId}`;

/** Whether the items of this Purchase were taken back at that time or later. */
export const undoneSinceSql = (
  purchaseId: AnyColumn | SQL.Aliased,
  at: SQL.Aliased,
) =>
  sql`EXISTS (SELECT 1 FROM "Decision" undone
    WHERE undone.subject = ${subjectOf("")} || ${purchaseId}::text
      AND undone.kind = ${decisionKind.enum.none} AND undone.at >= ${at})`;

const undoneValue = z.object({
  receiptRef: z.string(),
  /** The hold this undo put on the order's evidence, null when it put none. */
  holdDigest: z.string().nullable(),
});

/** The mark every undone receipt leaves on its Purchase, for a replay to find. */
export const undoneMark = (
  actor: ActorContext,
  purchaseId: PurchaseId,
  value: z.output<typeof undoneValue>,
) => ({
  channel: "assignment" as const,
  subject: subjectOf(purchaseId),
  slot: FIELD,
  field: FIELD,
  kind: "none" as const,
  value,
  ...decisionActor(actor),
});

/** Whether this receipt left {@link undoneMark} on the Purchase. */
export const receiptUndoneSql = (
  purchaseId: AnyColumn | SQL,
  receiptRef: SQL,
) =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${decision}
    WHERE ${decision.channel} = ${decisionChannel.enum.assignment} AND ${decision.slot} = ${FIELD}
      AND ${decision.kind} = ${decisionKind.enum.none} AND ${decision.subject} = ${subjectOf("")} || ${purchaseId}::text
      AND ${decision.value}->>'receiptRef' = ${receiptRef})`;

/** No member ever took this Purchase's items back. */
export const itemizationNeverUndone = (purchaseId: AnyColumn | SQL) =>
  sql`NOT EXISTS (SELECT 1 FROM ${decision}
    WHERE ${decision.channel} = ${decisionChannel.enum.assignment} AND ${decision.slot} = ${FIELD}
      AND ${decision.kind} = ${decisionKind.enum.none} AND ${decision.subject} = ${subjectOf("")} || ${purchaseId}::text)`;

const bookedByRun = (purchaseId: AnyColumn, runId: RunId) =>
  sql`FROM ${decision}
    WHERE ${decision.channel} = ${decisionChannel.enum.assignment} AND ${decision.slot} = ${FIELD}
      AND ${decision.kind} = ${decisionKind.enum.set} AND ${decision.subject} = ${subjectOf("")} || ${purchaseId}::text
      AND ${decision.value}->>'runId' = ${runId}`;

/** This Run booked the Purchase's items, or this dispatch did from a page:
 * a mail does not show whose login the browser has. Beside
 * {@link itemizationNeverUndone}, its receipt still stands. */
export const itemizedByRun = (
  purchaseId: AnyColumn,
  runId: RunId,
  generation?: string,
) => sql`EXISTS (SELECT 1 ${bookedByRun(purchaseId, runId)}
  ${generation ? sql`AND ${decision.value}->>'generation' = ${generation} AND ${decision.value}->>'commandId' IS NOT NULL` : sql``})`;

/** The date the Purchase had before this Run booked its items, if it did. */
export const dateBeforeItemizing = (purchaseId: AnyColumn, runId: RunId) =>
  sql`(SELECT ${decision.value}->'purchaseBefore'->>'date' ${bookedByRun(purchaseId, runId)}
    ORDER BY ${decision.at} LIMIT 1)`;

/** The receipt that booked this line and still stands. A Purchase merged into
 * the line's own keeps its receipts under its own id. The array lets Postgres
 * look each subject up in the slot index. */
export const itemizationBooked = (line: typeof expense) =>
  sql`${decision.channel} = ${decisionChannel.enum.assignment} AND ${decision.slot} = ${FIELD}
    AND ${decision.kind} = ${decisionKind.enum.set}
    AND ${decision.subject} = ANY (ARRAY(SELECT ${subjectOf("")} || own.id::text FROM ${entityIdentity} own
      WHERE own.id = ${line.purchaseId} OR own."mergedIntoId" = ${line.purchaseId}))
    AND ${decision.value}->'createdExpenseIds' ? ${line.id}::text
    AND NOT EXISTS (SELECT 1 FROM ${decision} undone
      WHERE undone.subject = ${decision.subject} AND undone.channel = ${decision.channel} AND undone.slot = ${decision.slot}
        AND undone.kind = ${decisionKind.enum.none} AND undone.value->>'receiptRef' = ${decision.value}->>'receiptRef')`;

/** Every receipt this Purchase ever had, newest first, and its undo if any. */
export async function readItemizations(
  tx: Database,
  purchaseId: PurchaseId,
  options?: { includeAbsorbed?: boolean },
) {
  const subjectFilter = options?.includeAbsorbed
    ? sql`${decision.subject} = ANY (ARRAY(SELECT ${subjectOf("")} || own.id::text FROM ${entityIdentity} own
        WHERE own.id = ${purchaseId} OR own."mergedIntoId" = ${purchaseId}))`
    : eq(decision.subject, subjectOf(purchaseId));
  const rows = await repositoryQueries(tx)
    .select({
      kind: decision.kind,
      value: decision.value,
      at: decision.at,
      actorId: decision.actorId,
    })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        subjectFilter,
        eq(decision.slot, FIELD),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
  const undos = new Map(
    rows.flatMap((entry) => {
      if (entry.kind !== "none") return [];
      const undo = undoneValue.parse(entry.value);
      return [
        [
          undo.receiptRef,
          { undo, at: entry.at, actorId: entry.actorId },
        ] as const,
      ];
    }),
  );
  return rows.flatMap((entry) => {
    if (entry.kind !== "set") return [];
    const receipt = receiptSchema.parse(entry.value);
    const undone = undos.get(receipt.receiptRef);
    return [
      {
        receipt,
        at: entry.at,
        actorId: entry.actorId,
        undone: undone !== undefined,
        undoneAt: undone?.at ?? null,
        undoneBy: undone?.actorId ?? null,
        holdDigest: undone?.undo.holdDigest ?? null,
      },
    ];
  });
}

/** Every itemization a repair Run booked, newest first. The receipts name the
 * Run: its input may name no Purchase, or several. */
export async function runItemizations(db: Database, runId: RunId) {
  // Only receipts since the Run began are opened.
  const booked = await repositoryQueries(db)
    .select({ id: purchase.id, shortcode: purchase.shortcode })
    .from(run)
    .innerJoin(
      decisionCurrentState,
      and(
        eq(decisionCurrentState.subjectType, SUBJECT),
        eq(decisionCurrentState.channel, decisionChannel.enum.assignment),
        eq(decisionCurrentState.slot, FIELD),
        gte(decisionCurrentState.at, run.createdAt),
      ),
    )
    .innerJoin(
      purchase,
      sql`${purchase.id} = ${decisionCurrentState.subjectKey}::uuid`,
    )
    .where(and(eq(run.id, runId), itemizedByRun(purchase.id, runId)));
  const entries = await Promise.all(
    booked.map(async ({ id, shortcode }) =>
      (await readItemizations(db, id)).map((entry) => ({ shortcode, entry })),
    ),
  );
  return entries
    .flat()
    .filter(({ entry }) => entry.receipt.runId === runId)
    .toSorted((a, b) => b.entry.at.getTime() - a.entry.at.getTime());
}

/** {@link runItemizations}, or one dispatch's, as the member sees them. */
export const readRunItemizations = async (
  db: Database,
  runId: RunId,
  generation?: string,
): Promise<PurchaseRunRepairWrite[]> =>
  (await runItemizations(db, runId))
    .filter(
      ({ entry }) => !generation || entry.receipt.generation === generation,
    )
    .map(({ shortcode, entry }) => itemizationWrite(shortcode, entry));

/** An itemization as its member sees it. */
export const itemizationWrite = (
  purchaseCode: string,
  { receipt, undone }: Awaited<ReturnType<typeof readItemizations>>[number],
): PurchaseRunRepairWrite => ({
  kind: "itemize_purchase",
  receiptRef: receipt.receiptRef,
  purchaseShortcode: parseShortcodeFor("purchase", purchaseCode),
  itemCount: receipt.createdExpenseIds.length,
  undone,
});

const same = (left: unknown, right: unknown) =>
  digestValue({ value: left }) === digestValue({ value: right });

/**
 * When a Purchase moves to a sibling store, re-verifying attached bank
 * allocations may downgrade `confirmsMerchant` from `true` to `false`.
 * Returns those allocation IDs, or `null` if anything else changed.
 */
function downgradedConfirmations(
  before: ItemizationGraph["allocations"],
  after: ItemizationGraph["allocations"],
  movedFromVendorId: string | undefined,
): string[] | null {
  if (same(before, after)) return [];
  if (!movedFromVendorId || before.length !== after.length) return null;
  const downgraded: string[] = [];
  for (const [index, priorRow] of before.entries()) {
    const nextRow = after[index]!;
    if (same(priorRow, nextRow)) continue;
    if (
      priorRow.confirmsMerchant === true &&
      nextRow.confirmsMerchant === false &&
      same({ ...priorRow, confirmsMerchant: false }, nextRow)
    ) {
      downgraded.push(priorRow.id);
      continue;
    }
    return null;
  }
  return downgraded;
}
const without = <T extends { id: string }>(
  rows: readonly T[],
  ids: ReadonlySet<string>,
) => rows.filter((entry) => !ids.has(entry.id));

/**
 * What undo must restore. Released and never-made decisions read alike, and
 * the undo's own mark on the placeholder is not part of the prior state.
 */
const restorableDigest = (
  graph: ItemizationGraph,
  retired: ReadonlySet<string>,
  suggestedEmailId?: string,
) => {
  const suggestedLink = suggestedEmailId
    ? z.object({
        emailId: z.literal(suggestedEmailId),
        kind: z.literal("suggested"),
      })
    : null;
  const restorable = (part: ItemizationGraph): ItemizationGraph => ({
    ...part,
    emailLinks: part.emailLinks.filter(
      (link) => !suggestedLink?.safeParse(link).success,
    ),
    decisions: part.decisions.filter(
      (state) =>
        state.kind !== "release" &&
        !(
          state.slot === FIELD &&
          retired.has(state.subject.replace(/^expense:/u, ""))
        ),
    ),
    ...(part.parts ? { parts: part.parts.map(restorable) } : {}),
  });
  return digestValue(restorable(graph));
};

/** What the write must leave as it was: the parts' rows as the Purchase's own. */
function withParts(graph: ItemizationGraph): ItemizationGraph {
  if (!graph.parts) return graph;
  const { id: purchaseId } = graph.purchase;
  const all = <T extends { id: string }>(
    rows: (part: ItemizationGraph) => T[],
  ) =>
    [graph, ...graph.parts!]
      .flatMap(rows)
      .toSorted((a, b) => (a.id < b.id ? -1 : 1));
  return {
    ...graph,
    expenses: all((part) => part.expenses),
    attributions: all((part) => part.attributions),
    allocations: all((part) =>
      part.allocations.map((entry) => ({ ...entry, purchaseId })),
    ),
    transactions: all((part) => part.transactions),
    dependents: [graph, ...graph.parts].flatMap((part) => part.dependents),
  };
}

/** Lock every Purchase that could be a part of these amounts. A Run on one of
 * them locks it before its browser's key, so this must come before that too. */
export const lockPossibleParts = (
  tx: Database,
  vendorId: VendorId,
  amounts: readonly bigint[],
) =>
  repositoryQueries(tx)
    .select({ id: purchase.id })
    .from(purchase)
    .innerJoin(expense, eq(expense.purchaseId, purchase.id))
    .where(
      and(
        eq(purchase.vendorId, vendorId),
        inArray(expense.cost, [...amounts]),
        notDeleted(purchase),
        notDeleted(expense),
      ),
    )
    .orderBy(purchase.id)
    .for("no key update", { of: purchase });

/**
 * Which of these Purchases hold several bank placeholders and nothing else, as
 * a merge of one order's charges leaves them. None is edited, and each stands
 * for exactly one posted charge of its own, so items may replace them together.
 */
export async function withSeveralPlaceholders(
  db: Database,
  purchaseIds: readonly PurchaseId[],
): Promise<Set<string>> {
  const { rows } = await repositoryQueries(db).execute<{
    purchaseId: string;
    lines: ExpenseId[];
  }>(sql`
    SELECT e."purchaseId", array_agg(e.id::text) AS lines
    FROM "Expense" e
    LEFT JOIN "FinancialTransaction" t ON t.shortcode = e."bookingTransactionCode"
      AND t.status = ${"posted"} AND t.kind = ${"purchase"} AND t."ledgerTransferId" IS NULL AND ${notDeleted("t")}
    LEFT JOIN "FinancialTransactionAllocation" a ON a."transactionId" = t.id AND a."purchaseId" = e."purchaseId"
      AND a."amountMinor" = t."amountMinor" AND a."amountMinor" = e."costMinor" AND ${notDeleted("a")}
    WHERE e."purchaseId" = ANY(${uuidArrayParam(purchaseIds)}) AND ${notDeleted("e")}
    GROUP BY e."purchaseId"
    HAVING count(*) > 1 AND count(DISTINCT a.id) = count(*)
      AND count(*) = (SELECT count(*) FROM "FinancialTransactionAllocation" paid
        WHERE paid."purchaseId" = e."purchaseId" AND ${notDeleted("paid")})
      AND bool_and(e."lineBasis" = ${"allocation"} AND e."lineKind" = ${"principal"} AND e."economicRole" = ${"vendor"}
        AND NOT e.future AND num_nonnulls(e."productId", e."projectId", e."offsetsExpenseId") = 0)`);
  const ids = rows.flatMap(({ lines }) => lines);
  const edited = await loadProtectedExpenseIds(db, ids, "", ids);
  return new Set(
    rows.flatMap(({ purchaseId, lines }) =>
      lines.some((id) => edited.has(id)) ? [] : [purchaseId],
    ),
  );
}

/**
 * Fold the order's other charges into the Purchase, when the printed `amounts`
 * prove which they are, or else its own several placeholders into one. Returns
 * what the receipt and the caller's checks need of the state before, why
 * nothing was joined, or null when there is nothing to join.
 */
export async function joinItemizationParts(
  tx: Database,
  actor: ActorContext,
  observation: typeof sourceOrderObservation.$inferSelect,
  input: {
    target: typeof purchase.$inferSelect;
    orderSubjects: readonly string[];
    amounts: readonly bigint[] | null;
    cardLastFour: string;
  },
) {
  const { target, amounts } = input;
  if (!amounts && !(await withSeveralPlaceholders(tx, [target.id])).size)
    return null;
  const plan = amounts
    ? await planOrderParts(tx, observation, { ...input, amounts })
    : { purchaseIds: [] };
  if ("refused" in plan) return plan;
  const { purchaseIds } = plan;
  const joint = await loadItemizationGraph(
    tx,
    target.id,
    input.orderSubjects,
    purchaseIds,
  );
  const { parts = [] } = joint;
  const [others, parties] = await Promise.all([
    digestOtherPurchases(tx, target.id, ...purchaseIds),
    partyCents(tx, withParts(joint)),
  ]);
  const [placeholder, ...further] = [joint, ...parts].flatMap(
    ({ expenses }) => expenses,
  );
  const costMinor = z.number().parse(placeholder!.costMinor);
  await joinOrderParts(
    tx,
    {
      purchaseId: target.id,
      expenseId: parseEntityId("expense", placeholder!.id),
      totalMinor: further.reduce(
        (sum, line) => sum + BigInt(z.number().parse(line.costMinor)),
        BigInt(costMinor),
      ),
    },
    {
      purchaseIds,
      expenseIds: further.map(({ id }) => parseEntityId("expense", id)),
    },
    actor,
  );
  return {
    purchaseIds,
    others,
    parties,
    before: joint,
    joined: {
      placeholderId: placeholder!.id,
      costMinor,
      partIds: purchaseIds,
      allocations: parts.flatMap((part) =>
        part.allocations.map(({ id }) => ({
          allocationId: id,
          purchaseId: part.purchase.id,
        })),
      ),
    },
  };
}

type Observation = typeof sourceOrderObservation.$inferSelect;
const heldCopyState = ({ purchaseId, extraction, factKeys }: Observation) => ({
  purchaseId,
  extraction,
  factKeys,
});
const heldCopyDigest = async (tx: Database, id: string) => {
  const [copy] = await repositoryQueries(tx)
    .select()
    .from(sourceOrderObservation)
    .where(sql`${sourceOrderObservation.id} = ${id}::uuid`);
  return digestValue({ copy: copy ? heldCopyState(copy) : null });
};

/** Booking a page again also answers the undo that holds an older reading. */
async function settleUndoneReadings(
  tx: Database,
  purchaseId: PurchaseId,
  observationId: string,
) {
  const held = await ownUndoneHolds(tx, await readItemizations(tx, purchaseId));
  if (!held.length) return [];
  const { id, sourceExternalKey: page } = sourceOrderObservation;
  const copies = await repositoryQueries(tx)
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        inArray(id, held),
        sql`${page} = (SELECT booked."sourceExternalKey" FROM ${sourceOrderObservation} booked WHERE booked.id = ${observationId}::uuid)`,
      ),
    );
  for (const copy of copies)
    await repositoryQueries(tx)
      .update(sourceOrderObservation)
      .set({ extraction: withoutBrowserReviewHold(copy.extraction) })
      .where(eq(id, copy.id));
  return copies.map((copy) => ({ copy, question: null }));
}

/**
 * The Vendor this write moved the Purchase from, when all it did was take the
 * order to the more-specific sibling store that sold it (Amazon -> Whole Foods
 * Market): either a matched cross-host saved page (`store`), or a verified
 * post-match sibling promotion proved by the stored observation's merchant or
 * linked order mail (preserving member ownership and validated order number).
 */
async function siblingMovedFrom(
  tx: Database,
  { purchase: before }: ItemizationGraph,
  { purchase: after }: ItemizationGraph,
  input: {
    purchaseId: PurchaseId;
    observationId: string;
    store?: { vendorId: string; vendorAccountId: string } | undefined;
  },
): Promise<string | undefined> {
  const from = z.string().parse(before.vendorId);
  const to = z.string().parse(after.vendorId);
  if (to === from) return undefined;
  const vendors = await loadVendorDomains(tx, [from, to]);
  const [sold, booked] = [vendors.get(to), vendors.get(from)];
  if (!sold || !booked || !isMoreSpecificSiblingVendor(sold, booked))
    return undefined;

  if (input.store && to === input.store.vendorId) {
    if (
      after.vendorAccountId === input.store.vendorAccountId &&
      before.orderId &&
      after.orderId === before.orderId
    )
      return from;
  }

  // Verified post-match promotion (e.g. bank placeholder or order on Amazon
  // promoted to Whole Foods Market from observation merchant or linked mail).
  const afterOrderId = z.string().nullable().parse(after.orderId);
  const beforeOrderId = z.string().nullable().parse(before.orderId);
  if (
    !afterOrderId ||
    (beforeOrderId !== null && afterOrderId !== beforeOrderId)
  )
    return undefined;
  const q = repositoryQueries(tx);
  const [obs] = await q
    .select({
      sourceKind: sourceOrderObservation.sourceKind,
      emailId: sourceOrderObservation.emailId,
      ledgerPartyId: sourceOrderObservation.ledgerPartyId,
      extraction: sourceOrderObservation.extraction,
    })
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, input.observationId))
    .limit(1);
  const candidate = obs?.extraction.candidate;
  if (!obs || !candidate) return undefined;
  if (canonicalOrderId(candidate.orderId) !== afterOrderId) return undefined;
  if (hasExplicitAmazonSubstoreMerchant(candidate.merchant)) return undefined;

  // Verify seller proof matches the target sibling Vendor. Mail sources must
  // verify authenticated retained mail rather than extracted merchant text alone,
  // and any explicit Amazon Fresh conflict across mail or bound observations blocks promotion.
  const isMailSource =
    obs.sourceKind === "mail_message" || obs.sourceKind === "mail_attachment";
  const mailEvidence = await resolveSiblingDomainFromOrderMails(tx, {
    vendorRow: booked,
    purchaseId: input.purchaseId,
    observationEmailId: obs.emailId,
    canonOrderId: afterOrderId,
    purchaserId: obs.ledgerPartyId,
    referenceDate:
      candidate.orderedAt ?? z.string().nullable().parse(after.date),
  });
  if (mailEvidence.conflict) return undefined;
  const boundObs = await q
    .select({ extraction: sourceOrderObservation.extraction })
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.purchaseId, input.purchaseId));
  if (
    boundObs.some((row) =>
      hasExplicitAmazonSubstoreMerchant(row.extraction.candidate?.merchant),
    )
  )
    return undefined;
  const provedDomain = isMailSource
    ? mailEvidence.domain
    : (siblingDomainFromMerchantName(candidate.merchant, booked) ??
      mailEvidence.domain);
  if (!provedDomain) return undefined;

  // Verify target account / ownership invariant so undo can restore cleanly.
  const afterAccountId = z.string().nullable().parse(after.vendorAccountId);
  if (afterAccountId) {
    if (!obs.ledgerPartyId) return undefined;
    const [acct] = await q
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(
        and(
          eq(vendorAccount.id, parseEntityId("vendorAccount", afterAccountId)),
          eq(vendorAccount.vendorId, parseEntityId("vendor", to)),
          eq(vendorAccount.ledgerPartyId, obs.ledgerPartyId),
          notDeleted(vendorAccount),
        ),
      )
      .limit(1);
    if (!acct) return undefined;
  } else if (
    !obs.ledgerPartyId ||
    after.purchaserOverrideId !== obs.ledgerPartyId ||
    (before.purchaserOverrideId !== null &&
      before.purchaserOverrideId !== obs.ledgerPartyId)
  ) {
    return undefined;
  }
  return from;
}

/**
 * Record the receipt, or return null when the write touched anything its undo
 * could not put back: the caller then rolls the whole write back.
 */
export async function recordItemization(
  tx: Database,
  actor: ActorContext,
  input: Pick<
    ItemizationReceipt,
    | "runId"
    | "requestKey"
    | "requestDigest"
    | "pageRef"
    | "commandId"
    | "mail"
    | "claimModel"
    | "readerModel"
    | "readingDigest"
    | "includedDiscount"
    | "generation"
    | "observationId"
    | "effectiveVendorId"
    | "createdExpenseIds"
    | "closedReviews"
    | "joined"
  > &
    Partial<
      Pick<
        ItemizationReceipt,
        | "closedQuestions"
        | "createdPurchase"
        | "orderLink"
        | "addedAllocationId"
        | "madeProducts"
      >
    > & {
      purchaseId: PurchaseId;
      /** The store and account of a saved page that settlement matched. Only
       * such a page may move its order there from a sibling store. */
      matchedStore?: { vendorId: string; vendorAccountId: string } | undefined;
      heldCopies: readonly {
        copy: Observation;
        question: ItemizationReceipt["heldCopies"][number]["question"];
      }[];
      orderSubjects: string[];
      before: ItemizationGraph;
      after: ItemizationGraph;
    },
): Promise<ItemizationReceipt | null> {
  const { purchaseId, before: prior, after, matchedStore, ...identity } = input;
  const heldCopies = [
    ...input.heldCopies,
    ...(await settleUndoneReadings(tx, purchaseId, input.observationId)),
  ];
  if (
    input.addedAllocationId &&
    (input.joined ||
      prior.expenses.length ||
      prior.allocations.length !== 1 ||
      prior.allocations[0]?.id !== input.addedAllocationId)
  )
    return null;
  const before = withParts(prior);
  const created = new Set(input.createdExpenseIds);
  const kept = new Set(after.expenses.map((line) => line.id));
  const retired = new Set(
    before.expenses.flatMap((line) => (kept.has(line.id) ? [] : [line.id])),
  );
  const priorAliases = new Set(before.aliases.map((alias) => alias.id));
  const createdAliasIds = after.aliases.flatMap((alias) =>
    priorAliases.has(alias.id) ? [] : [alias.id],
  );
  const own = new Set([
    input.observationId,
    ...heldCopies.map(({ copy }) => copy.id),
  ]);
  const movedFromVendorId = await siblingMovedFrom(tx, before, after, {
    purchaseId,
    observationId: input.observationId,
    store: matchedStore,
  });
  const downgradedAllocationIds = downgradedConfirmations(
    before.allocations,
    after.allocations,
    movedFromVendorId,
  );
  const fixed = (graph: ItemizationGraph) =>
    Object.entries(graph.purchase).filter(
      ([key]) =>
        !ENRICHED_FIELDS.has(key) && !(movedFromVendorId && key === "vendorId"),
    );
  if (
    !downgradedAllocationIds ||
    !same(fixed(before), fixed(after)) ||
    !same(
      without(before.expenses, retired),
      without(after.expenses, created),
    ) ||
    !same(before.transactions, after.transactions) ||
    !same(before.shipments, after.shipments) ||
    !same(before.attachments, after.attachments) ||
    !same(before.aliases, without(after.aliases, new Set(createdAliasIds))) ||
    !same(without(before.observations, own), without(after.observations, own))
  )
    return null;
  // Undo revives the placeholder and its shares, and nothing else that the
  // kernel detached or retired with it.
  const lost = (rows: ItemizationGraph["dependents"]) =>
    rows.filter(
      (entry) =>
        retired.has(entry.expenseId) &&
        entry.relation !== "ExpenseAttribution.expenseId",
    );
  if (
    !same(
      lost(before.dependents),
      lost(await loadExpenseDependents(tx, [...retired])),
    )
  )
    return null;
  const key = (state: DecisionState) => `${state.subject}\0${state.slot}`;
  const decided = new Map(before.decisions.map((state) => [key(state), state]));
  const receipt: ItemizationReceipt = {
    ...identity,
    closedQuestions: input.closedQuestions ?? [],
    receiptRef: newItemizationRef(),
    expenseShortcodes: after.expenses.flatMap((line) =>
      created.has(line.id) ? [z.string().parse(line.shortcode)] : [],
    ),
    purchaseBefore: purchaseBefore.parse(before.purchase),
    movedFromVendorId,
    ...(downgradedAllocationIds.length ? { downgradedAllocationIds } : {}),
    retiredExpenseIds: [...retired],
    retiredAttributionIds: before.attributions.flatMap((entry) =>
      retired.has(entry.expenseId) ? [entry.id] : [],
    ),
    createdAliasIds,
    observationWasLinked: before.observations.some(
      (entry) => entry.id === input.observationId,
    ),
    heldCopies: await Promise.all(
      heldCopies.map(async ({ copy, question }) => ({
        id: copy.id,
        was: heldCopyState(copy),
        afterDigest: await heldCopyDigest(tx, copy.id),
        question,
      })),
    ),
    decisionsBefore: after.decisions.flatMap((state) => {
      const was = decided.get(key(state));
      return state.subject.startsWith("expense:") || same(was, state)
        ? []
        : [
            was ?? {
              subject: state.subject,
              slot: state.slot,
              kind: null,
              value: null,
            },
          ];
    }),
    beforeDigest: restorableDigest(
      input.addedAllocationId ? unpaid(prior) : prior,
      retired,
      input.mail?.reuseExistingOrder ? input.mail.emailId : undefined,
    ),
    afterDigest: digestValue(after),
  };
  await repositoryQueries(tx)
    .insert(decision)
    .values({
      channel: "assignment",
      kind: "set",
      subject: subjectOf(purchaseId),
      slot: FIELD,
      field: FIELD,
      value: jsonSnapshot.parse(receipt),
      ...decisionActor(actor),
    });
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: purchaseId,
    action: "update",
    changes: {
      itemized: { from: null, to: receipt.receiptRef },
      ...(receipt.addedAllocationId && {
        allocationAdded: { from: null, to: receipt.addedAllocationId },
      }),
    },
  });
  return receipt;
}

/** Reserve a savepoint for explicit receipt reconciliation and its inverse. */
export const recordExplicitLumpReplacement: NonNullable<
  ReconcilePurchaseOrderOptions["recordLumpReplacement"]
> = async (
  tx,
  { observation, purchaseId, effectiveVendorId, eventKey, actor },
  apply,
) => {
  const orderSubjects = [
    eventKey,
    `purchaseEvent:${eventKey}`,
    `purchase:${purchaseId}`,
  ];
  const cannotUndo = new Error("Itemization could not be recorded");
  try {
    return await withTransactionDatabase(tx, async (savepoint) => {
      const read = () =>
        loadItemizationGraph(savepoint, purchaseId, orderSubjects);
      const before = await read();
      const shares = await splitShares(savepoint, before);
      const closedQuestions = await watchNeedsYouQuestions(savepoint, [
        purchaseId,
        ...before.expenses.map(({ id }) => id),
      ]);
      const result = await apply(savepoint);
      if (result.kind === "conservation_mismatch") return result;
      if (result.kind !== "enriched_bank_purchase") throw cannotUndo;
      const after = await read();
      if (shares !== (await splitShares(savepoint, after))) throw cannotUndo;
      const recorded = await recordItemization(savepoint, actor, {
        runId: observation.runId,
        requestKey: observation.id,
        requestDigest: observation.contentFingerprint,
        pageRef: null,
        commandId: null,
        mail: null,
        claimModel: null,
        readerModel: null,
        readingDigest: observation.checksum,
        includedDiscount: null,
        generation: observation.id,
        observationId: observation.id,
        effectiveVendorId,
        createdExpenseIds: result.createdExpenseIds,
        closedQuestions: await closedQuestions(),
        closedReviews: [],
        joined: null,
        purchaseId,
        heldCopies: [],
        orderSubjects,
        before,
        after,
      });
      if (!recorded) throw cannotUndo;
      return result;
    });
  } catch (error) {
    if (error !== cannotUndo) throw error;
    return null;
  }
};

/**
 * An explicit new request may itemize again after an undo: lift the undo's
 * protection from the placeholder. The caller rolls this back on refusal.
 */
export async function releaseUndoneItemization(
  tx: Database,
  actor: ActorContext,
  receipt: ItemizationReceipt,
): Promise<void> {
  if (!receipt.retiredExpenseIds.length) return;
  await repositoryQueries(tx)
    .insert(decision)
    .values(
      receipt.retiredExpenseIds.map((id) => ({
        channel: "assignment" as const,
        kind: "release" as const,
        subject: `expense:${id}`,
        slot: FIELD,
        field: FIELD,
        value: null,
        ...decisionActor(actor),
      })),
    );
}

const holdDigestOf = (extraction: ImportExtractionOutcome) =>
  extraction.browserReviewHold
    ? digestValue(extraction.browserReviewHold)
    : null;

const undoneHoldAliases = (extraction: ImportExtractionOutcome) => {
  const key = normalizeOrderKey(extraction.candidate?.orderId ?? "");
  return key ? [`order:${key}`] : [];
};

const UNDONE_HOLD = "Held because its itemization was undone.";
/** Whether this hold is an undo's alone, which only its member lifts. */
export const isUndoHold = ({ browserReviewHold }: ImportExtractionOutcome) =>
  browserReviewHold?.detail === UNDONE_HOLD;

/** Hold the undone order's evidence, unless something else already does. */
async function holdUndoneEvidence(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
) {
  const { extraction } = observation;
  if (isBrowserReviewHeld(extraction)) return { observation, holdDigest: null };
  const held = holdForReview(extraction, {
    detail: UNDONE_HOLD,
    aliases: undoneHoldAliases(extraction),
  });
  const [updated] = await repositoryQueries(tx)
    .update(sourceOrderObservation)
    .set({ extraction: held })
    .where(eq(sourceOrderObservation.id, observation.id))
    .returning();
  return { observation: updated!, holdDigest: holdDigestOf(held) };
}

/**
 * Whoever linked it before: once undone, where the mail's order belongs is the
 * member's to say again. The links end with the undo, so their order event
 * proves nothing. The mail stays closed only if something else settled it.
 */
export async function askAboutUndoneMail(
  tx: Database,
  actor: ActorContext,
  mail: NonNullable<ItemizationReceipt["mail"]>,
  purchaseId: PurchaseId | null,
  decided: readonly Pick<DecisionState, "subject" | "slot" | "kind">[],
) {
  const q = repositoryQueries(tx);
  const id = parseEntityId("email", mail.emailId);
  const [owner] = await q
    .select({ id: email.id, originalId: email.orderMailId })
    .from(email)
    .where(eq(email.id, id));
  const question = outcomeDecision(mail, decisionActor(actor), {
    kind: "unresolved",
    reason: "The items this mail booked were taken back.",
    category: "member_decision",
    question: "purchase_link",
  });
  const links = decided.flatMap(({ subject, slot, kind }) =>
    subject === `email:${id}` && kind === decisionKind.enum.set
      ? [{ subject, field: slot }]
      : [],
  );
  // Later than all that the undo restores.
  const at = sql`clock_timestamp()`;
  const withdrawn = [
    ...emailLinkWithdrawals(links, owner!, actor.userId),
    ...(mail.imported ? [question] : []),
  ];
  if (withdrawn.length)
    await q.insert(decision).values(withdrawn.map((row) => ({ ...row, at })));
  await reconcileEmail(tx, id);
  const { imported, linked, unrelated } = emailImportOutcome.enum;
  const { completed, unsettled } = emailStatus.enum;
  const [reopened] = await q
    .update(email)
    .set({
      status: sql`CASE WHEN ${email.status} = ${completed} THEN ${unsettled} ELSE ${email.status} END`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(email.id, id),
        eq(email.checksum, mail.checksum),
        eq(email.classification, "related"),
        notInArray(email.latestOutcome, [imported, linked, unrelated]),
      ),
    )
    .returning({ id: email.id });
  if (!reopened || !owner?.originalId) return;
  if (!mail.imported) await q.insert(decision).values({ ...question, at });
  if (purchaseId) await offerPurchases(tx, owner.originalId, [purchaseId]);
  await reconcileEmail(tx, id);
}

/** The undone receipts' evidence that still carries exactly the undo's hold. */
export async function ownUndoneHolds(
  tx: Database,
  receipts: Awaited<ReturnType<typeof readItemizations>>,
): Promise<string[]> {
  const digests = new Map<string, Set<string>>();
  for (const { receipt, holdDigest } of receipts)
    if (holdDigest)
      digests.set(
        receipt.observationId,
        (digests.get(receipt.observationId) ?? new Set()).add(holdDigest),
      );
  if (!digests.size) return [];
  const rows = await repositoryQueries(tx)
    .select({
      id: sourceOrderObservation.id,
      extraction: sourceOrderObservation.extraction,
    })
    .from(sourceOrderObservation)
    .where(inArray(sourceOrderObservation.id, [...digests.keys()]))
    .for("update");
  return rows.flatMap(({ id, extraction }) => {
    const hold = extraction.browserReviewHold;
    if (!hold) return [];
    // A later visit adds the page's addresses to the hold it finds.
    const { aliases: _found, ...rest } = hold;
    const aliases = undoneHoldAliases(extraction);
    const asHeld = aliases.length ? { ...rest, aliases } : rest;
    return [hold, asHeld].some((one) => digests.get(id)?.has(digestValue(one)))
      ? [id]
      : [];
  });
}

/** The store an undo takes the order back to, with its account there. Either
 * may have been deleted or merged away since. */
async function lockFormerStore(
  tx: Database,
  { movedFromVendorId, purchaseBefore: was, observationId }: ItemizationReceipt,
): Promise<VendorId | null> {
  if (!movedFromVendorId) return null;
  const q = repositoryQueries(tx);
  const id = parseEntityId("vendor", movedFromVendorId);
  const stores = await q
    .select({ id: vendor.id })
    .from(vendor)
    .where(and(eq(vendor.id, id), notDeleted(vendor)))
    .for("share");
  const accounts = was.vendorAccountId
    ? await q
        .select({ id: vendorAccount.id })
        .from(vendorAccount)
        .where(
          and(
            eq(
              vendorAccount.id,
              parseEntityId("vendorAccount", was.vendorAccountId),
            ),
            eq(vendorAccount.vendorId, id),
            sql`${vendorAccount.ledgerPartyId} = (SELECT ${sourceOrderObservation.ledgerPartyId}
               FROM ${sourceOrderObservation} WHERE ${sourceOrderObservation.id} = ${observationId}::uuid)`,
            notDeleted(vendorAccount),
          ),
        )
        .for("share")
    : [];
  if (!stores.length || (was.vendorAccountId && !accounts.length))
    return constraintViolation(
      "The store or account this order was at before is gone. Undo is refused.",
    );
  return id;
}

/** Whether one charge of the exact total is all that was ever paid. */
function isPaidByOneCharge(graph: ItemizationGraph) {
  const { purchase: bought, allocations, transactions } = graph;
  return (
    allocations.length === 1 &&
    transactions.length === 1 &&
    [...allocations, ...transactions].every(
      ({ amountMinor }) => amountMinor === bought.statedTotalMinor,
    )
  );
}
const unpaid = (graph: ItemizationGraph): ItemizationGraph => ({
  ...graph,
  allocations: [],
  transactions: [],
});

async function restoreItemizationExpensesAndAllocations(
  tx: Database,
  actor: ActorContext,
  receipt: ItemizationReceipt,
  partIds: readonly PurchaseId[],
  retired: readonly ExpenseId[],
  now: Date,
): Promise<void> {
  const q = repositoryQueries(tx);
  const created = receipt.createdExpenseIds.map((id) =>
    parseEntityId("expense", id),
  );
  if (created.length) {
    await q
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, created));
    await softDeleteEntityRows(tx, "expense", created, now);
  }
  await restoreFoldedPurchases(tx, {
    purchaseIds: [...partIds],
    redirects: [],
    expenseIds: [...retired],
    now,
  });
  if (receipt.joined) {
    await q
      .update(expense)
      .set({ cost: BigInt(receipt.joined.costMinor) })
      .where(
        eq(expense.id, parseEntityId("expense", receipt.joined.placeholderId)),
      );
    const updates = receipt.joined.allocations.map((entry) => ({
      ...entry,
      purchaseId: parseEntityId("purchase", entry.purchaseId),
    }));
    await restoreSettlementAllocations(tx, { updates }, actor);
  }
  if (receipt.addedAllocationId) {
    await restoreSettlementAllocations(
      tx,
      { removeAllocationIds: [receipt.addedAllocationId] },
      actor,
    );
  }
  if (receipt.retiredAttributionIds.length) {
    await q
      .update(expenseAttribution)
      .set({ deletedAt: null, updatedAt: now })
      .where(
        sql`${expenseAttribution.id}::text = ANY(${textArrayParam(receipt.retiredAttributionIds)})`,
      );
  }
  if (receipt.createdAliasIds.length) {
    await q
      .update(entityExternalId)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(entityExternalId.id, receipt.createdAliasIds));
  }
}

async function restoreItemizationPurchaseRow(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  receipt: ItemizationReceipt,
  now: Date,
): Promise<VendorId | null> {
  const was = receipt.purchaseBefore;
  const formerVendorId = await lockFormerStore(tx, receipt);
  await updatePurchaseRowWithOrderIdentity(tx, purchaseId, {
    ...(formerVendorId && { vendorId: formerVendorId }),
    orderId: was.orderId,
    statedTotal:
      was.statedTotalMinor === null ? null : BigInt(was.statedTotalMinor),
    vendorAccountId: was.vendorAccountId
      ? parseEntityId("vendorAccount", was.vendorAccountId)
      : null,
    date: was.date,
    purchaserOverrideId: was.purchaserOverrideId
      ? parseEntityId("ledgerParty", was.purchaserOverrideId)
      : null,
    notes: was.notes,
    spendingCategoryId:
      was.spendingCategoryId == null
        ? was.spendingCategoryId
        : parseEntityId("spendingCategory", was.spendingCategoryId),
    spendingCategoryOrigin: was.spendingCategoryOrigin,
    updatedAt: now,
  });
  const restoreAllocationIds = (receipt.downgradedAllocationIds ?? []).filter(
    (allocationId) => allocationId !== receipt.addedAllocationId,
  );
  if (restoreAllocationIds.length) {
    await restoreSettlementAllocations(
      tx,
      {
        updates: restoreAllocationIds.map((allocationId) => ({
          allocationId,
          confirmsMerchant: true,
        })),
      },
      actor,
    );
  }
  return formerVendorId;
}

async function restoreItemizationObservationsAndReviews(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  receipt: ItemizationReceipt,
  current: ItemizationGraph,
): Promise<string | null> {
  const q = repositoryQueries(tx);
  let holdDigest: string | null = null;
  const linkedTo = receipt.observationWasLinked ? purchaseId : null;
  const [unbound] = await q
    .update(sourceOrderObservation)
    .set({ purchaseId: linkedTo })
    .where(eq(sourceOrderObservation.id, receipt.observationId))
    .returning();
  if (unbound) {
    const heldEvidence = await holdUndoneEvidence(tx, unbound);
    const { observation } = heldEvidence;
    ({ holdDigest } = heldEvidence);
    await recordUndoneOrder(tx, actor, observation.extraction.candidate, {
      purchaseId,
      receiptRef: receipt.receiptRef,
      vendorId: receipt.effectiveVendorId,
      ledgerPartyId: observation.ledgerPartyId,
      totalMinor: z
        .number()
        .nullable()
        .parse(current.purchase.statedTotalMinor),
      date: z.string().nullable().parse(current.purchase.date),
    });
    await syncObservationFactKeys(tx, observation, {
      effectiveVendorId: parseEntityId("vendor", receipt.effectiveVendorId),
      purchaseId: linkedTo,
    });
  }
  for (const { id, was: held, question } of receipt.heldCopies) {
    await q
      .update(sourceOrderObservation)
      .set({
        ...held,
        purchaseId: held.purchaseId
          ? parseEntityId("purchase", held.purchaseId)
          : null,
      })
      .where(sql`${sourceOrderObservation.id} = ${id}::uuid`);
    if (question) await reopenNeedsYouQuestion(tx, question);
  }
  for (const question of receipt.closedQuestions) {
    await reopenNeedsYouQuestion(tx, question);
  }
  await reopenImportReviews(tx, receipt.closedReviews);
  return holdDigest;
}

async function recordUndoneDecisionsAndReconcileEmails(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  receipt: ItemizationReceipt,
  retired: readonly ExpenseId[],
  holdDigest: string | null,
) {
  const q = repositoryQueries(tx);
  const by = decisionActor(actor);
  await q.insert(decision).values([
    ...receipt.decisionsBefore.map((state) => ({
      channel: "assignment" as const,
      subject: state.subject,
      slot: state.slot,
      field: state.slot,
      kind: state.kind ?? ("release" as const),
      value: state.value,
      ...by,
      ...state.by,
    })),
    ...retired.map((id) => ({
      channel: "assignment" as const,
      subject: `expense:${id}`,
      slot: FIELD,
      field: FIELD,
      kind: "set" as const,
      value: { undoneReceiptRef: receipt.receiptRef },
      ...by,
    })),
    undoneMark(actor, purchaseId, {
      receiptRef: receipt.receiptRef,
      holdDigest,
    }),
  ]);
  if (receipt.createdMailEventIds?.length) {
    await q
      .delete(orderMailEvent)
      .where(
        sql`${orderMailEvent.id} = ANY(${uuidArrayParam(receipt.createdMailEventIds)})`,
      );
  }
  const emailIds = new Set(
    receipt.decisionsBefore.flatMap(({ subject }) =>
      subject.startsWith("email:") ? [subject.slice("email:".length)] : [],
    ),
  );
  const allReceiptMails = [
    ...(receipt.mail ? [receipt.mail] : []),
    ...(receipt.extraMails ?? []),
  ];
  for (const entry of allReceiptMails) emailIds.add(entry.emailId);
  for (const emailId of emailIds) await reconcileEmail(tx, emailId);
  return allReceiptMails;
}

async function finalizeUndoneItemization(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  receipt: ItemizationReceipt,
  current: ItemizationGraph,
  partIds: readonly PurchaseId[],
  formerVendorId: VendorId | null,
  now: Date,
): Promise<void> {
  if (receipt.createdPurchase) {
    // The graph above covers what hangs on its lines, but not all of these.
    if (await hasUnsupportedDonorDependencies(tx, [purchaseId], [])) {
      constraintViolation(
        "A utility bill, shipment, stock, or another record is linked to this purchase. Unlink it first, then undo.",
      );
    }
    await dismissNeedsYouForRecord(tx, "purchase", purchaseId);
    await softDeletePurchasesWithOrderIdentity(tx, [purchaseId], now);
    await softDeleteEntityRows(tx, "purchase", [purchaseId], now);
  }
  await withTransaction(tx, (inner) =>
    refreshPurchaseReadSnapshots(inner, [purchaseId, ...partIds]),
  );
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: purchaseId,
    action: "update",
    changes: {
      ...(receipt.addedAllocationId && {
        allocationAdded: { from: receipt.addedAllocationId, to: null },
      }),
      itemizationUndone: { from: receipt.receiptRef, to: null },
      ...(formerVendorId && {
        vendorId: {
          from: z.string().parse(current.purchase.vendorId),
          to: formerVendorId,
        },
      }),
      ...(receipt.createdPurchase && {
        deletedAt: { from: null, to: now.toISOString() },
      }),
    },
  });
}

/**
 * Put the placeholder back exactly as it stood. Refuses when anything that
 * hangs off the Purchase changed since, but for the charge that then paid
 * exactly what was itemized: it changed none of that, and stays. Afterwards the order itself is marked
 * undone for this member and store, its evidence held and the placeholder
 * protected: no replay, release or new evidence books it again by itself. A
 * Purchase made for the order goes with it, unless a payment has joined it or
 * another record names it.
 */
export async function undoPurchaseItemization(
  db: Database,
  actor: ActorContext,
  input: { purchaseId: PurchaseId; receiptRef: string },
): Promise<{ replayed: boolean }> {
  const { purchaseId } = input;
  return withMoneyLock(db, async (tx) => {
    const receipts = await readItemizations(tx, purchaseId);
    const found = receipts.find(
      (entry) => entry.receipt.receiptRef === input.receiptRef,
    );
    if (!found) {
      return constraintViolation("This purchase has no such itemization.");
    }
    if (found.undone) return { replayed: true };
    const { receipt } = found;
    const partIds = (receipt.joined?.partIds ?? []).map((id) =>
      parseEntityId("purchase", id),
    );
    const load = () =>
      loadItemizationGraph(tx, purchaseId, receipt.orderSubjects, partIds);
    const current = await load();
    const copies = await Promise.all(
      receipt.heldCopies.map(({ id }) => heldCopyDigest(tx, id)),
    );
    const isAsLeft = (graph: ItemizationGraph) =>
      digestValue(graph) === receipt.afterDigest;
    const paidSince =
      !receipt.createdPurchase &&
      !isAsLeft(current) &&
      isPaidByOneCharge(current) &&
      isAsLeft(unpaid(current));
    if (
      !(isAsLeft(current) || paidSince) ||
      receipt.heldCopies.some((copy, at) => copy.afterDigest !== copies[at])
    ) {
      return constraintViolation(
        "The purchase, its items, payments or sources changed after the itemization. Undo or review those changes first.",
      );
    }

    const now = new Date();
    const retired = receipt.retiredExpenseIds.map((id) =>
      parseEntityId("expense", id),
    );
    await restoreItemizationExpensesAndAllocations(
      tx,
      actor,
      receipt,
      partIds,
      retired,
      now,
    );
    const formerVendorId = await restoreItemizationPurchaseRow(
      tx,
      actor,
      purchaseId,
      receipt,
      now,
    );
    const holdDigest = await restoreItemizationObservationsAndReviews(
      tx,
      actor,
      purchaseId,
      receipt,
      current,
    );
    const allReceiptMails = await recordUndoneDecisionsAndReconcileEmails(
      tx,
      actor,
      purchaseId,
      receipt,
      retired,
      holdDigest,
    );

    const restored = await load();
    if (
      restorableDigest(
        paidSince ? unpaid(restored) : restored,
        new Set(receipt.retiredExpenseIds),
        receipt.mail?.reuseExistingOrder ? receipt.mail.emailId : undefined,
      ) !== receipt.beforeDigest
    ) {
      return constraintViolation(
        "The itemization could not be put back exactly, so nothing was undone.",
      );
    }
    for (const entry of allReceiptMails) {
      if (entry.imported || entry.status === emailStatus.enum.unsettled) {
        await askAboutUndoneMail(
          tx,
          actor,
          entry,
          receipt.createdPurchase ? null : purchaseId,
          current.decisions,
        );
      }
    }

    await finalizeUndoneItemization(
      tx,
      actor,
      purchaseId,
      receipt,
      current,
      partIds,
      formerVendorId,
      now,
    );
    return { replayed: false };
  });
}
