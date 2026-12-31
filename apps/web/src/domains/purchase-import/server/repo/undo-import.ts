import type { ActorContext } from "@cubby/schemas/context";
import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type PurchaseShortcode,
  type RunId,
  type UserId,
} from "@cubby/schemas/identifiers";
import { commitPurchaseImportOut } from "@cubby/schemas/purchase-import";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  notInArray,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import { expenseReceiptRow } from "~/domains/expense/server/repo/helpers";
import { removeMadeProducts } from "~/domains/product/server/repo/repair-products";
import { acceptedOrders } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { recordUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  askAboutUndoneMail,
  loadItemizationGraph,
  readItemizations,
  undoneMark,
  undoPurchaseItemization,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { purchaseDigestRow } from "~/domains/purchase/server/policy/purchase-points";
import { deletePurchases } from "~/domains/purchase/server/repo/purchase";
import { proposalLinksOn } from "~/domains/retailer-capture/server/repo/order-number-guard";
import { ownedByReceipt } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { findRepairWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import { loadRunController } from "~/domains/run/server/repo/control-scope";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import { distinctWebsiteDomain } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  email,
  entityExternalId,
  expense,
  financialTransactionAllocation,
  purchase,
  run,
  runOperation,
  shipment,
  shopOrder,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffold-loader";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { getEntityConnections } from "~/server/generic/entity-links/repo/entity-edge-source";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";
import { isDirectMember } from "~/server/lib/member-actor";

import { receiptRepairRefused } from "./receipt-repair-handoff";
import {
  receiptRepairUndo,
  type ReceiptRepairUndo,
} from "./receipt-repair-receipt";

const receipt = commitPurchaseImportOut.extend({
  auditIds: z.array(z.string()),
  undoDigest: z.string(),
  repairUndo: receiptRepairUndo.optional(),
});
const changed = () =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    "This import has changed. Review the purchase and its linked records instead.",
  );

const bookingDigest = (
  record: typeof purchase.$inferSelect,
  lines: readonly (typeof expense.$inferSelect)[],
) =>
  sha256Hex(
    JSON.stringify(
      [purchaseDigestRow(record), lines.map(expenseReceiptRow)],
      (_, v: unknown) => (typeof v === "bigint" ? String(v) : v),
    ),
  );

// Fingerprint the booking's rows before any subsequent work can touch them.
async function bookingRows(
  db: Database,
  code: PurchaseShortcode,
  lock: boolean,
) {
  const q = getDb(db);
  const target = q
    .select()
    .from(purchase)
    .where(and(eq(purchase.shortcode, code), isNull(purchase.deletedAt)));
  const [record] = lock ? await target.for("update") : await target;
  if (!record) return null;
  const rows = q
    .select()
    .from(expense)
    .where(eq(expense.purchaseId, record.id))
    .orderBy(expense.id)
    .limit(27);
  const lines = lock ? await rows.for("update") : await rows;
  const active = lines.filter(
    (
      row,
    ): row is (typeof lines)[number] & {
      cost: NonNullable<(typeof lines)[number]["cost"]>;
    } => !row.deletedAt && row.cost !== null,
  );
  const liveCount = lines.filter(({ deletedAt }) => !deletedAt).length;
  if (
    !liveCount ||
    active.length !== liveCount ||
    lines.length > 26 ||
    active.length > 25
  )
    return null;
  return {
    record,
    lines: active,
    allLines: lines,
    digest: await bookingDigest(record, lines),
    hasRetiredLines: lines.length !== active.length,
  };
}

export async function importUndoReceipt(
  db: Database,
  result: z.infer<typeof commitPurchaseImportOut>,
  repair?: Pick<
    ReceiptRepairUndo,
    | "emailId"
    | "observationId"
    | "checksum"
    | "receiptRef"
    | "purchaserPartyId"
    | "reused"
    | "itemCount"
    | "before"
    | "madeProducts"
  >,
) {
  const [item] = result.items;
  const rows =
    result.items.length === 1 &&
    item?.purchaseId &&
    (item.outcome === "created" || repair?.reused) &&
    !item.findingCount
      ? await bookingRows(db, item.purchaseId, false)
      : null;
  if (!repair)
    return rows && !rows.hasRetiredLines ? { undoDigest: rows.digest } : {};
  if (!rows || (rows.hasRetiredLines && !repair.reused))
    throw receiptRepairRefused("The order has no supported undo.");
  const { record, digest } = rows;
  const isNew = (createdAt: AnyColumn) =>
    sql`${createdAt} >= transaction_timestamp()`;
  const [created] = await getDb(db)
    .select({
      createdAccountId: vendorAccount.id,
      createdVendorId: vendor.id,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        isNew(vendorAccount.createdAt),
      ),
    )
    .leftJoin(
      vendor,
      and(eq(vendor.id, purchase.vendorId), isNew(vendor.createdAt)),
    )
    .where(eq(purchase.id, record.id));
  const effects = {
    ...repair,
    createdAccountId: created?.createdAccountId ?? undefined,
    createdVendorId: created?.createdVendorId ?? undefined,
  };
  const graph = await repairGraph(db, record.id, effects);
  const { booking } = graph;
  if (
    !repair.reused &&
    (booking.attachments.length ||
      booking.observations.some(({ id }) => id !== repair.observationId) ||
      booking.shipments.some(({ id }) => id !== repair.before.shipment?.id) ||
      graph.otherAllocations.length ||
      booking.emailLinks.some(
        (link) =>
          !z.object({ emailId: z.literal(repair.emailId) }).safeParse(link)
            .success,
      ))
  )
    throw receiptRepairRefused(
      "Additional effects prevent a safe undo of this receipt.",
    );
  return {
    undoDigest: digest,
    repairUndo: { ...effects, graphDigest: await repairDigest(graph) },
  };
}

/** Everything the repair booked or linked, as it stands now. */
async function repairGraph(
  db: Database,
  purchaseId: PurchaseId,
  repair: Pick<
    ReceiptRepairUndo,
    "emailId" | "createdAccountId" | "createdVendorId"
  >,
  lock = false,
) {
  const q = getDb(db);
  const accountRow = q
    .select()
    .from(vendorAccount)
    .where(
      and(
        sql`${vendorAccount.id} = ${repair.createdAccountId ?? null}::uuid`,
        notDeleted(vendorAccount),
      ),
    );
  const vendorRow = q
    .select()
    .from(vendor)
    .where(
      and(
        sql`${vendor.id} = ${repair.createdVendorId ?? null}::uuid`,
        notDeleted(vendor),
      ),
    );
  const [
    booking,
    shops,
    [original],
    otherAllocations,
    [createdAccount],
    [createdVendor],
    writes,
  ] = await Promise.all([
    loadItemizationGraph(db, purchaseId, [`purchase:${purchaseId}`]),
    q
      .select()
      .from(shopOrder)
      .where(
        and(eq(shopOrder.linkedPurchaseId, purchaseId), notDeleted(shopOrder)),
      )
      .orderBy(shopOrder.id),
    q
      .select({
        checksum: email.checksum,
        status: email.status,
        source: email.orderMailId,
        run: email.runId,
        outcome: email.latestOutcome,
        classification: email.classification,
      })
      .from(email)
      .where(
        and(
          eq(email.id, parseEntityId("email", repair.emailId)),
          notDeleted(email),
        ),
      ),
    q
      .execute<{ id: string }>(sql`
      SELECT peer.id FROM "FinancialTransactionAllocation" peer
      JOIN "FinancialTransactionAllocation" own ON own."transactionId"=peer."transactionId"
      WHERE own."purchaseId"=${purchaseId} AND ${notDeleted("own")}
        AND peer."purchaseId"<>${purchaseId} AND ${notDeleted("peer")}
      LIMIT 1`)
      .then(({ rows }) => rows),
    lock ? accountRow.for("no key update").execute() : accountRow.execute(),
    lock ? vendorRow.for("update").execute() : vendorRow.execute(),
    findRepairWrites(db, { purchaseId }),
  ]);
  const { orderId, vendorId } = z
    .object({ orderId: z.string().nullable(), vendorId: z.uuid() })
    .parse(booking.purchase);
  return {
    booking,
    shops,
    original,
    otherAllocations,
    createdAccount,
    createdVendor,
    // A later write or saved order link stands on this booking, so its member
    // undoes that first.
    orderLinks: orderId
      ? await proposalLinksOn(db, orderId, {
          purchaseId,
          vendorId: parseEntityId("vendor", vendorId),
        })
      : [],
    writes: writes
      .flatMap(({ undone, receipt: { receiptRef } }) =>
        undone ? [] : [receiptRef],
      )
      .toSorted(),
  };
}

const repairDigest = (graph: Awaited<ReturnType<typeof repairGraph>>) =>
  sha256Hex(canonicalJson(jsonSnapshot.parse(graph)));

type Connection = Awaited<
  ReturnType<typeof getEntityConnections>
>["groups"][number];

/** Whether deleting this record would reach any link the import did not make. */
async function hasForeignLinks(
  db: Database,
  id: string,
  isOwn: (link: Connection) => boolean,
) {
  const { groups } = await getEntityConnections(
    db,
    { id, operation: "delete", limitPerGroup: 1 },
    loadKernelScaffold,
  );
  return groups.some((link) => !isOwn(link));
}

const bookingVendorEdges = new Set([
  "Purchase.vendorId",
  "VendorAccount.vendorId",
  "ShopOrder.vendorId",
  "SourceOrderObservation.vendorId",
]);

/** The one booking may be all that names the Vendor. Links its deletion leaves
 * alone do not count, except another Shop order's. */
const isOwnVendorLink = ({
  direction,
  edgeKey,
  count,
  disposition,
}: Connection) =>
  direction === "incoming" &&
  ((disposition === null && edgeKey !== "ShopOrder.vendorId") ||
    (bookingVendorEdges.has(edgeKey) && count === 1));

const isOwnAccountLink = ({ direction, edgeKey, count }: Connection) =>
  direction !== "incoming" ||
  (edgeKey === "Purchase.vendorAccountId" && count === 1);

/** Whether the Purchase is still this member's. An undo holds its account, so
 * that nobody can transfer it in between. */
async function stillOwns(
  db: Database,
  { id, vendorAccountId }: typeof purchase.$inferSelect,
  partyId: LedgerPartyId,
  lock: boolean,
) {
  const q = getDb(db);
  if (lock && vendorAccountId)
    await q
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(eq(vendorAccount.id, vendorAccountId))
      .for("no key update");
  const [own] = await q
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, id),
        ownedByReceipt({ ledgerPartyId: sql`${partyId}` }),
      ),
    );
  return own !== undefined;
}

