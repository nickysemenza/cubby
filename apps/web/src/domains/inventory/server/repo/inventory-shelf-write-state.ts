import type { ActorContext } from "@cubby/schemas/context";
import type {
  InventoryId,
  ProductId,
  TaskShortcode,
} from "@cubby/schemas/identifiers";
import type { EditInventoryShelfInput } from "@cubby/schemas/inventory-shelf";
import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { categoryFeatureSql } from "~/domains/product-category/server/repo/category-feature";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import {
  liveProductAndLocation,
  stockOnly,
} from "~/server/db/computed/inventory-placement";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  decision,
  inventoryEntry,
  ledgerParty,
  product,
  task,
} from "~/server/db/schema";
import {
  inventoryStockCare,
  inventoryTagTask,
} from "~/server/db/tables/inventory-shelf-care";
import { createAppError } from "~/server/errors/app-error";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { loadEffectiveInventoryOwnership } from "./ownership";

export const inventoryShelfStale = () =>
  createAppError(
    "INVENTORY_STALE",
    "Inventory changed. Refresh the item and try again.",
  );

export const inventoryShelfHold = (message: string) =>
  createAppError("CONSTRAINT_VIOLATION", message);

export async function requireInventoryShelfMember(
  tx: DrizzleTransaction,
  actor: ActorContext,
) {
  const member = await currentMemberLedgerParty(tx, actor);
  const [current] = member
    ? await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(
          and(
            eq(ledgerParty.id, member.id),
            eq(ledgerParty.userId, actor.userId),
            notDeleted(ledgerParty),
          ),
        )
        .for("share")
    : [];
  if (!current || !member || actor.channel === "system")
    throw inventoryShelfHold(
      "Sign in as a household member to edit inventory.",
    );
  return member;
}

export async function inventoryShelfEditRestriction(
  tx: DrizzleTransaction,
  entry: typeof inventoryEntry.$inferSelect,
  member: Awaited<ReturnType<typeof requireInventoryShelfMember>>,
  changeKind: EditInventoryShelfInput["change"]["kind"],
) {
  const privateCare = changeKind === "notes" || changeKind === "reminder";
  const ownerRequired = "Only the owner can make this inventory change.";
  if (entry.ownershipMode === "explicit") {
    if (entry.ownerLedgerPartyId === member.id) return null;
    if (
      entry.ownerLedgerPartyId === null &&
      (changeKind === "tags" || privateCare)
    )
      return null;
    return ownerRequired;
  }
  const owners = await loadEffectiveInventoryOwnership(tx, [entry]);
  if (owners.get(entry.id)?.effectiveOwner?.id !== member.shortcode)
    return ownerRequired;
  return privateCare
    ? "Confirm ownership before editing notes or reminders for this stock."
    : null;
}

const inventoryShelfProductFields = [
  "name",
  "garmentType",
  "colorFamily",
  "secondaryColorFamily",
  "colorSwatchHex",
  "size",
  "brandId",
] as const;

export const inventoryShelfRevision = (table: PgTable) =>
  sql<string>`${table}.${sql.identifier("xmin")}::text`;

const assignmentSubject = (id: ProductId) => recordScopeKey("product", id);

export function loadInventoryShelfReminderLinks(
  db: Database,
  ids: InventoryId[],
) {
  return getDb(db)
    .select({
      inventoryId: inventoryTagTask.inventoryEntryId,
      tag: inventoryTagTask.tag,
      taskId: task.id,
      code: task.shortcode,
      dueDate: task.dueDate,
      status: task.status,
      deletedAt: task.deletedAt,
      taskRevision: inventoryShelfRevision(task),
      linkRevision: inventoryShelfRevision(inventoryTagTask),
    })
    .from(inventoryTagTask)
    .innerJoin(task, eq(task.id, inventoryTagTask.taskId))
    .where(inArray(inventoryTagTask.inventoryEntryId, ids))
    .orderBy(asc(inventoryTagTask.inventoryEntryId), asc(inventoryTagTask.tag));
}

/** Latest decision per field, including releases and same-value reassignments. */
export async function loadInventoryShelfAssignments(
  db: Database | DrizzleTransaction,
  ids: ProductId[],
) {
  return unwrapDb(db)
    .selectDistinctOn([decision.subject, decision.slot], {
      id: decision.id,
      subject: decision.subject,
      slot: decision.slot,
      kind: decision.kind,
      value: decision.value,
      proposalHash: decision.proposalHash,
    })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        inArray(decision.subject, ids.map(assignmentSubject)),
        inArray(decision.slot, inventoryShelfProductFields),
      ),
    )
    .orderBy(
      decision.subject,
      decision.slot,
      sql`${decision.at} DESC`,
      sql`${decision.id} DESC`,
    );
}

/**
 * The read and write paths share the version. It covers the product, complete
 * variant impact, source stock including a pending tombstone, the care row,
 * and all of its task links and revisions. Write callers already hold locks.
 */
