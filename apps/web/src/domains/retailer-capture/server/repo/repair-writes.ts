import {
  browserRepairUndoRecord,
  repairWritesLabel,
  type PurchaseRunRepairWrite,
  type RunRepairWrite,
} from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type PurchaseShortcode,
  type RunId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  readRunProductResearchWrites,
  scheduledProductCapture,
} from "~/domains/product/server/repo/product-research-facts";
import { readReceiptRepairs } from "~/domains/purchase-import/server/repo/receipt-repair-receipt";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  itemizationWrite,
  readItemizations,
  readRunItemizations,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  decisionCurrentState,
  expense,
  purchase,
  run,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { jsonSnapshot } from "~/server/lib/canonical-json";

import type { CaptureMember } from "./grants";
import { ownedByReceipt } from "./purchase-scope";
import { readRunAsks } from "./repair-ask";

/**
 * The receipts of a repair Run's direct writes, except itemizations, which
 * keep their own. One Decision slot holds one receipt: `set` once written,
 * `none` with the same receipt once undone.
 */
const SUBJECT = "repairWrite";
const bookingTimes = z.object({
  purchase: z.iso.datetime(),
  expense: z.iso.datetime(),
});
type BookingTimes = z.output<typeof bookingTimes>;
const productBookingTransition = z.object({
  before: bookingTimes,
  after: bookingTimes,
  auditIds: z.array(z.uuid()),
  decisionIds: z.array(z.uuid()),
});

export async function readProductBookingTimes(
  db: Database,
  purchaseId: PurchaseId,
  expenseId: string,
): Promise<BookingTimes> {
  const [row] = await repositoryQueries(db)
    .select({
      purchase: purchase.updatedAt,
      expense: expense.updatedAt,
    })
    .from(purchase)
    .innerJoin(expense, eq(expense.purchaseId, purchase.id))
    .where(
      and(eq(purchase.id, purchaseId), sql`${expense.id} = ${expenseId}::uuid`),
    );
  return {
    purchase: row!.purchase.toISOString(),
    expense: row!.expense.toISOString(),
  };
}

const repairWrite = z.object({
  receiptRef: z.string(),
  kind: z.enum([
    "fill_from_billing",
    "save_order_page",
    "link_products",
    "save_product_cover",
  ]),
  runId: z.string(),
  requestKey: z.string(),
  requestDigest: z.string(),
  generation: z.string(),
  /** The page that proved the write, the read that stored it, and the model
   * of the Run. */
  pageRef: z.string(),
  commandId: z.string(),
  model: z.string().nullable(),
  purchaseId: z.string(),
  /** The itemization that brought it, whose undo takes it back as well. */
  booking: z.string().optional(),
  /** The receipt lookup permitted the starter to repair another purchaser's Product link. */
  sharedReceiptProduct: z
    .object({
      starter: z.string(),
      purchaser: z.string(),
    })
    .optional(),
  /** The two timestamp transitions this Product link made on its original booking. */
  receiptProductBooking: z
    .object({
      importRef: z.string(),
      link: productBookingTransition,
      undo: productBookingTransition.optional(),
    })
    .optional(),
  /** What the write replaced and what it left, for undo to compare. */
  undo: browserRepairUndoRecord,
  /** The line a link changed, its own decisions before that, and which
   * decisions stood right after. */
  line: z
    .object({
      expenseId: z.string(),
      decisionsAfter: z.array(z.string().nullable()),
      /** A Product it created with its codes and listing, or the listing it
       * saved on another, as it left them. */
      createdRows: z.array(
        z.object({ id: z.string(), row: z.record(z.string(), z.json()) }),
      ),
      decisionsBefore: z.array(
        z.object({
          subject: z.string(),
          slot: z.string(),
          kind: decisionKind.nullable(),
          value: z.json(),
          actorKind: decisionActorKind.optional(),
          actorId: z.string().nullable().optional(),
        }),
      ),
    })
    .optional(),
});
export type RepairWrite = z.output<typeof repairWrite>;