/** The repair's graph while nothing in it, or on what it created, has changed. */
async function unchangedRepairGraph(
  db: Database,
  purchaseId: PurchaseId,
  repair: ReceiptRepairUndo,
  lock: boolean,
) {
  const graph = await repairGraph(db, purchaseId, repair, lock);
  const { createdVendor, createdAccount } = graph;
  return (await repairDigest(graph)) === repair.graphDigest &&
    !(
      createdVendor &&
      (await hasForeignLinks(db, createdVendor.shortcode, isOwnVendorLink))
    ) &&
    !(
      createdAccount &&
      (await hasForeignLinks(db, createdAccount.shortcode, isOwnAccountLink))
    )
    ? graph
    : null;
}

const allocationAudit = z.strictObject({ allocationAdded: z.unknown() });

/** The two updates a repair makes to the Purchase it created: a payment it
 * settled, and the account its own receipt proved. */
function isRepairUpdate(
  row: typeof auditLog.$inferSelect,
  record: Pick<typeof purchase.$inferSelect, "id" | "vendorAccountId">,
  repair: ReceiptRepairUndo,
  runId: RunId,
) {
  if (row.entityId !== record.id || row.action !== "update") return false;
  if (allocationAudit.safeParse(row.changes).success) return true;
  const standing = z.object({
    runId: z.literal(runId),
    changes: z.strictObject({
      vendorAccountId: z.strictObject({
        from: z.null(),
        to: z.literal(record.vendorAccountId),
      }),
    }),
    provenance: z.object({
      rule: z.literal("standing-vendor-purchaser"),
      inputs: z.tuple([
        z.object({
          kind: z.literal("email"),
          id: z.literal(repair.emailId),
          checksum: z.literal(repair.checksum),
        }),
      ]),
    }),
  });
  return standing.safeParse(row).success;
}

