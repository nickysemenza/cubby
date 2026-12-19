import type { ActorContext } from "@cubby/schemas/context";
import type {
  AuditableEntity,
  ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
  type EntityId,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import {
  parseShortcodeFor,
  type ShortcodeFor,
} from "@cubby/schemas/values/shortcode";
import {
  and,
  getTableColumns,
  inArray,
  type AnyColumn,
  type InferSelectModel,
} from "drizzle-orm";
import type {
  AnyPgColumn,
  PgTable,
  PgUpdateSetSource,
} from "drizzle-orm/pg-core";

import { scopedChangeIds } from "~/lib/doorbell";
import {
  settleFieldEdits,
  splitFieldsValues,
} from "~/server/ai/fields/repo/field-decisions";
import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { acquireMoneyLock, isMoneyEntity } from "~/server/db/money-lock";
import {
  loadPurchaseOrderIdentityGuard,
  loadShipmentIdentityGuard,
} from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

type PatchTable = PgTable & {
  id: AnyPgColumn<{ data: string; notNull: true }>;
  deletedAt: AnyColumn;
};

/** Ordinary scalar patches share one transaction and return only changed rows.
 * Relationship operations and writes with domain invariants use their own
 * registered functions; they must not enter this column-only operation. */
export async function patchEntityRows<T extends PatchTable>(
  db: Database | DrizzleTransaction,
  actor: ActorContext,
  definition: {
    entity: AuditableEntity;
    table: T;
    fields: readonly Extract<keyof InferSelectModel<T>, string>[];
  },
  ids: readonly string[],
  patch: Partial<InferSelectModel<T>> & PgUpdateSetSource<T>,
): Promise<InferSelectModel<T>[]> {
  const keys = Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);
  const permitted = new Set<string>(definition.fields);
  if (keys.some((key) => !permitted.has(key))) {
    throw new Error(`Undeclared ${definition.entity} patch field`);
  }
  if (ids.length === 0 || keys.length === 0) return [];

  // `fields` columns are decisions the kernel applies per record.
  const fieldsPlan = fieldsPlanOf(definition.entity);
  const { authored: values, owned } = splitFieldsValues(
    fieldsPlan,
    buildPartialUpdateValues(patch),
  );
  const writesColumns = Object.keys(values).length > 0;
  return withTransactionOn(db, async (tx) => {
    const { table } = definition;
    const select = () =>
      tx
        .select(getTableColumns(table))
        .from(table)
        .$dynamic()
        .where(and(inArray(table.id, [...ids]), notDeleted(table)));
    // SAFETY: The query projects getTableColumns(table); PatchTable requires
    // its id to be a non-null string, preserving this generic row shape.
    const before = (await select()) as (InferSelectModel<T> & {
      id: string;
    })[];
    const changes = before.flatMap((row) => {
      const audit = computeChanges(row, { ...row, ...values }, [
        ...definition.fields,
      ]);
      const held = Object.entries(owned).some(
        ([key, value]) => String(row[key] ?? "") !== String(value ?? ""),
      );
      return audit || held ? [{ row, audit }] : [];
    });
    if (changes.length === 0) return [];

    // Widen only the builder's table metadata; the same table instance owns
    // both the patch and RETURNING projection.
    const updateTable: PgTable = table;
    if (writesColumns && isMoneyEntity(definition.entity))
      await acquireMoneyLock(tx);
    const updateWhere = and(
      inArray(
        table.id,
        changes.map(({ row }) => row.id),
      ),
      notDeleted(table),
    );
    const shipmentGuard =
      writesColumns && definition.entity === "shipment"
        ? await loadShipmentIdentityGuard()
        : null;
    const preparedShipment =
      shipmentGuard && shipmentGuard.shipmentPatchTouchesIdentity(values)
        ? await shipmentGuard.prepareShipmentRowsWriteGuard(tx, {
            op: "update",
            where: updateWhere,
            patch: values,
          })
        : null;
    const effectiveUpdateWhere = preparedShipment?.guarded
      ? inArray(table.id, preparedShipment.capturedIds)
      : updateWhere;
    const updated = writesColumns
      ? preparedShipment?.guarded && preparedShipment.capturedIds.length === 0
        ? []
        : await tx
            .update(updateTable)
            .set(values)
            .where(effectiveUpdateWhere)
            .returning()
      : changes.map(({ row }) => row);
    if (preparedShipment?.guarded && shipmentGuard) {
      shipmentGuard.assertMutatedIdsWithinCaptured(
        preparedShipment.capturedIds,
        updated.map((row) => String((row as { id: unknown }).id)),
        "Shipment",
      );
    }
    if (
      preparedShipment &&
      shipmentGuard &&
      preparedShipment.changedIds.length
    ) {
      await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, {
        changedIds: preparedShipment.changedIds,
        syncIds: preparedShipment.syncIds,
        validateIds: preparedShipment.validateIds,
        syncTrackingKeys: preparedShipment.trackingKeysChanged,
        validate: true,
      });
    }
    // SAFETY: RETURNING projects the same table columns and non-null id as
    // the pre-update query.
    let rows = updated as (InferSelectModel<T> & { id: string })[];
    if (writesColumns && definition.entity === "purchase" && rows.length > 0) {
      const {
        deferPurchaseVendorOrderIdentity,
        purchasePatchTouchesOrderIdentity,
      } = await loadPurchaseOrderIdentityGuard();
      if (purchasePatchTouchesOrderIdentity(values)) {
        // `before` in `patchEntityRows` was read before `acquireMoneyLock`
        // without a row lock; omit `before` so validation is never skipped on a
        // potentially stale snapshot.
        await deferPurchaseVendorOrderIdentity(
          tx,
          rows.map((row) => ({
            purchaseId: row.id,
            baseline: { kind: "update", before: null },
          })),
        );
      }
    }
    const written = new Set(rows.map((row) => row.id));
    await logAuditEntries(
      tx,
      actor,
      changes
        .filter(({ row, audit }) => audit && written.has(row.id))
        .map(({ row, audit }) => ({
          entityKind: definition.entity,
          entityId: row.id,
          action: "update",
          changes: audit ?? undefined,
        })),
    );
    if (fieldsPlan) {
      const database = databaseForTransaction(tx);
      for (const { row, audit } of changes)
        await settleFieldEdits(
          database,
          actor,
          fieldsPlan,
          row.id,
          row,
          owned,
          audit ?? undefined,
        );
      if (Object.keys(owned).length) {
        // SAFETY: as above; the kernel applied the held columns in this transaction.
        const after = (await select()) as (InferSelectModel<T> & {
          id: string;
        })[];
        rows = after.filter((row) => written.has(row.id));
      }
    }
    return rows;
  });
}