const repairWriteScope = (where?: SQL) =>
  and(
    eq(decisionCurrentState.subjectType, SUBJECT),
    eq(decisionCurrentState.channel, decisionChannel.enum.assignment),
    eq(decisionCurrentState.field, SUBJECT),
    where,
  );

const parseRepairWriteState = (row: {
  kind: string;
  value: unknown;
  at: Date;
}) => ({
  receipt: repairWrite.parse(row.value),
  undone: row.kind === decisionKind.enum.none,
  /** When it was written or, once undone, undone. */
  at: row.at,
});

async function findRepairWrite(tx: Database, where: SQL | undefined) {
  const rows = await repositoryQueries(tx)
    .select({
      kind: decisionCurrentState.kind,
      value: decisionCurrentState.value,
      at: decisionCurrentState.at,
    })
    .from(decisionCurrentState)
    .where(repairWriteScope(where))
    .orderBy(desc(decisionCurrentState.at), desc(decisionCurrentState.slot));
  return rows.map(parseRepairWriteState);
}

/** The receipts with these values, such as a Run's own under a request key. */
export const findRepairWrites = (
  tx: Database,
  {
    runId,
    ...values
  }: { runId?: RunId } & Partial<
    Pick<
      RepairWrite,
      | "kind"
      | "requestKey"
      | "purchaseId"
      | "receiptRef"
      | "generation"
      | "booking"
    >
  > & { undo?: Partial<RepairWrite["undo"]> },
) =>
  findRepairWrite(
    tx,
    and(
      runId && eq(decisionCurrentState.subjectKey, runId),
      sql`${decisionCurrentState.value} @> ${JSON.stringify(values)}::jsonb`,
    ),
  );

const repairHistoryRow = z.object({
  kind: z.string(),
  value: z.unknown(),
  writtenAt: z.coerce.date(),
  writtenBy: z.string().nullable(),
  undoneAt: z.coerce.date().nullable(),
  undoneBy: z.string().nullable(),
});

/**
 * Every repair-write receipt for a Purchase (and absorbed Purchases when
 * requested), with both its original write timestamp and any later undo from
 * the append-only `"Decision"` log in one indexed statement.
 */
export async function readRepairWriteHistory(
  tx: Database,
  purchaseId: PurchaseId,
  options?: { includeAbsorbed?: boolean },
) {
  const purchaseMatch = options?.includeAbsorbed
    ? sql`("DecisionCurrentState".value->>'purchaseId') IN (
        SELECT own.id::text FROM "Entity" own
        WHERE own.id = ${purchaseId}::uuid OR own."mergedIntoId" = ${purchaseId}::uuid)`
    : sql`("DecisionCurrentState".value->>'purchaseId') = ${purchaseId}::text`;
  const rows = await repositoryQueries(tx).execute(
    sql`WITH current_writes AS (
      SELECT "DecisionCurrentState".subject, "DecisionCurrentState".channel,
        "DecisionCurrentState".slot, "DecisionCurrentState".kind,
        "DecisionCurrentState".value, "DecisionCurrentState".at,
        "DecisionCurrentState"."actorId"
      FROM "DecisionCurrentState"
      WHERE ${repairWriteScope(purchaseMatch)}
    )
    SELECT c.kind, c.value,
      ${isoTimestampSql(sql`coalesce(written.at, c.at)`)} AS "writtenAt",
      coalesce(written."actorId", c."actorId") AS "writtenBy",
      ${isoTimestampSql(sql`CASE WHEN c.kind = ${decisionKind.enum.none} THEN c.at END`)} AS "undoneAt",
      CASE WHEN c.kind = ${decisionKind.enum.none} THEN c."actorId" END AS "undoneBy"
    FROM current_writes c
    LEFT JOIN LATERAL (
      SELECT h.at, h."actorId" FROM "Decision" h
      WHERE h.subject = c.subject AND h.channel = c.channel AND h.slot = c.slot
        AND h.kind = ${decisionKind.enum.set}
      ORDER BY h.at DESC, h.id DESC LIMIT 1
    ) written ON true
    ORDER BY coalesce(written.at, c.at) DESC, c.slot DESC`,
    "objects",
  );
  return repairHistoryRow
    .array()
    .parse(rows)
    .map((entry) => {
      const state = parseRepairWriteState({
        kind: entry.kind,
        value: entry.value,
        at: entry.writtenAt,
      });
      return {
        receipt: state.receipt,
        at: entry.writtenAt,
        actorId: entry.writtenBy,
        undone: state.undone,
        undoneAt: entry.undoneAt,
        undoneBy: entry.undoneBy,
      };
    });
}