/**
 * Traverse only exact clock transitions recorded by completed Product-link
 * inverses on this import. A gap means some other write touched the row.
 * Every other value must still match the original stored booking digest.
 */
async function restoredReceiptBooking(
  db: Database,
  rows: NonNullable<Awaited<ReturnType<typeof bookingRows>>>,
  repair: ReceiptRepairUndo,
  originalDigest: string,
) {
  const clocks = new Map<string, Map<string, string>>();
  const auditIds: string[] = [];
  const decisionIds: string[] = [];
  for (const { receipt, undone } of await findRepairWrites(db, {
    purchaseId: rows.record.id,
  })) {
    const booking = receipt.receiptProductBooking;
    if (
      !undone ||
      receipt.kind !== "link_products" ||
      !receipt.line ||
      !booking?.undo ||
      booking.importRef !== repair.receiptRef
    )
      continue;
    for (const step of [booking.link, booking.undo]) {
      auditIds.push(...step.auditIds);
      decisionIds.push(...step.decisionIds);
      for (const [id, before, after] of [
        [rows.record.id, step.before.purchase, step.after.purchase],
        [receipt.line.expenseId, step.before.expense, step.after.expense],
      ] as const) {
        if (before === after) continue;
        const previous = clocks.get(id) ?? new Map<string, string>();
        if (previous.has(after)) return null;
        previous.set(after, before);
        clocks.set(id, previous);
      }
    }
  }
  if (!auditIds.length) return null;
  const rewind = <T extends { id: string; updatedAt: Date }>(row: T) => {
    const transitions = clocks.get(row.id);
    if (!transitions) return row;
    let time = row.updatedAt.toISOString();
    while (transitions.size) {
      const before = transitions.get(time);
      if (!before) return null;
      transitions.delete(time);
      time = before;
    }
    return { ...row, updatedAt: new Date(time) };
  };
  const record = rewind(rows.record);
  const lines = rows.allLines.map(rewind);
  if (
    !record ||
    !lines.every((line) => line !== null) ||
    [...clocks.values()].some(({ size }) => size > 0)
  )
    return null;
  return (await bookingDigest(record, lines)) === originalDigest
    ? { auditIds, decisionIds }
    : null;
}