type BulkEntity = AuditableEntity & ShortcodeEntity;
type BulkRow<T extends PatchTable> = InferSelectModel<T> & {
  id: string;
  shortcode: string;
};

/**
 * The derived bulk patch: one complete patch over a unique selection
 * in one transaction, with per-row audit `changes` on the bulk roster.
 * `values` resolves the patch's references; `validate` sees every locked row
 * and the resolved values before the write, `afterWrite` runs after it.
 */
export async function bulkPatchEntities<
  E extends BulkEntity,
  T extends PatchTable & { shortcode: AnyColumn },
  D extends object,
>(
  db: Database,
  actor: ActorContext,
  spec: {
    entity: E;
    table: T;
    values: (
      tx: DrizzleTransaction,
      data: D,
    ) => Promise<Partial<InferSelectModel<T>>>;
    validate?: (
      tx: DrizzleTransaction,
      before: BulkRow<T>[],
      values: Partial<InferSelectModel<T>>,
    ) => Promise<void>;
    afterWrite?: (tx: DrizzleTransaction) => Promise<void>;
  },
  shortcodes: readonly string[],
  data: D,
): Promise<{
  changedFields: Map<string, string[]>;
  updatedIds: EntityId<E>[];
  updatedShortcodes: ShortcodeFor<E>[];
}> {
  const label = ENTITY_LABEL[spec.entity].toLowerCase();
  if (new Set(shortcodes).size !== shortcodes.length) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Bulk ${label} IDs must be unique.`,
    );
  }
  if (Object.values(data).every((value) => value === undefined)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `A bulk ${label} patch must supply at least one field.`,
    );
  }
  return withTransaction(db, async (tx) => {
    const { table } = spec;
    const values = buildPartialUpdateValues(await spec.values(tx, data));
    const ids = await resolveAllOrThrow(tx, spec.entity, shortcodes);
    // `fields` columns are decisions the kernel applies per record.
    const fieldsPlan = fieldsPlanOf(spec.entity);
    const { authored, owned } = splitFieldsValues(fieldsPlan, values);
    const database = databaseForTransaction(tx);
    // Money writes serialize before the row locks below.
    if (Object.keys(authored).length && isMoneyEntity(spec.entity))
      await acquireMoneyLock(tx);
    const queryTable: PgTable = table;
    // SAFETY: the explicit projection of the same generic table, whose id and
    // shortcode columns PatchTable/T require.
    const before = (await tx
      .select(getTableColumns(queryTable))
      .from(queryTable)
      .where(and(inArray(table.id, ids), notDeleted(table)))
      .for("update")) as BulkRow<T>[];
    if (before.length !== ids.length) {
      throw createAppError(
        ENTITY_NOT_FOUND_REASON[spec.entity],
        `One or more ${label} rows are missing.`,
      );
    }
    await spec.validate?.(tx, before, values);
    // SAFETY: `values` is a partial row of `table`, defined values only.
    const set = authored as PgUpdateSetSource<T>;
    if (Object.keys(authored).length) {
      const bulkWhere = and(inArray(table.id, ids), notDeleted(table));
      const shipmentGuard =
        spec.entity === "shipment" ? await loadShipmentIdentityGuard() : null;
      const preparedShipment =
        shipmentGuard && shipmentGuard.shipmentPatchTouchesIdentity(authored)
          ? await shipmentGuard.prepareShipmentRowsWriteGuard(tx, {
              op: "update",
              where: bulkWhere,
              patch: authored,
            })
          : null;
      const effectiveBulkWhere = preparedShipment?.guarded
        ? inArray(table.id, preparedShipment.capturedIds)
        : bulkWhere;
      if (!(
        preparedShipment?.guarded && preparedShipment.capturedIds.length === 0
      )) {
        const written = await tx
          .update(table)
          .set(set)
          .where(effectiveBulkWhere)
          .returning({ id: table.id });
        if (preparedShipment?.guarded && shipmentGuard) {
          shipmentGuard.assertMutatedIdsWithinCaptured(
            preparedShipment.capturedIds,
            written.map((row) => String(row.id)),
            "Shipment",
          );
        }
      }
      if (
        preparedShipment &&
        shipmentGuard &&
        preparedShipment.changedIds.length
      ) {
        await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, {
          changedIds: preparedShipment.changedIds,
          syncIds: preparedShipment.syncIds,
          validateIds: preparedShipment.validateIds,
          syncTrackingKeys: preparedShipment.trackingKeysChanged,
          validate: true,
        });
      }
      if (spec.entity === "purchase") {
        const {
          deferPurchaseVendorOrderIdentity,
          purchasePatchTouchesOrderIdentity,
        } = await loadPurchaseOrderIdentityGuard();
        if (purchasePatchTouchesOrderIdentity(authored)) {
          const beforeById = new Map(
            before.map((row) => [row.id, row as Record<string, unknown>]),
          );
          await deferPurchaseVendorOrderIdentity(
            tx,
            ids.map((purchaseId) => {
              const prev = beforeById.get(purchaseId);
              return {
                purchaseId,
                baseline: {
                  kind: "update",
                  before: prev
                    ? {
                        vendorId:
                          typeof prev.vendorId === "string"
                            ? prev.vendorId
                            : null,
                        orderId:
                          typeof prev.orderId === "string"
                            ? prev.orderId
                            : null,
                        deletedAt:
                          prev.deletedAt instanceof Date
                            ? prev.deletedAt
                            : null,
                      }
                    : null,
                },
              };
            }),
          );
        }
      }
    }
    const fields = Object.keys(getTableColumns(table)).filter(
      (key): key is Extract<keyof BulkRow<T>, string> =>
        Object.hasOwn(authored, key),
    );
    for (const row of before)
      await settleFieldEdits(
        database,
        actor,
        fieldsPlan,
        row.id,
        row,
        owned,
        computeChanges(row, { ...row, ...authored }, [...fields]) ?? undefined,
      );
    await spec.afterWrite?.(tx);
    const auditEntries = before.flatMap((row) => {
      const changes = computeChanges(row, { ...row, ...authored }, [...fields]);
      return changes
        ? [
            {
              entityKind: spec.entity,
              entityId: row.id,
              action: "update" as const,
              changes,
            },
          ]
        : [];
    });
    await logAuditEntries(tx, actor, auditEntries);
    const updatedShortcodes = before.map((row) =>
      parseShortcodeFor(spec.entity, row.shortcode),
    );
    await recordChange(tx, {
      kind: "source",
      categories: [spec.entity],
      changes: {
        [spec.entity]: scopedChangeIds(spec.entity, updatedShortcodes),
      },
    });
    return {
      changedFields: new Map(
        auditEntries.map((entry) => [
          entry.entityId,
          Object.keys(entry.changes),
        ]),
      ),
      updatedIds: before.map((row) => parseEntityId(spec.entity, row.id)),
      updatedShortcodes,
    };
  });
}