/** Everything a repair Run changed directly, for its member to undo. */
export async function readRunRepairWrites(
  db: Database,
  runId: RunId,
  owner?: CaptureMember,
): Promise<RunRepairWrite[]> {
  if (owner) {
    const [own] = await repositoryQueries(db)
      .select({ id: run.id })
      .from(run)
      .where(
        and(
          eq(run.id, runId),
          eq(run.actorUserId, owner.userId),
          eq(run.ledgerPartyId, owner.ledgerPartyId),
          or(eq(run.purpose, "purchase_repair"), scheduledProductCapture()),
        ),
      );
    if (!own) return [];
  }
  const [receipts, itemizations, writes, facts] = await Promise.all([
    readReceiptRepairs(db, { parentRunId: runId }),
    readRunItemizations(db, runId),
    findRepairWrite(db, eq(decisionCurrentState.subjectKey, runId)),
    readRunProductResearchWrites(db, runId),
  ]);
  return [
    // Its Mail Run booked these, but the member started this one.
    ...receipts.map(({ receiptRef, purchaseId, itemCount, undone }) => ({
      kind: "itemize_purchase" as const,
      receiptRef,
      purchaseShortcode: purchaseId,
      itemCount,
      undone,
    })),
    ...itemizations,
    ...writes.map(shownWrite),
    ...facts,
  ];
}

/** What Capture says of a Run without a report: what it saved, or its task. */
export async function repairSummary(
  db: Database,
  {
    id,
    status,
    notes,
  }: Pick<typeof run.$inferSelect, "id" | "status" | "notes">,
): Promise<string | null> {
  if (status !== "completed") return notes;
  return repairWritesLabel(await readRunRepairWrites(db, id)) ?? notes;
}

/** What a member can still take back on a purchase, newest first. Nothing for
 * anyone `undoRepairWrite` would refuse as not its owner. A one-off receipt is
 * left to `previewImportUndo`, which offers it whole. */
export async function readUndoableWrites(
  db: Database,
  ledgerPartyId: LedgerPartyId,
  code: PurchaseShortcode,
): Promise<PurchaseRunRepairWrite[]> {
  const [own] = await repositoryQueries(db)
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        eq(purchase.shortcode, code),
        notDeleted(purchase),
        ownedByReceipt({ ledgerPartyId: sql`${ledgerPartyId}` }),
      ),
    );
  if (!own) return [];
  const [writes, itemizations, receiptRepairs] = await Promise.all([
    findRepairWrites(db, { purchaseId: own.id }),
    readItemizations(db, own.id),
    readReceiptRepairs(db, { purchaseId: own.id }),
  ]);
  const sealed = new Set(receiptRepairs.map(({ receiptRef }) => receiptRef));
  return [
    ...writes
      .filter(({ receipt, undone }) => !undone && !receipt.sharedReceiptProduct)
      .map((entry) => ({ at: entry.at, write: shownWrite(entry) })),
    ...itemizations
      .filter(
        ({ receipt, undone }) =>
          !undone &&
          !receipt.mail?.reuseExistingOrder &&
          !sealed.has(receipt.receiptRef),
      )
      .map((entry) => ({ at: entry.at, write: itemizationWrite(code, entry) })),
  ]
    .sort((left, right) => right.at.getTime() - left.at.getTime())
    .map(({ write }) => write);
}