async function unchangedBookingHistory(
  db: Database,
  { record, lines }: NonNullable<Awaited<ReturnType<typeof bookingRows>>>,
  {
    sourceId,
    auditIds,
    repairUndo,
    originalRunId,
    restored,
  }: {
    sourceId: string;
    auditIds: string[];
    repairUndo?: ReceiptRepairUndo;
    originalRunId: RunId;
    restored: Awaited<ReturnType<typeof restoredReceiptBooking>>;
  },
) {
  const q = getDb(db);
  const ids = [record.id, ...lines.map((l) => l.id)];
  const evidence = z.object({
    kind: z.literal("evidence"),
    fact: z.object({
      kind: z.literal("orderObservation"),
      id: z.literal(sourceId),
    }),
  });
  const [edited] = await q
    .select({ id: decision.id })
    .from(decision)
    .where(
      and(
        eq(decision.actorKind, "member"),
        restored?.decisionIds.length
          ? notInArray(decision.id, restored.decisionIds)
          : undefined,
        inArray(decision.subject, [
          `purchase:${record.id}`,
          ...lines.map((l) => `expense:${l.id}`),
        ]),
      ),
    )
    .limit(1);
  if (edited) return false;
  const audits = await q
    .select()
    .from(auditLog)
    .where(
      and(
        inArray(auditLog.entityId, ids),
        restored?.auditIds.length
          ? notInArray(auditLog.id, restored.auditIds)
          : undefined,
      ),
    )
    .limit(ids.length + (repairUndo ? auditIds.length : 0) + 1);
  const created = audits.filter((row) => row.action === "create");
  if (
    created.length !== ids.length ||
    new Set(created.map((row) => row.entityId)).size !== ids.length ||
    audits.some(
      (row) =>
        !auditIds.includes(row.id) ||
        (row.action !== "create" &&
          !(
            repairUndo && isRepairUpdate(row, record, repairUndo, originalRunId)
          )),
    ) ||
    created.some(
      (row) =>
        !row.provenance?.inputs.some(
          (item) => evidence.safeParse(item).success,
        ),
    )
  )
    return false;
  return true;
}

