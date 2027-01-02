/**
 * Table-keyed invariant registry for generic merge undo.
 * Drives all post-restore shared invariants purely from the SQL tables touched.
 */
import type { AuditEntityKind } from "@cubby/schemas/audit";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import type {
  InventoryId,
  ProductId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import type { InventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import {
  type SearchableEntity,
  searchableEntitySchema,
} from "@cubby/schemas/search";
import { sql } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  readWriteReceiptHeader,
  undoWriteReceipt,
  type UndoTouchedSummary,
  type UndoWriteReceiptHooks,
  type UndoWriteReceiptResult,
  type WriteRecorderTx,
  WriteReceiptUndoConflictError,
} from "~/server/db/write-recorder";
import { entityKindForTableName } from "~/server/db/write-recorder-tables";
import {
  loadGroupedMergeSeparation,
  loadPurchaseOrderIdentityGuard,
  loadShipmentIdentityGuard,
  loadWriteRecorderInvariantHooks,
} from "~/server/entity-kernel/plugins";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";

type TableLockHandler = (
  tx: DrizzleTransaction,
  touchedIdsByTable: ReadonlyMap<string, readonly string[]>,
) => Promise<void>;

type TableAfterRestoreCtx = {
  tx: DrizzleTransaction;
  ids: readonly string[];
  summary: UndoTouchedSummary;
  purchaseSnapshots: Set<PurchaseId>;
  receiptId: string;
};

const KIND_CATEGORIES = new Set(
  "vendor,product,purchase,expense,financialTransaction,inventory,location,project,task,ingredient,recipe,meal,shipment,ledgerParty,ledgerTransfer,run".split(
    ",",
  ),
);

/** Single shared shipment lock handler (deduplicated across Shipment & ShipmentObservation). */
const acquireShipmentLock: TableLockHandler = async (tx) => {
  const { lockShipmentWrites } = await loadShipmentIdentityGuard();
  await lockShipmentWrites(tx);
};

/** Reuse inventory shelf locks (products -> stock -> linked reminders) in repo lock order. */
const acquireInventoryShelfLocks: TableLockHandler = async (
  tx,
  touchedIdsByTable,
) => {
  const entryIds = (touchedIdsByTable.get("InventoryEntry") ??
    []) as InventoryId[];
  if (entryIds.length === 0) return;
  const productIds = new Set<string>(touchedIdsByTable.get("Product") ?? []);
  const res = await tx.execute<{ productId: string }>(sql`
    SELECT DISTINCT "productId"::text AS "productId" FROM "InventoryEntry"
    WHERE id = ANY(${uuidArrayParam(entryIds)}) AND "productId" IS NOT NULL
  `);
  for (const row of res.rows) productIds.add(row.productId);
  const {
    lockInventoryShelfProducts,
    lockInventoryShelfReminders,
    lockInventoryShelfStock,
  } = await loadWriteRecorderInvariantHooks();
  const sortedProducts = [...productIds].sort() as ProductId[];
  if (sortedProducts.length > 0) {
    await lockInventoryShelfProducts(tx, sortedProducts);
    await lockInventoryShelfStock(tx, sortedProducts, entryIds);
  }
  await lockInventoryShelfReminders(tx, entryIds);
};

const TABLE_INVARIANT_REGISTRY: Readonly<
  Record<
    string,
    {
      acquireLocks?: TableLockHandler;
      afterRestore?: (ctx: TableAfterRestoreCtx) => Promise<void>;
    }
  >
> = {
  Entity: {
    afterRestore: async ({ tx, summary }) => {
      const deltaByKind = new Map<string, number>();
      const categories = new Set<string>(["search", "relatedData", "problems"]);
      for (const c of summary.entityLiveChanges) {
        if (KIND_CATEGORIES.has(c.kind)) categories.add(c.kind);
        const step = Number(c.isLiveAfterUndo) - Number(c.wasLiveBeforeUndo);
        if (step !== 0) {
          deltaByKind.set(c.kind, (deltaByKind.get(c.kind) ?? 0) + step);
        }
      }
      for (const [kind, delta] of deltaByKind) {
        if (delta !== 0) {
          await tx.execute(
            sql`INSERT INTO "EntityKindCountDelta" ("kind", "delta") VALUES (${kind}, ${delta})`,
          );
        }
      }
      await recordChange(tx, { kind: "source", categories: [...categories] });
    },
  },

  Purchase: {
    afterRestore: async ({ tx, ids, purchaseSnapshots }) => {
      if (ids.length === 0) return;
      const [
        { deferPurchaseVendorOrderIdentity },
        { enqueueSpendingPredictions },
      ] = await Promise.all([
        loadPurchaseOrderIdentityGuard(),
        loadWriteRecorderInvariantHooks(),
      ]);
      await deferPurchaseVendorOrderIdentity(
        tx,
        ids.map((id) => ({
          purchaseId: id as PurchaseId,
          baseline: { kind: "update", before: null },
        })),
      );
      for (const id of ids) purchaseSnapshots.add(id as PurchaseId);
      const res = await tx.execute<{
        id: string;
        vendorId: string | null;
        deletedAt: Date | null;
      }>(sql`
        SELECT id::text AS id, "vendorId"::text AS "vendorId", "deletedAt"
        FROM "Purchase" WHERE id = ANY(${uuidArrayParam(ids)})
      `);
      const byId = new Map(res.rows.map((r) => [r.id, r]));
      for (const id of ids) {
        const row = byId.get(id);
        await enqueueSpendingPredictions(tx, "purchase", {
          id,
          vendorId: row?.vendorId ?? null,
          removed: !row || row.deletedAt !== null,
        });
      }
    },
  },

  Expense: {
    afterRestore: async ({ tx, ids, summary, purchaseSnapshots }) => {
      for (const pid of summary.preUndoPurchaseIds) {
        purchaseSnapshots.add(pid as PurchaseId);
      }
      if (ids.length === 0) return;
      const { enqueueSpendingPredictions } =
        await loadWriteRecorderInvariantHooks();
      const res = await tx.execute<{
        id: string;
        purchaseId: string | null;
        deletedAt: Date | null;
      }>(sql`
        SELECT id::text AS id, "purchaseId"::text AS "purchaseId", "deletedAt"
        FROM "Expense" WHERE id = ANY(${uuidArrayParam(ids)})
      `);
      const byId = new Map(res.rows.map((r) => [r.id, r]));
      for (const id of ids) {
        const row = byId.get(id);
        if (row?.purchaseId)
          purchaseSnapshots.add(row.purchaseId as PurchaseId);
        await enqueueSpendingPredictions(tx, "expense", {
          id,
          purchaseId: row?.purchaseId ?? null,
          removed: !row || row.deletedAt !== null,
        });
      }
    },
  },

  FinancialTransactionAllocation: {
    afterRestore: async ({
      tx,
      ids,
      summary,
      purchaseSnapshots,
      receiptId,
    }) => {
      for (const pid of summary.preUndoPurchaseIds) {
        purchaseSnapshots.add(pid as PurchaseId);
      }
      const revivedPurchaseIds = summary.entityLiveChanges
        .filter(
          (c) =>
            c.kind === "purchase" && !c.wasLiveBeforeUndo && c.isLiveAfterUndo,
        )
        .map((c) => c.id);
      if (revivedPurchaseIds.length > 0) {
        const invalidRes = await tx.execute<{
          txId: string | null;
          txShortcode: string | null;
          status: string | null;
          deletedAt: Date | null;
        }>(sql`
          SELECT
            ft.id::text AS "txId",
            ft.shortcode AS "txShortcode",
            ft.status,
            ft."deletedAt"
          FROM "FinancialTransactionAllocation" fta
          JOIN "Purchase" p ON p.id = fta."purchaseId"
          LEFT JOIN "FinancialTransaction" ft ON ft.id = fta."transactionId"
          WHERE fta."purchaseId" = ANY(${uuidArrayParam(revivedPurchaseIds)})
            AND ${notDeleted("fta")}
            AND ${notDeleted("p")}
            AND (ft.id IS NULL OR ft."deletedAt" IS NOT NULL OR ft.status = ${financialTransactionStatus.enum.void})
          ORDER BY fta."purchaseId", fta."transactionId"
        `);
        if (invalidRes.rows.length > 0) {
          throw new WriteReceiptUndoConflictError(
            receiptId,
            invalidRes.rows.map((r) => ({
              tableName: "FinancialTransaction",
              pkKey: JSON.stringify({ id: r.txId ?? "missing" }),
              entityKind: r.txId ? "financialTransaction" : undefined,
              entityId: r.txId ?? undefined,
              entityShortcode: r.txShortcode ?? undefined,
              label: r.txShortcode
                ? `FinancialTransaction ${r.txShortcode}`
                : "FinancialTransaction",
              reason: "constraint_violation",
              detail:
                r.txId === null || r.deletedAt !== null
                  ? "The bank transaction behind a restored purchase was deleted after this merge."
                  : "The bank transaction behind a restored purchase was voided after this merge.",
            })),
          );
        }
      }
      if (ids.length === 0) return;
      const res = await tx.execute<{ purchaseId: string }>(sql`
        SELECT DISTINCT "purchaseId"::text AS "purchaseId"
        FROM "FinancialTransactionAllocation"
        WHERE id = ANY(${uuidArrayParam(ids)}) AND "purchaseId" IS NOT NULL
      `);
      for (const row of res.rows)
        purchaseSnapshots.add(row.purchaseId as PurchaseId);
    },
  },

  Shipment: {
    acquireLocks: acquireShipmentLock,
    afterRestore: async ({ tx, ids }) => {
      if (ids.length === 0) return;
      const { settleShipmentRows } = await loadShipmentIdentityGuard();
      await settleShipmentRows(tx, [...ids]);
    },
  },

  ShipmentObservation: {
    acquireLocks: acquireShipmentLock,
    afterRestore: async ({ tx, ids, summary }) => {
      const shipmentIds = new Set<string>(summary.preUndoShipmentIds);
      if (ids.length > 0) {
        const res = await tx.execute<{ shipmentId: string }>(sql`
          SELECT DISTINCT "shipmentId"::text AS "shipmentId"
          FROM "ShipmentObservation"
          WHERE id = ANY(${uuidArrayParam(ids)}) AND "shipmentId" IS NOT NULL
        `);
        for (const r of res.rows) shipmentIds.add(r.shipmentId);
      }
      const already = new Set(summary.touchedIdsByTable.get("Shipment"));
      const toSettle = [...shipmentIds].filter((id) => !already.has(id));
      if (toSettle.length > 0) {
        const { settleShipmentRows } = await loadShipmentIdentityGuard();
        await settleShipmentRows(tx, toSettle);
      }
    },
  },

  Product: {
    afterRestore: async ({ tx, ids }) => {
      if (ids.length === 0) return;
      const {
        markProductConversionCoverageInputStale,
        markProductsPlacementStaleAndWake,
      } = await loadWriteRecorderInvariantHooks();
      await markProductConversionCoverageInputStale(tx, ids as ProductId[]);
      const liveRes = await tx.execute<{ id: string }>(sql`
        SELECT p.id::text AS id FROM "Product" p
        WHERE p.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("p")} ORDER BY p.id
      `);
      if (liveRes.rows.length > 0) {
        await markProductsPlacementStaleAndWake(
          tx,
          liveRes.rows.map((r) => r.id as ProductId),
        );
      }
    },
  },

  InventoryEntry: {
    acquireLocks: acquireInventoryShelfLocks,
    afterRestore: async ({ tx, ids, receiptId }) => {
      if (ids.length === 0) return;
      const {
        assertInventoryShelfCareHasExplicitOwner,
        loadInventoryShelfCare,
        validatedInventoryTagGroups,
      } = await loadWriteRecorderInvariantHooks();
      const res = await tx.execute<{
        id: string;
        shortcode: string | null;
        amountValue: number;
        amountUnit: string;
        ownershipMode: InventoryOwnershipMode;
      }>(sql`
        SELECT ie.id::text AS id, ie.shortcode, ie."amountValue", ie."amountUnit", ie."ownershipMode"
        FROM "InventoryEntry" ie
        WHERE ie.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("ie")} ORDER BY ie.id
      `);
      if (res.rows.length === 0) return;
      const careById = await loadInventoryShelfCare(
        tx,
        res.rows.map((r) => r.id as InventoryId),
      );
      for (const entry of res.rows) {
        const care = careById.get(entry.id as InventoryId);
        if (!care) continue;
        let detail = "inventory_shelf_care_missing_owner";
        try {
          assertInventoryShelfCareHasExplicitOwner(entry.ownershipMode, care);
          detail = "inventory_tag_quantity_mismatch";
          validatedInventoryTagGroups(
            care.groups,
            Number(entry.amountValue),
            entry.amountUnit,
          );
        } catch {
          throw new WriteReceiptUndoConflictError(receiptId, [
            {
              tableName: "InventoryStockCare",
              pkKey: JSON.stringify({ inventoryEntryId: entry.id }),
              entityId: entry.id,
              label: entry.shortcode
                ? `InventoryEntry ${entry.shortcode}`
                : "InventoryEntry",
              reason: "constraint_violation",
              detail,
            },
          ]);
        }
      }
    },
  },

  PhotoGroupProposal: {
    afterRestore: async ({ tx }) => {
      await recordChange(tx, {
        kind: "source",
        categories: ["run"],
        ringFromBackground: true,
      });
    },
  },
};

function createInvariantHooks(
  receiptId: string,
  afterGroupedRestore?: (tx: DrizzleTransaction) => Promise<void>,
): UndoWriteReceiptHooks {
  return {
    acquireLocks: async (tx, touchedIdsByTable) => {
      const seen = new Set<TableLockHandler>();
      for (const table of [...touchedIdsByTable.keys()].sort()) {
        const fn = TABLE_INVARIANT_REGISTRY[table]?.acquireLocks;
        if (fn && !seen.has(fn)) {
          seen.add(fn);
          await fn(tx, touchedIdsByTable);
        }
      }
    },
    afterRestore: async (tx, summary) => {
      await afterGroupedRestore?.(tx);
      const purchaseSnapshots = new Set<PurchaseId>();
      for (const table of [...summary.touchedIdsByTable.keys()].sort()) {
        const handler = TABLE_INVARIANT_REGISTRY[table]?.afterRestore;
        if (handler) {
          await handler({
            tx,
            ids: summary.touchedIdsByTable.get(table) ?? [],
            summary,
            purchaseSnapshots,
            receiptId,
          });
        }
      }

      // Reconcile EmailPurchaseLink through its existing owner BEFORE refreshing
      // PurchaseReadSnapshot so folded Purchase links move back cleanly.
      const affectedEmailIds = new Set<string>(
        summary.touchedIdsByTable.get("Email") ?? [],
      );
      const allPurchaseIds = [
        ...new Set<string>([
          ...(summary.touchedIdsByTable.get("Purchase") ?? []),
          ...summary.preUndoPurchaseIds,
          ...purchaseSnapshots,
        ]),
      ];
      const touchedObsIds =
        summary.touchedIdsByTable.get("SourceOrderObservation") ?? [];
      const touchedOrderMailIds =
        summary.touchedIdsByTable.get("OrderMail") ?? [];
      if (
        allPurchaseIds.length > 0 ||
        touchedObsIds.length > 0 ||
        touchedOrderMailIds.length > 0
      ) {
        const parts: ReturnType<typeof sql>[] = [];
        if (allPurchaseIds.length > 0) {
          parts.push(
            sql`SELECT "emailId"::text AS id FROM "EmailPurchaseLink" WHERE "purchaseId" = ANY(${uuidArrayParam(allPurchaseIds)})`,
            sql`SELECT "emailId"::text AS id FROM "SourceOrderObservation" WHERE "purchaseId" = ANY(${uuidArrayParam(allPurchaseIds)}) AND "emailId" IS NOT NULL`,
          );
        }
        if (touchedObsIds.length > 0) {
          parts.push(
            sql`SELECT "emailId"::text AS id FROM "SourceOrderObservation" WHERE id = ANY(${uuidArrayParam(touchedObsIds)}) AND "emailId" IS NOT NULL`,
          );
        }
        if (touchedOrderMailIds.length > 0) {
          parts.push(
            sql`SELECT id::text AS id FROM "Email" WHERE "orderMailId" = ANY(${uuidArrayParam(touchedOrderMailIds)})`,
          );
        }
        const emailRes = await tx.execute<{ id: string }>(
          sql`SELECT DISTINCT id FROM (${sql.join(parts, sql` UNION ALL `)}) s`,
        );
        for (const r of emailRes.rows) affectedEmailIds.add(r.id);
      }

      const hooks =
        affectedEmailIds.size > 0 || purchaseSnapshots.size > 0
          ? await loadWriteRecorderInvariantHooks()
          : null;
      if (affectedEmailIds.size > 0 && hooks) {
        const txDb = databaseForTransaction(tx);
        for (const emailId of [...affectedEmailIds].sort()) {
          await hooks.reconcileEmailProjection(txDb, emailId);
        }
      }
      if (purchaseSnapshots.size > 0 && hooks) {
        await hooks.refreshPurchaseReadSnapshots(tx, [...purchaseSnapshots]);
      }

      // Rebuild live SearchDocument projections through their owner instead of
      // un-deleting tombstones (which collides on SearchDocument_live_entity_key).
      const candidateSearchRefs = new Map<
        string,
        { entityKind: SearchableEntity; entityId: string }
      >();
      const addSearchRef = (kind: string, id: string) => {
        const parsed = searchableEntitySchema.safeParse(kind);
        if (parsed.success) {
          candidateSearchRefs.set(`${parsed.data}\0${id}`, {
            entityKind: parsed.data,
            entityId: id,
          });
        }
      };
      for (const c of summary.entityLiveChanges) addSearchRef(c.kind, c.id);
      for (const [tableName, ids] of summary.touchedIdsByTable) {
        const kind = entityKindForTableName(tableName);
        if (kind) {
          for (const id of ids) addSearchRef(kind, id);
        }
      }
      if (candidateSearchRefs.size > 0) {
        const existingRes = await tx.execute<{
          entityKind: SearchableEntity;
          entityId: string;
        }>(sql`
          SELECT DISTINCT sd."entityKind", sd."entityId"::text AS "entityId"
          FROM "SearchDocument" sd
          JOIN jsonb_to_recordset(${JSON.stringify([...candidateSearchRefs.values()])}::jsonb)
            AS c("entityKind" text, "entityId" uuid)
            ON sd."entityKind" = c."entityKind" AND sd."entityId" = c."entityId"
          ORDER BY sd."entityKind", "entityId"
        `);
        if (existingRes.rows.length > 0) {
          const searchHooks =
            hooks ?? (await loadWriteRecorderInvariantHooks());
          await searchHooks.refreshSearchDocuments(tx, existingRes.rows);
        }
      }
    },
    onUndoneAudit: async (tx, info) => {
      await logAuditEntries(databaseForTransaction(tx), info.actor, [
        {
          entityKind: info.entityKind as AuditEntityKind,
          entityId: info.survivorId,
          action: "update",
          changes: {
            mergeUndoneReceiptId: { from: null, to: info.receiptId },
            ...(info.donorIds.length > 0
              ? { restoredFromMerge: { from: null, to: info.donorIds } }
              : {}),
          },
        },
      ]);
    },
  };
}

export async function undoMergeWriteReceipt(
  db: WriteRecorderTx,
  receiptId: string,
  actor?: ActorContext,
): Promise<UndoWriteReceiptResult> {
  const header = await readWriteReceiptHeader(db, receiptId);
  if (header?.entityKind === "purchase" && header.survivorId) {
    const { GROUPED_DUPLICATE_SECTION, undoRecordedGroupedSeparation } =
      await loadGroupedMergeSeparation();
    if (header.section === GROUPED_DUPLICATE_SECTION) {
      const groupedActor = actor ?? systemActor();
      return undoRecordedGroupedSeparation(
        "rollback" in db ? databaseForTransaction(db) : db,
        receiptId,
        header.survivorId as PurchaseId,
        groupedActor,
        (tx, afterRestore) =>
          undoWriteReceipt(
            tx,
            receiptId,
            groupedActor,
            createInvariantHooks(receiptId, afterRestore),
          ),
      );
    }
  }
  return undoWriteReceipt(
    db,
    receiptId,
    actor,
    createInvariantHooks(receiptId),
  );
}
