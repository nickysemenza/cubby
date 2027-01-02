import type { ActorContext } from "@cubby/schemas/context";
import type { WishlistItemCreateInput } from "@cubby/schemas/entity-contracts/wishlistItem";
import { wishlistItemRawOut as rawWishlistItemOut } from "@cubby/schemas/entity-contracts/wishlistItem";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import { loadSavedPrices } from "~/domains/product/server/repo/pricing";
import {
  wishlistItemRepositoryReadSchema,
  wishlistItemSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.wishlistItem.gen";
import type { Database } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { outer, related } from "~/server/db/helpers/related";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import {
  expense,
  ledgerParty,
  product,
  purchase,
  vendor,
  wishlistItem,
} from "~/server/db/schema";
import {
  asActor,
  createEntityCrud,
  defineMutationWriter,
  defineRepository,
  type MutationReceipt,
  readMutationById,
  writerResult,
} from "~/server/entity-kernel/repo/repository";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { listScaffold } from "~/server/generic/list/repo/list";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

const wishlistProduct = related(product, (p) =>
  eq(p.id, outer(wishlistItem.productId)),
);
const wishlistItemTitleSql = sql<string>`COALESCE(
  ${wishlistProduct.value<string>((p) => p.name)},
  ${outer(wishlistItem.shortcode)}
)`;

/** Mirrors the batch `latestPurchaseId != null` acquisition check in SQL so
 * `effectiveBought` filters apply before pagination and grouping. */
const wishlistItemHasVendorPurchaseSql = sql<boolean>`EXISTS (
  SELECT 1
  FROM "Expense" e
  INNER JOIN "Purchase" p
    ON p."id" = e."purchaseId"
   AND ${notDeleted("p")}
  WHERE e."productId" = "WishlistItem"."productId"
    AND ${notDeleted("e")}
    AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
    AND e."costMinor" > 0
    AND ${sql.raw(actualExpenseSql("e"))}
)`;

export const wishlistItemScaffold = listScaffold("wishlistItem", wishlistItem, {
  readSchema: wishlistItemRepositoryReadSchema,
  derived: {
    effectiveBought: sql<boolean>`(${wishlistItem.boughtAt} IS NOT NULL OR ${wishlistItemHasVendorPurchaseSql})`,
  },
  read: {
    columns: { displayName: wishlistItemTitleSql },
    bindings: (bind) => {
      const details = bind.batch(async ({ db, rows }) => {
        const client = unwrapDb(db);
        const productIds = [...new Set(rows.map((row) => row.productId))];
        const partyIds = [...new Set(rows.map((row) => row.ledgerPartyId))];

        const [prices, productRows, partyRows, purchaseRows] =
          await Promise.all([
            loadSavedPrices(db, productIds),
            productIds.length
              ? client
                  .select({
                    id: product.id,
                    name: product.name,
                    brandName: vendor.name,
                  })
                  .from(product)
                  .leftJoin(
                    vendor,
                    and(eq(product.brandId, vendor.id), notDeleted(vendor)),
                  )
                  .where(
                    and(inArray(product.id, productIds), notDeleted(product)),
                  )
              : [],
            partyIds.length
              ? client
                  .select({ id: ledgerParty.id, name: ledgerParty.name })
                  .from(ledgerParty)
                  .where(
                    and(
                      inArray(ledgerParty.id, partyIds),
                      notDeleted(ledgerParty),
                    ),
                  )
              : [],
            productIds.length
              ? client
                  .select({
                    productId: expense.productId,
                    purchaseShortcode: purchase.shortcode,
                  })
                  .from(expense)
                  .innerJoin(
                    purchase,
                    and(
                      eq(expense.purchaseId, purchase.id),
                      notDeleted(purchase),
                    ),
                  )
                  .where(
                    and(
                      inArray(expense.productId, productIds),
                      notDeleted(expense),
                      eq(expense.economicRole, "vendor"),
                      gt(expense.cost, 0n),
                      actualExpense(),
                    ),
                  )
                  .orderBy(
                    sql`${expense.date} DESC NULLS LAST`,
                    desc(expense.createdAt),
                  )
              : [],
          ]);

        const byProduct = new Map(productRows.map((row) => [row.id, row]));
        const byParty = new Map(partyRows.map((row) => [row.id, row.name]));
        const latestPurchaseByProduct = new Map<string, PurchaseShortcode>();
        for (const row of purchaseRows) {
          if (!row.productId || latestPurchaseByProduct.has(row.productId))
            continue;
          latestPurchaseByProduct.set(
            row.productId,
            parseShortcodeFor("purchase", row.purchaseShortcode),
          );
        }

        return { prices, byProduct, byParty, latestPurchaseByProduct };
      });

      return [
        details.fields(
          rawWishlistItemOut.pick({
            productName: true,
            ledgerPartyName: true,
            brandName: true,
            price: true,
            latestPurchaseId: true,
            effectiveBought: true,
          }),
          (row, { prices, byProduct, byParty, latestPurchaseByProduct }) => {
            const prod = byProduct.get(row.productId);
            const latestPurchaseId =
              latestPurchaseByProduct.get(row.productId) ?? null;
            const productName = prod?.name ?? null;
            return {
              productName,
              ledgerPartyName: byParty.get(row.ledgerPartyId) ?? null,
              brandName: prod?.brandName ?? null,
              // What a store asks now, not what an earlier one cost.
              price: prices.get(row.productId)?.price ?? null,
              latestPurchaseId,
              effectiveBought: row.boughtAt != null || latestPurchaseId != null,
            };
          },
        ),
      ];
    },
  },
});

const normalizeTags = (tags: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
};

const wishlistItemCrud = createEntityCrud({
  table: wishlistItem,
  entity: "wishlistItem",
  scaffold: wishlistItemScaffold,
  output: rawWishlistItemOut,
  toUpdate: (
    data: Awaited<
      ReturnType<typeof ENTITY_STORED_WRITES.wishlistItem.update>
    >["data"],
  ) =>
    buildPartialUpdateValues({
      ...data,
      ...(data.tags !== undefined ? { tags: normalizeTags(data.tags) } : {}),
    }),
});

export const readWishlistItemById = wishlistItemCrud.getByID;

export const createWishlistItem = defineMutationWriter({
  entity: "wishlistItem",
  read: async (
    receipt: MutationReceipt<"wishlistItem">,
    db: Database,
    _data: WishlistItemCreateInput,
    _actor: ActorContext,
  ) => readMutationById(wishlistItemCrud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: WishlistItemCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      const productId = await resolveOrThrow(tx, "product", data.productId);
      const ledgerPartyId = await resolveOrThrow(
        tx,
        "ledgerParty",
        data.ledgerPartyId,
      );

      // The live-row lock below cannot serialize the first save of a pair.
      const lockKey = JSON.stringify([
        "wishlist-item",
        ledgerPartyId,
        productId,
      ]);
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
      );

      const normalizedNote =
        data.note !== undefined ? data.note?.trim() || null : undefined;
      const normalizedTags =
        data.tags !== undefined ? normalizeTags(data.tags) : undefined;

      const [existing] = await tx
        .select({
          id: wishlistItem.id,
          note: wishlistItem.note,
          tags: wishlistItem.tags,
        })
        .from(wishlistItem)
        .where(
          and(
            eq(wishlistItem.ledgerPartyId, ledgerPartyId),
            eq(wishlistItem.productId, productId),
            isNull(wishlistItem.deletedAt),
          ),
        )
        .limit(1)
        .for("update");

      if (existing) {
        const mergedTags =
          normalizedTags !== undefined
            ? normalizeTags([...existing.tags, ...normalizedTags])
            : undefined;
        const tagsChanged =
          mergedTags !== undefined &&
          (mergedTags.length !== existing.tags.length ||
            mergedTags.some((tag, i) => tag !== existing.tags[i]));
        const noteChanged =
          normalizedNote !== undefined && normalizedNote !== existing.note;

        if (noteChanged || tagsChanged) {
          await tx
            .update(wishlistItem)
            .set({
              ...(noteChanged ? { note: normalizedNote } : {}),
              ...(tagsChanged ? { tags: mergedTags } : {}),
              updatedAt: new Date(),
            })
            .where(eq(wishlistItem.id, existing.id));
          await logAuditEntry(tx, actor, {
            entityKind: "wishlistItem",
            entityId: existing.id,
            action: "update",
            changes: {
              ...(noteChanged
                ? { note: { from: existing.note, to: normalizedNote } }
                : {}),
              ...(tagsChanged
                ? { tags: { from: existing.tags, to: mergedTags } }
                : {}),
            },
          });
        }
        return parseEntityId("wishlistItem", existing.id);
      }

      const row = await insertWithShortcode(tx, "wishlistItem", {
        productId,
        ledgerPartyId,
        tags: normalizedTags ?? [],
        note: normalizedNote ?? null,
        boughtAt: data.boughtAt ?? null,
      });
      await logAuditEntry(tx, actor, {
        entityKind: "wishlistItem",
        entityId: row.id,
        action: "create",
      });
      return parseEntityId("wishlistItem", row.id);
    });
    return readOutput({ entityId: id });
  },
});

export const updateWishlistItem = wishlistItemCrud.updateWriter(
  ENTITY_STORED_WRITES.wishlistItem.update,
  writerResult,
);

export const wishlistItemRepository = defineRepository("wishlistItem", {
  schemas: wishlistItemSchemaBindings,
  scaffold: wishlistItemScaffold,
  create: asActor(createWishlistItem.read),
  update: asActor(updateWishlistItem.read),
});