/** The member an import booked for: its Run's own login and party. */
type BookingOwner = { userId: UserId; partyId: LedgerPartyId };

/** Completed imports of this Purchase that may carry an undo. */
const bookingCommitWhere = (
  code: PurchaseShortcode,
  recordRunId: SQL | AnyColumn,
) =>
  and(
    sql`((${run.purpose} = ${runPurpose.enum.file_import} AND ${run.status} = ${runStatus.enum.completed}
        AND ${run.id} = ${recordRunId})
      OR (${run.purpose} = ${runPurpose.enum.mail_import}
        AND ${run.input} ? 'receiptRepair'
        AND ${runOperation.result} ? 'repairUndo'
        AND ${runOperation.result} #>> '{items,0,purchaseId}' = ${code}))`,
    eq(runOperation.kind, "commit_purchase_import"),
    eq(runOperation.state, "completed"),
  );

/** Everyone an import booked this Purchase for, the latest import first. */
async function bookingOwners(
  db: Database,
  code: PurchaseShortcode,
): Promise<BookingOwner[]> {
  const rows = await getDb(db)
    .select({ userId: run.actorUserId, partyId: run.ledgerPartyId })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .innerJoin(purchase, eq(purchase.shortcode, code))
    .where(bookingCommitWhere(code, purchase.runId))
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id));
  const owners = new Map<string, BookingOwner>();
  for (const { userId, partyId } of rows)
    if (userId && partyId && !owners.has(`${userId}:${partyId}`))
      owners.set(`${userId}:${partyId}`, { userId, partyId });
  return [...owners.values()];
}

/**
 * The one import a direct household member may take back. Eligibility,
 * ownership and what an undo restores follow the member the import booked for;
 * the acting member only starts it, and its audit entries and Decisions name
 * them. The digests let through only an import whose records still stand.
 */
async function eligible(
  db: Database,
  actor: ActorContext,
  partyId: LedgerPartyId,
  code: PurchaseShortcode,
  lock: boolean,
) {
  if (!isDirectMember(actor)) return null;
  const controller = await loadRunController(db, actor);
  if (controller?.ledgerPartyId !== partyId) return null;
  for (const owner of await bookingOwners(db, code)) {
    const found = await eligibleFor(db, owner, code, lock);
    if (found) return { ...found, ownerPartyId: owner.partyId };
  }
  return null;
}

