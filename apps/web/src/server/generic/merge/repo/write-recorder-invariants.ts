/**
 * Table-keyed invariant registry for generic merge undo.
 *
 * Keeps all post-restore shared invariants (entity counts, order identity,
 * shipment locking/tracking keys/identity, search documents, read snapshots,
 * change notifications, spending predictions) driven purely by the SQL tables
 * touched in the receipt — zero entity-type switch statements in the core.
 */
import type { AuditEntityKind } from "@cubby/schemas/audit";
import type { ActorContext } from "@cubby/schemas/context";
import type { ProductId, PurchaseId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  undoWriteReceipt,
  type RestoredRowSnapshot,
  type UndoWriteReceiptHooks,
  type UndoWriteReceiptResult,
  type WriteRecorderTx,
} from "~/server/db/write-recorder";
import {
  loadPurchaseOrderIdentityGuard,
  loadShipmentIdentityGuard,
  loadWriteRecorderInvariantHooks,
} from "~/server/entity-kernel/plugins";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";

type TableInvariantContext = {
  tx: DrizzleTransaction;
  rows: readonly RestoredRowSnapshot[];
  allRowsByTable: ReadonlyMap<string, readonly RestoredRowSnapshot[]>;
};

type TableInvariantHandler = {
  /** Lock acquired upfront in repo lock order (after money lock, before row locks). */
  acquireLocks?: (tx: DrizzleTransaction) => Promise<void>;
  /** Shared invariants restored after reverse SQL writes complete. */
  afterRestore?: (ctx: TableInvariantContext) => Promise<void>;
};

function isLive(row: Record<string, unknown> | null): boolean {
  if (!row) return false;
  return !("deletedAt" in row) || row.deletedAt === null;
}

const KIND_TO_CHANGE_CATEGORY: Readonly<Record<string, string>> = {
  vendor: "vendor",
  product: "product",
  purchase: "purchase",
  expense: "expense",
  financialTransaction: "financialTransaction",
  inventory: "inventory",
  location: "location",
  project: "project",
  task: "task",
  ingredient: "ingredient",
  recipe: "recipe",
  meal: "meal",
  shipment: "shipment",
  ledgerParty: "ledgerParty",
  ledgerTransfer: "ledgerTransfer",
  run: "run",
};

function collectUuids(
  rows: readonly RestoredRowSnapshot[],
  column: string,
): string[] {
  const out = new Set<string>();
  for (const row of rows) {
    const fromAfter = row.afterUndo?.[column];
    const fromBefore = row.beforeUndo?.[column];
    if (typeof fromAfter === "string") out.add(fromAfter);
    if (typeof fromBefore === "string") out.add(fromBefore);
  }
  return [...out];
}

const TABLE_INVARIANT_REGISTRY: Readonly<
  Record<string, TableInvariantHandler>