/** A receipt as its member sees it. */
function shownWrite({
  receipt,
  undone,
}: {
  receipt: RepairWrite;
  undone: boolean;
}): PurchaseRunRepairWrite {
  const { kind, receiptRef, undo } = receipt;
  const shared = {
    receiptRef,
    purchaseShortcode: parseShortcodeFor(
      "purchase",
      undo.purchaseShortcode ?? "",
    ),
    undone,
  };
  if (kind === "fill_from_billing")
    return { kind, ...shared, itemCount: 1 as const };
  if (kind === "save_product_cover")
    return { kind, ...shared, productShortcode: productOf(receipt) };
  return kind === "link_products"
    ? {
        kind,
        ...shared,
        ...linkedLine(receipt),
        ...(undo.before?.productShortcode === undo.productShortcode && {
          pageOnly: true as const,
        }),
      }
    : { kind, ...shared, orderId: undo.after?.orderId ?? "" };
}

/** Whether this dispatch of a repair Run saved something or, unless `asks` is
 * off, asked its member, also when either has since been undone or answered. */
export async function repairLeftWork(
  tx: Database,
  runId: RunId,
  generation: string,
  { asks = true } = {},
) {
  const [items, writes, asked, facts] = await Promise.all([
    readRunItemizations(tx, runId, generation),
    findRepairWrites(tx, { runId, generation }),
    asks ? readRunAsks(tx, runId, generation) : [],
    readRunProductResearchWrites(tx, runId, generation),
  ]);
  return items.length + writes.length + asked.length + facts.length > 0;
}

export const productOf = ({ undo }: RepairWrite) =>
  parseShortcodeFor("product", undo.productShortcode ?? "");
export const linkedLine = (receipt: RepairWrite) => ({
  expenseShortcode: parseShortcodeFor(
    "expense",
    receipt.undo.expenseShortcode ?? "",
  ),
  productShortcode: productOf(receipt),
});

async function fileReceipt(
  tx: Database,
  actor: ActorContext,
  receipt: RepairWrite,
  kind: "set" | "none",
) {
  // Two kinds of write on one purchase may use the same request key.
  const record =
    receipt.kind === "save_product_cover"
      ? receipt.undo.productShortcode
      : (receipt.line?.expenseId ?? receipt.purchaseId);
  const journal = () =>
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: parseEntityId("purchase", receipt.purchaseId),
      action: "update",
      changes: {
        repairWrite:
          kind === "set"
            ? { from: null, to: receipt.receiptRef }
            : { from: receipt.receiptRef, to: null },
      },
    });
  const { receiptProductBooking: booking } = receipt;
  let stored = receipt;
  if (booking) {
    const { auditIds } = await withAuditReceipts(journal);
    const transition = kind === "set" ? booking.link : booking.undo;
    if (!transition)
      throw new Error("The receipt has no Product undo transition.");
    stored = {
      ...receipt,
      receiptProductBooking: {
        ...booking,
        [kind === "set" ? "link" : "undo"]: {
          ...transition,
          auditIds: [...transition.auditIds, ...auditIds],
        },
      },
    };
  }
  await repositoryQueries(tx)
    .insert(decision)
    .values({
      channel: "assignment",
      kind,
      subject: `${SUBJECT}:${receipt.runId}`,
      slot: `${receipt.requestKey}:${record}`,
      field: SUBJECT,
      value: jsonSnapshot.parse(stored),
      // Not when the transaction began: it may have waited for the money lock.
      at: sql`clock_timestamp()`,
      ...decisionActor(actor),
    });
  if (!booking) await journal();
  return stored;
}

export async function recordRepairWrite(
  tx: Database,
  actor: ActorContext,
  write: Omit<RepairWrite, "receiptRef">,
): Promise<RepairWrite> {
  const receipt = {
    ...write,
    receiptRef: `repair_${crypto.randomUUID().replaceAll("-", "")}`,
  };
  const stored = await fileReceipt(tx, actor, receipt, "set");
  await repositoryQueries(tx)
    .update(run)
    .set({ updated: sql`${run.updated} + 1` })
    .where(eq(run.id, parseEntityId("run", write.runId)));
  return stored;
}

export const recordRepairUndo = (
  tx: Database,
  actor: ActorContext,
  receipt: RepairWrite,
) => fileReceipt(tx, actor, receipt, "none");
