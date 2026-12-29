import { inventorySchemaBindings } from "~/entity/generated/entity-schema-bindings.inventory.gen";
import type { Database } from "~/server/db";
import type {
  EntityKernelContext,
  EntityRepository,
} from "~/server/entity-kernel/adapter";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  checkUniqueProductDuplicate,
  createInventoryEntry,
  deleteInventoryEntries,
  inventoryScaffold,
  updateInventoryEntry,
} from "./crud";

const inventoryShortcodes = bindShortcodeResolver("inventory");
const productShortcodes = bindShortcodeResolver("product");
const locationShortcodes = bindShortcodeResolver("location");
const ledgerPartyShortcodes = bindShortcodeResolver("ledgerParty");
const expenseShortcodes = bindShortcodeResolver("expense");
const purchaseShortcodes = bindShortcodeResolver("purchase");

const resolveOptional = async <T>(
  db: Database,
  resolve: (db: Database, code: string) => Promise<T>,
  code: string | null | undefined,
) => (code === undefined || code === null ? code : resolve(db, code));

type CreateInput = Parameters<
  NonNullable<EntityRepository<"inventory">["create"]>
>[2];
type UpdateInput = Parameters<
  NonNullable<EntityRepository<"inventory">["update"]>
>[3];
const resolveCreate = async (ctx: EntityKernelContext, data: CreateInput) => {
  const [
    productId,
    locationId,
    ownerLedgerPartyId,
    sourceExpenseId,
    sourcePurchaseId,
  ] = await Promise.all([
    productShortcodes.one(ctx.db, data.productId),
    locationShortcodes.one(ctx.db, data.locationId),
    resolveOptional(ctx.db, ledgerPartyShortcodes.one, data.ownerLedgerPartyId),
    resolveOptional(ctx.db, expenseShortcodes.one, data.sourceExpenseId),
    resolveOptional(ctx.db, purchaseShortcodes.one, data.sourcePurchaseId),
  ]);
  const duplicate = await checkUniqueProductDuplicate(
    ctx.db,
    productId,
    locationId,
    data.placement,
  );
  if (duplicate)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Unique product ${duplicate.productName} is already inventoried at ${duplicate.locationName}`,
    );
  return {
    ...data,
    productId,
    locationId,
    ownerLedgerPartyId,
    sourceExpenseId,
    sourcePurchaseId,
  };
};
const resolveUpdate = async (ctx: EntityKernelContext, data: UpdateInput) => {
  const [
    productId,
    locationId,
    ownerLedgerPartyId,
    sourceExpenseId,
    sourcePurchaseId,
  ] = await Promise.all([
    data.productId ? productShortcodes.one(ctx.db, data.productId) : undefined,
    data.locationId
      ? locationShortcodes.one(ctx.db, data.locationId)
      : undefined,
    resolveOptional(ctx.db, ledgerPartyShortcodes.one, data.ownerLedgerPartyId),
    resolveOptional(ctx.db, expenseShortcodes.one, data.sourceExpenseId),
    resolveOptional(ctx.db, purchaseShortcodes.one, data.sourcePurchaseId),
  ]);
  return {
    ...data,
    productId,
    locationId,
    ownerLedgerPartyId,
    sourceExpenseId,
    sourcePurchaseId,
  };
};

export const inventoryRepository = defineRepository("inventory", {
  schemas: inventorySchemaBindings,
  scaffold: inventoryScaffold,
  create: async (ctx, fields, data) =>
    createInventoryEntry.read(
      fields,
      ctx.db,
      await resolveCreate(ctx, data),
      ctx.actorContext,
    ),
  update: async (ctx, fields, shortcode, data) =>
    updateInventoryEntry.read(
      fields,
      ctx.db,
      await inventoryShortcodes.one(ctx.db, shortcode),
      await resolveUpdate(ctx, data),
      ctx.actorContext,
    ),
  delete: async (ctx, shortcodes) => {
    const ids = await inventoryShortcodes.all(ctx.db, shortcodes);
    await deleteInventoryEntries(ctx.db, ids, ctx.actorContext);
    await recordChange(ctx.db, { kind: "source", categories: ["inventory"] });
  },
});