async function eligibleFor(
  db: Database,
  { userId, partyId }: BookingOwner,
  code: PurchaseShortcode,
  lock: boolean,
) {
  const q = getDb(db);
  const rows = await bookingRows(db, code, lock);
  if (!rows) return null;
  const { record, lines, digest } = rows;
  const commits = await q
    .select({
      result: runOperation.result,
      operationId: runOperation.operationId,
      id: run.id,
      code: run.shortcode,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.actorUserId, userId),
        eq(run.ledgerPartyId, partyId),
        bookingCommitWhere(code, sql`${record.runId}::uuid`),
      ),
    )
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
    .limit(2);
  const [commit] = commits;
  const parsed = receipt.safeParse(commit?.result);
  if (!commit || !parsed.success) return null;
  const { items, auditIds, undoDigest, runId, operationId, repairUndo } =
    parsed.data;
  if (
    (!repairUndo && commits.length !== 1) ||
    (rows.hasRetiredLines && !repairUndo?.reused) ||
    runId !== commit.code ||
    operationId !== commit.operationId ||
    items.length !== 1 ||
    (items[0]?.outcome !== "created" && !repairUndo?.reused) ||
    items[0]?.purchaseId !== code
  )
    return null;
  if (
    repairUndo &&
    !(await stillOwns(db, record, repairUndo.purchaserPartyId ?? partyId, lock))
  )
    return null;
  const restored = repairUndo
    ? await restoredReceiptBooking(db, rows, repairUndo, undoDigest)
    : null;
  if (undoDigest !== digest && !restored) return null;
  const graph = repairUndo
    ? await unchangedRepairGraph(db, record.id, repairUndo, lock)
    : undefined;
  if (graph === null) return null;
  const found = { lines, record, operationId, runId, repairUndo, graph };
  if (repairUndo?.reused) {
    const itemization = (await readItemizations(db, record.id)).find(
      ({ receipt: item, undone }) =>
        !undone && item.receiptRef === repairUndo.receiptRef,
    );
    if (!itemization) return null;
    const created = new Set(itemization.receipt.createdExpenseIds);
    return { ...found, lines: lines.filter(({ id }) => created.has(id)) };
  }
  const sources = await q
    .select({ id: acceptedOrders.id, party: acceptedOrders.ledgerPartyId })
    .from(acceptedOrders)
    .where(eq(acceptedOrders.purchaseId, record.id))
    .limit(2);
  const [source] = sources;
  if (
    sources.length !== 1 ||
    source?.party !== (repairUndo?.purchaserPartyId ?? partyId)
  )
    return null;
  if (
    !(await unchangedBookingHistory(db, rows, {
      sourceId: source.id,
      auditIds,
      repairUndo,
      originalRunId: commit.id,
      restored,
    }))
  )
    return null;
  // A member can also pin this purchase from the Email side.
  const [linked] = await q
    .select({ id: sql<string>`link.id` })
    .from(
      sql`${emailLinkDecisionsForPurchasesSql(sql`SELECT ${record.id}::uuid AS id`)} link`,
    )
    .where(
      sql`link.active AND link.authority=${feedbackAuthority.enum.member} AND link.decision=${emailPurchaseLinkState.enum.linked}`,
    )
    .limit(1);
  if (linked) return null;
  if (!repairUndo) {
    const [allocated] = await q
      .select({ id: financialTransactionAllocation.id })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, record.id),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      )
      .limit(1);
    if (allocated) return null;
  }
  // The normal removal policy may detach links. This narrower action never should.
  const isOwnPurchaseLink = ({ edgeKey, count }: Connection) =>
    (edgeKey === "Expense.purchaseId" && count === lines.length) ||
    (repairUndo !== undefined && receiptRepairEdges.has(edgeKey));
  for (const row of [record, ...lines])
    if (
      await hasForeignLinks(
        db,
        row.shortcode,
        (link) =>
          link.direction !== "incoming" ||
          (row === record && isOwnPurchaseLink(link)),
      )
    )
      return null;
  return found;
}

const receiptRepairEdges = new Set([
  "SourceOrderObservation.purchaseId",
  "ImportSourceOrder.purchaseId",
  "FinancialTransactionAllocation.purchaseId",
  "Shipment.purchaseId",
  "ShopOrder.linkedPurchaseId",
]);

type Undoable = NonNullable<Awaited<ReturnType<typeof eligible>>>;

async function restoreReceiptRepairEdges(
  db: Database,
  purchaseId: PurchaseId,
  { shipment: parcel, shopOrder: shop, ...before }: ReceiptRepairUndo["before"],
) {
  const q = getDb(db);
  if (parcel)
    await updateShipmentWhere(
      db,
      { purchaseId: null, orderId: parcel.orderId, purpose: parcel.purpose },
      eq(shipment.id, parseEntityId("shipment", parcel.id)),
    );
  const updatedAt = new Date();
  for (const id of before.linkedShopIds)
    await q
      .update(shopOrder)
      .set({
        linkedPurchaseId: null,
        ...(shop?.id === id && {
          vendorId: shop.vendorId
            ? parseEntityId("vendor", shop.vendorId)
            : null,
        }),
        updatedAt,
      })
      .where(eq(shopOrder.id, parseEntityId("shopOrder", id)));
  if (before.linkedShopIds.length)
    await recordChange(db, { kind: "source", categories: ["shopOrder"] });
  if (before.addedAliasIds.length)
    await q
      .update(entityExternalId)
      .set({ deletedAt: updatedAt, updatedAt })
      .where(
        and(
          eq(entityExternalId.entityId, purchaseId),
          inArray(entityExternalId.id, before.addedAliasIds),
        ),
      );
}