export async function loadInventoryShelfVersions(
  db: Database,
  ids: InventoryId[],
) {
  if (!ids.length) return new Map<InventoryId, string>();
  const query = getDb(db);
  const productIds = query
    .select({ productId: inventoryEntry.productId })
    .from(inventoryEntry)
    .where(inArray(inventoryEntry.id, ids));
  const rows = await query
    .select({
      stock: inventoryEntry,
      stockRevision: inventoryShelfRevision(inventoryEntry),
      care: inventoryStockCare,
      productRevision: inventoryShelfRevision(product),
      variant: {
        name: product.name,
        garmentType: product.garmentType,
        colorFamily: product.colorFamily,
        secondaryColorFamily: product.secondaryColorFamily,
        colorSwatchHex: product.colorSwatchHex,
        size: product.size,
        brandId: product.brandId,
        color: product.color,
      },
      productDeletedAt: product.deletedAt,
      careRevision: sql<string | null>`${inventoryStockCare}.xmin::text`,
      feature: effectiveFieldSql("productCategory", "feature", {
        id: sql`${product.categoryId}`,
      }),
    })
    .from(inventoryEntry)
    .innerJoin(product, eq(inventoryEntry.productId, product.id))
    .leftJoin(
      inventoryStockCare,
      eq(inventoryStockCare.inventoryEntryId, inventoryEntry.id),
    )
    .where(
      and(
        inArray(inventoryEntry.productId, productIds),
        or(notDeleted(inventoryEntry), inArray(inventoryEntry.id, ids)),
      ),
    )
    .orderBy(asc(inventoryEntry.id));
  const links = await loadInventoryShelfReminderLinks(db, ids);
  const reminders = new Map<InventoryId, typeof links>();
  for (const link of links) {
    const stockLinks = reminders.get(link.inventoryId) ?? [];
    stockLinks.push(link);
    reminders.set(link.inventoryId, stockLinks);
  }
  const variants = [...new Set(rows.map(({ stock }) => stock.productId))];
  const owners = await loadEffectiveInventoryOwnership(
    db,
    rows.map(({ stock }) => stock),
  );
  const assignments = variants.length
    ? await loadInventoryShelfAssignments(db, variants)
    : [];
  const impact = new Map<ProductId, unknown[]>();
  for (const { stock, stockRevision } of rows) {
    if (stock.deletedAt) continue;
    const siblings = impact.get(stock.productId) ?? [];
    siblings.push([
      stock.id,
      stockRevision,
      owners.get(stock.id)?.effectiveOwner?.id ?? null,
    ]);
    impact.set(stock.productId, siblings);
  }
  const assignmentIdsBySubject = new Map<string, string[]>();
  for (const assignment of assignments) {
    let idsForSubject = assignmentIdsBySubject.get(assignment.subject);
    if (!idsForSubject) {
      idsForSubject = [];
      assignmentIdsBySubject.set(assignment.subject, idsForSubject);
    }
    idsForSubject.push(assignment.id);
  }
  const requested = new Set(ids);
  return new Map(
    await Promise.all(
      rows.flatMap((row) => {
        if (!requested.has(row.stock.id)) return [];
        const {
          stock,
          stockRevision,
          productRevision,
          productDeletedAt,
          careRevision,
          feature,
        } = row;
        return [
          sha256CanonicalJson(
            jsonSnapshot.parse({
              id: stock.id,
              stockRevision,
              stock,
              productRevision,
              variant: row.variant,
              productDeletedAt,
              careRevision,
              care: row.care,
              reminders: reminders.get(stock.id) ?? [],
              feature,
              owner: owners.get(stock.id)?.evidenceFingerprint,
              impact: impact.get(stock.productId),
              assignments:
                assignmentIdsBySubject.get(
                  assignmentSubject(stock.productId),
                ) ?? [],
            }),
          ).then((version) => [stock.id, version] as const),
        ];
      }),
    ),
  );
}

export async function lockInventoryShelfProducts(
  tx: DrizzleTransaction,
  ids: ProductId[],
) {
  return tx
    .select()
    .from(product)
    .where(inArray(product.id, ids))
    .orderBy(asc(product.id))
    .for("no key update");
}

export async function lockInventoryShelfStock(
  tx: DrizzleTransaction,
  ids: ProductId[],
  include: InventoryId[],
) {
  return tx
    .select()
    .from(inventoryEntry)
    .where(
      and(
        inArray(inventoryEntry.productId, ids),
        or(notDeleted(inventoryEntry), inArray(inventoryEntry.id, include)),
      ),
    )
    .orderBy(asc(inventoryEntry.id))
    .for("update");
}

export async function assertInventoryShelfStock(
  tx: DrizzleTransaction,
  id: InventoryId,
  productId: ProductId,
) {
  const [entry] = await tx
    .select({
      isApparel: categoryFeatureSql(sql`${product.categoryId}`, "apparel"),
    })
    .from(inventoryEntry)
    .innerJoin(product, eq(product.id, inventoryEntry.productId))
    .where(
      and(
        eq(inventoryEntry.id, id),
        eq(inventoryEntry.productId, productId),
        stockOnly(),
        gt(inventoryEntry.amountValue, 0),
        notDeleted(inventoryEntry),
        liveProductAndLocation(),
      ),
    );
  if (!entry) throw inventoryShelfStale();
  return entry;
}

/** Freeze independent Task edits, including detached Tasks an undo would relink. */
export async function lockInventoryShelfReminders(
  tx: DrizzleTransaction,
  ids: InventoryId[],
  detached: TaskShortcode[] = [],
) {
  if (!ids.length && !detached.length) return;
  const linked = tx
    .select({ id: inventoryTagTask.taskId })
    .from(inventoryTagTask)
    .where(inArray(inventoryTagTask.inventoryEntryId, ids));
  await tx
    .select({ id: task.id })
    .from(task)
    .where(
      or(
        inArray(task.id, linked),
        detached.length ? inArray(task.shortcode, detached) : undefined,
      ),
    )
    .orderBy(asc(task.id))
    .for("update", { of: task });
}