> = {
  Entity: {
    afterRestore: async ({ tx, rows }) => {
      const deltaByKind = new Map<string, number>();
      const revivedIds: string[] = [];
      const categories = new Set<string>(["search", "relatedData", "problems"]);

      for (const row of rows) {
        const kind = String(row.afterUndo?.kind ?? row.beforeUndo?.kind ?? "");
        const id = String(row.pk.id ?? "");
        if (!kind) continue;
        const cat = KIND_TO_CHANGE_CATEGORY[kind];
        if (cat) categories.add(cat);

        const wasLiveBeforeUndo = isLive(row.beforeUndo);
        const isLiveAfterUndo = isLive(row.afterUndo);
        if (!wasLiveBeforeUndo && isLiveAfterUndo) {
          deltaByKind.set(kind, (deltaByKind.get(kind) ?? 0) + 1);
          if (id) revivedIds.push(id);
        } else if (wasLiveBeforeUndo && !isLiveAfterUndo) {
          deltaByKind.set(kind, (deltaByKind.get(kind) ?? 0) - 1);
        }
      }

      for (const [kind, delta] of deltaByKind) {
        if (delta === 0) continue;
        await tx.execute(sql`
          INSERT INTO "EntityKindCountDelta" ("kind", "delta")
          VALUES (${kind}, ${delta})
        `);
      }

      if (revivedIds.length > 0) {
        // Reviving tombstoned SearchDocuments fires `search_document_stamp_catalog_revision`
        // to mint fresh monotonic catalog revisions and re-queues embedding sync.
        await tx.execute(sql`
          UPDATE "SearchDocument"
          SET "deletedAt" = NULL, "embeddedAt" = NULL
          WHERE "entityId" = ANY(${uuidArrayParam(revivedIds)})
            AND "deletedAt" IS NOT NULL
        `);
      }

      await recordChange(tx, {
        kind: "source",
        categories: [...categories],
      });
    },
  },

  Purchase: {
    afterRestore: async ({ tx, rows }) => {
      const purchaseIds = collectUuids(rows, "id") as PurchaseId[];
      if (purchaseIds.length === 0) return;
      const [
        { deferPurchaseVendorOrderIdentity },
        { enqueueSpendingPredictions, refreshPurchaseReadSnapshots },
      ] = await Promise.all([
        loadPurchaseOrderIdentityGuard(),
        loadWriteRecorderInvariantHooks(),
      ]);
      await deferPurchaseVendorOrderIdentity(
        tx,
        purchaseIds.map((purchaseId) => ({
          purchaseId,
          baseline: { kind: "update", before: null },
        })),
      );
      await refreshPurchaseReadSnapshots(tx, purchaseIds);
      for (const row of rows) {
        const id = String(row.pk.id ?? "");
        if (!id) continue;
        const target = row.afterUndo ?? row.beforeUndo;
        await enqueueSpendingPredictions(tx, "purchase", {
          id,
          vendorId:
            typeof target?.vendorId === "string" ? target.vendorId : null,
          removed: !isLive(row.afterUndo),
        });
      }
    },
  },

  Expense: {
    afterRestore: async ({ tx, rows, allRowsByTable }) => {
      const { enqueueSpendingPredictions, refreshPurchaseReadSnapshots } =
        await loadWriteRecorderInvariantHooks();
      const purchaseIds = new Set<PurchaseId>();
      const alreadyRefreshed = new Set(
        collectUuids(allRowsByTable.get("Purchase") ?? [], "id"),
      );
      for (const row of rows) {
        const id = String(row.pk.id ?? "");
        if (!id) continue;
        const target = row.afterUndo ?? row.beforeUndo;
        const purchaseId =
          typeof target?.purchaseId === "string" ? target.purchaseId : null;
        if (purchaseId && !alreadyRefreshed.has(purchaseId)) {
          purchaseIds.add(purchaseId as PurchaseId);
        }
        const prevPurchaseId =
          typeof row.beforeUndo?.purchaseId === "string"
            ? row.beforeUndo.purchaseId
            : null;
        if (prevPurchaseId && !alreadyRefreshed.has(prevPurchaseId)) {
          purchaseIds.add(prevPurchaseId as PurchaseId);
        }
        await enqueueSpendingPredictions(tx, "expense", {
          id,
          purchaseId,
          removed: !isLive(row.afterUndo),
        });
      }
      if (purchaseIds.size > 0) {
        await refreshPurchaseReadSnapshots(tx, [...purchaseIds]);
      }
    },
  },

  FinancialTransactionAllocation: {
    afterRestore: async ({ tx, rows, allRowsByTable }) => {
      const alreadyRefreshed = new Set(
        collectUuids(allRowsByTable.get("Purchase") ?? [], "id"),
      );
      const purchaseIds = collectUuids(rows, "purchaseId").filter(
        (id) => !alreadyRefreshed.has(id),
      ) as PurchaseId[];
      if (purchaseIds.length > 0) {
        const { refreshPurchaseReadSnapshots } =
          await loadWriteRecorderInvariantHooks();
        await refreshPurchaseReadSnapshots(tx, purchaseIds);
      }
    },
  },

  Shipment: {
    acquireLocks: async (tx) => {
      const { lockShipmentWrites } = await loadShipmentIdentityGuard();
      await lockShipmentWrites(tx);
    },
    afterRestore: async ({ tx, rows }) => {
      const shipmentIds = collectUuids(rows, "id");
      if (shipmentIds.length > 0) {
        const { settleShipmentRows } = await loadShipmentIdentityGuard();
        await settleShipmentRows(tx, shipmentIds);
      }
    },
  },

  ShipmentObservation: {
    acquireLocks: async (tx) => {
      const { lockShipmentWrites } = await loadShipmentIdentityGuard();
      await lockShipmentWrites(tx);
    },
    afterRestore: async ({ tx, rows, allRowsByTable }) => {
      const alreadySettled = new Set(
        collectUuids(allRowsByTable.get("Shipment") ?? [], "id"),
      );
      const shipmentIds = collectUuids(rows, "shipmentId").filter(
        (id) => !alreadySettled.has(id),
      );
      if (shipmentIds.length > 0) {
        const { settleShipmentRows } = await loadShipmentIdentityGuard();
        await settleShipmentRows(tx, shipmentIds);
      }
    },
  },

  Product: {
    afterRestore: async ({ tx, rows }) => {
      const productIds = collectUuids(rows, "id") as ProductId[];
      if (productIds.length > 0) {
        const { markProductConversionCoverageInputStale } =
          await loadWriteRecorderInvariantHooks();
        await markProductConversionCoverageInputStale(tx, productIds);
      }
    },
  },

  Vendor: {
    afterRestore: async ({ tx }) => {
      await recordChange(tx, { kind: "source", categories: ["vendor"] });
    },
  },

  FinancialTransaction: {
    afterRestore: async ({ tx }) => {
      await recordChange(tx, {
        kind: "source",
        categories: ["financialTransaction"],
      });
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

const WRITE_RECORDER_INVARIANTS_HOOKS: UndoWriteReceiptHooks = {
  acquireLocks: async (tx, touchedTables) => {
    const seen = new Set<(tx: DrizzleTransaction) => Promise<void>>();
    for (const table of [...new Set(touchedTables)].sort()) {
      const fn = TABLE_INVARIANT_REGISTRY[table]?.acquireLocks;
      if (!fn || seen.has(fn)) continue;
      seen.add(fn);
      await fn(tx);
    }
  },
  afterRestore: async (tx, allRowsByTable) => {
    for (const table of [...allRowsByTable.keys()].sort()) {
      const handler = TABLE_INVARIANT_REGISTRY[table]?.afterRestore;
      if (!handler) continue;
      const rows = allRowsByTable.get(table);
      if (!rows || rows.length === 0) continue;
      await handler({ tx, rows, allRowsByTable });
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

/**
 * Production merge-undo entry point binding the table-keyed invariant registry
 * and survivor audit-log writer to the DB-layer `undoWriteReceipt` core.
 */
export function undoMergeWriteReceipt(
  db: WriteRecorderTx,
  receiptId: string,
  actor?: ActorContext,
): Promise<UndoWriteReceiptResult> {
  return undoWriteReceipt(
    db,
    receiptId,
    actor,
    WRITE_RECORDER_INVARIANTS_HOOKS,
  );
}