/** Take back a Purchase the import itself created. */
async function removeCreatedBooking(
  tx: Database,
  actor: ActorContext,
  { record, lines, repairUndo }: Undoable,
) {
  const purchaseCode = parseShortcodeFor("purchase", record.shortcode);
  const codes = lines.map((l) => parseShortcodeFor("expense", l.shortcode));
  const { result } = await deleteExpensesWithPurchaseEffects(tx, codes, actor);
  if (
    result.deleted !== codes.length ||
    !codes.every((id) => result.deletedIds.includes(id)) ||
    !result.newlyEmptyPurchaseIds.includes(purchaseCode)
  )
    throw changed();
  const removed = await deletePurchases(tx, [purchaseCode], actor);
  if (
    removed.deleted !== 1 ||
    (!repairUndo && removed.financialTransactionIds.length) ||
    removed.detachedImageKeys.length
  )
    throw changed();
}

/** Remember the undone order, so that its receipt does not book it again. */
async function rememberUndoneReceipt(
  tx: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  { record }: Undoable,
  { emailId, checksum, observationId, receiptRef }: ReceiptRepairUndo,
  { booking, createdVendor }: Awaited<ReturnType<typeof repairGraph>>,
) {
  const [observation] = await getDb(tx)
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId));
  if (!observation || !record.vendorId) throw changed();
  const domain = distinctWebsiteDomain(createdVendor?.website ?? null);
  await recordUndoneOrder(tx, actor, observation.extraction.candidate, {
    purchaseId: record.id,
    receiptRef,
    vendorId: record.vendorId,
    ledgerPartyId,
    totalMinor: record.statedTotal === null ? null : Number(record.statedTotal),
    date: record.date,
    ...(createdVendor &&
      domain && { seller: { name: createdVendor.name, domain } }),
  });
  await getDb(tx)
    .insert(decision)
    .values(undoneMark(actor, record.id, { receiptRef, holdDigest: null }));
  await askAboutUndoneMail(
    tx,
    actor,
    { emailId, checksum, imported: true },
    null,
    booking.decisions,
  );
}

export async function previewImportUndo(
  db: Database,
  actor: ActorContext,
  partyId: LedgerPartyId,
  code: PurchaseShortcode,
) {
  const found = await eligible(db, actor, partyId, code, false);
  if (!found) return null;
  const { lines, operationId, runId, repairUndo } = found;
  return {
    operationId,
    runId,
    /** Not when the order joined a Purchase that was there before. */
    removesPurchase: !repairUndo?.reused,
    lineCount: lines.length,
    totalMinor: String(lines.reduce((sum, line) => sum + line.cost, 0n)),
  };
}

export async function undoImport(
  db: Database,
  actor: ActorContext,
  partyId: LedgerPartyId,
  input: { purchaseId: PurchaseShortcode; operationId: string; runId: string },
) {
  return withMoneyLock(db, async (tx) => {
    const found = await eligible(tx, actor, partyId, input.purchaseId, true);
    if (
      !found ||
      found.operationId !== input.operationId ||
      found.runId !== input.runId
    )
      throw changed();
    const { record, repairUndo, graph, ownerPartyId } = found;
    if (repairUndo)
      await restoreReceiptRepairEdges(tx, record.id, repairUndo.before);
    if (repairUndo?.reused)
      await undoPurchaseItemization(tx, actor, {
        purchaseId: record.id,
        receiptRef: repairUndo.receiptRef,
      });
    else {
      await removeCreatedBooking(tx, actor, found);
      if (repairUndo && graph)
        await rememberUndoneReceipt(
          tx,
          actor,
          repairUndo.purchaserPartyId ?? ownerPartyId,
          found,
          repairUndo,
          graph,
        );
    }
    if (repairUndo?.madeProducts?.length)
      await removeMadeProducts(tx, actor, repairUndo.madeProducts);
    if (graph?.createdAccount)
      await deleteByPolicy(tx, {
        entity: "vendorAccount",
        ids: [graph.createdAccount.id],
        actor,
      });
    if (graph?.createdVendor) {
      const removed = await deleteByPolicy(tx, {
        entity: "vendor",
        ids: [graph.createdVendor.id],
        actor,
      });
      if (removed.deleted !== 1 || removed.detachedImageKeys.length)
        throw changed();
    }
    return { removed: found.lines.length };
  });
}
