import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import {
  agreeingGarmentSwatch,
  garmentColorFamily,
  garmentType,
} from "@cubby/schemas/garment";
import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import type { EffectiveInventoryOwnership } from "@cubby/schemas/inventory-ownership";
import type {
  WardrobeInput,
  WardrobeItem,
  WardrobeOut,
} from "@cubby/schemas/wardrobe";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { categoryFeatureSql } from "~/domains/product-category/server/repo/category-feature";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database } from "~/server/db";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { inventoryEntry, location, product, vendor } from "~/server/db/schema";
import { resolvePublicEntityDisplayCovers } from "~/server/entity-kernel/repo/entity-display-image";

import { loadEffectiveInventoryOwnership } from "./ownership";
import { emptyWardrobeCare, loadWardrobeCare } from "./wardrobe-care";
import {
  type WardrobeDescriptorDecisions,
  legacyWardrobeColor,
  legacyWardrobeType,
  selectWardrobeRows,
  wardrobeTextFilter,
} from "./wardrobe-read-facets";
import {
  loadWardrobeAssignments,
  loadWardrobeVersions,
} from "./wardrobe-write-state";

const ownershipFields = {
  id: inventoryEntry.id,
  productId: inventoryEntry.productId,
  ownershipMode: inventoryEntry.ownershipMode,
  ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
};

const readApparelStock = (db: Database, id: WardrobeInput["inventoryId"]) =>
  unwrapDb(db)
    .select({
      ...ownershipFields,
      shortcode: inventoryEntry.shortcode,
      productCode: product.shortcode,
      title: product.name,
      category: categorySummarySql(sql`${product.categoryId}`),
      makerName: vendor.name,
      makerCode: vendor.shortcode,
      size: product.size,
      colorway: product.color,
      type: product.garmentType,
      color: product.colorFamily,
      secondaryColor: product.secondaryColorFamily,
      swatch: product.colorSwatchHex,
      locationCode: location.shortcode,
      locationName: location.name,
      quantity: inventoryEntry.amountValue,
      unit: inventoryEntry.amountUnit,
    })
    .from(inventoryEntry)
    .innerJoin(
      product,
      and(eq(product.id, inventoryEntry.productId), notDeleted(product)),
    )
    .innerJoin(
      location,
      and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
    )
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(
      and(
        notDeleted(inventoryEntry),
        id ? eq(inventoryEntry.shortcode, id) : undefined,
        eq(inventoryEntry.placement, "stock"),
        gt(inventoryEntry.amountValue, 0),
        categoryFeatureSql(sql`${product.categoryId}`, "apparel"),
      ),
    )
    .orderBy(asc(product.name), asc(inventoryEntry.id));

async function readSelectedMakerName(
  db: Database,
  maker: WardrobeInput["maker"],
) {
  if (!maker || maker === "@unknown") return undefined;
  const [row] = await unwrapDb(db)
    .select({ name: vendor.name })
    .from(vendor)
    .where(and(eq(vendor.shortcode, maker), notDeleted(vendor)))
    .limit(1);
  return row?.name;
}

async function readVariantStock(db: Database, productIds: ProductId[]) {
  const stock = await unwrapDb(db)
    .select({ ...ownershipFields, quantity: inventoryEntry.amountValue })
    .from(inventoryEntry)
    .where(
      and(
        notDeleted(inventoryEntry),
        gt(inventoryEntry.amountValue, 0),
        inArray(inventoryEntry.productId, productIds),
      ),
    );
  const owners = await loadEffectiveInventoryOwnership(db, stock);
  const byProduct = new Map<
    ProductId,
    {
      owner: EffectiveInventoryOwnership;
      quantity: number;
    }[]
  >();
  for (const row of stock) {
    const owner = owners.get(row.id);
    if (!owner) continue;
    const siblings = byProduct.get(row.productId) ?? [];
    siblings.push({ owner, quantity: row.quantity });
    byProduct.set(row.productId, siblings);
  }
  return byProduct;
}

const ownerKey = (owner: EffectiveInventoryOwnership) =>
  owner.effectiveOwner?.id ??
  (owner.source === "household" ? "household" : "unknown");

function sharedImpact(
  owner: EffectiveInventoryOwnership,
  siblings: { owner: EffectiveInventoryOwnership; quantity: number }[],
): WardrobeItem["sharedImpact"] {
  const key = ownerKey(owner);
  const others = new Map<string, NonNullable<WardrobeItem["owner"]>>();
  let otherOwnerQuantity = 0;
  for (const sibling of siblings) {
    if (ownerKey(sibling.owner) === key) continue;
    otherOwnerQuantity += sibling.quantity;
    const person = sibling.owner.effectiveOwner;
    if (person) others.set(person.id, { id: person.id, name: person.name });
  }
  return {
    otherOwners: [...others.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    ),
    otherOwnerQuantity,
  };
}

async function readDescriptorDecisions(db: Database, productIds: ProductId[]) {
  const decisions = new Map<string, WardrobeDescriptorDecisions>();
  if (productIds.length === 0) return decisions;
  for (const assignment of await loadWardrobeAssignments(db, productIds)) {
    if (assignment.kind !== "none" && assignment.kind !== "set") continue;
    const current = decisions.get(assignment.subject) ?? {
      primaryColor: false,
      secondaryColor: false,
      type: false,
    };
    if (assignment.slot === "garmentType") current.type = true;
    if (assignment.slot === "colorFamily") current.primaryColor = true;
    if (assignment.slot === "secondaryColorFamily")
      current.secondaryColor = true;
    decisions.set(assignment.subject, current);
  }
  return decisions;
}

async function readWardrobeSnapshot(
  db: Database,
  actor: ActorContext,
  input: WardrobeInput,
): Promise<WardrobeOut> {
  const scope = input.scope ?? "me";
  const member = await currentMemberLedgerParty(db, actor);
  const [stock, selectedMakerName] =
    scope === "me" && !member
      ? ([[], undefined] as const)
      : await Promise.all([
          readApparelStock(db, input.inventoryId),
          readSelectedMakerName(db, input.maker),
        ]);
  const owners = await loadEffectiveInventoryOwnership(db, [...stock]);
  const matchesText = wardrobeTextFilter(input.text);

  const scoped = stock.flatMap((row) => {
    const ownership = owners.get(row.id);
    if (!ownership) return [];
    const person = ownership.effectiveOwner;
    if (scope === "me" && person?.id !== member?.shortcode) return [];
    if (scope === "household" && ownership.source !== "household") return [];

    return [{ row, ownership, person }];
  });
  const decisions = await readDescriptorDecisions(db, [
    ...new Set(
      scoped.flatMap(({ row }) =>
        row.type === null || row.color === null ? [row.productId] : [],
      ),
    ),
  ]);

  const candidates = scoped.flatMap(({ row, ownership, person }) => {
    const held = decisions.get(recordScopeKey("product", row.productId));
    const fallback = {
      colorFamily:
        row.color === null && !held?.primaryColor
          ? legacyWardrobeColor(row.colorway)
          : undefined,
      type:
        row.type === null && !held?.type
          ? legacyWardrobeType(row.category?.name)
          : undefined,
    };
    const colorFamily =
      garmentColorFamily.safeParse(row.color).data ??
      fallback.colorFamily ??
      null;
    const item = {
      id: parseShortcodeFor("inventory", row.shortcode),
      productId: parseShortcodeFor("product", row.productCode),
      title: row.title,
      canEdit:
        actor.channel !== "system" &&
        !!member &&
        person?.id === member.shortcode,
      isPieceStock: row.unit === "each" && Number.isSafeInteger(row.quantity),
      category: row.category
        ? { id: row.category.id, name: row.category.name }
        : null,
      categoryNames: row.category?.path.map(({ name }) => name) ?? [],
      type: garmentType.safeParse(row.type).data ?? fallback.type ?? null,
      maker:
        row.makerCode && row.makerName
          ? {
              id: parseShortcodeFor("vendor", row.makerCode),
              name: row.makerName,
            }
          : null,
      size: row.size,
      colorway: row.colorway,
      colorFamily,
      secondaryColorFamily: colorFamily
        ? (garmentColorFamily.safeParse(row.secondaryColor).data ?? null)
        : null,
      colorSwatchHex: agreeingGarmentSwatch(colorFamily, row.swatch),
      location: {
        id: parseShortcodeFor("location", row.locationCode),
        name: row.locationName,
      },
      owner: person ? { id: person.id, name: person.name } : null,
      quantity: row.quantity,
    };
    if (!matchesText(item, held, fallback)) return [];
    const { categoryNames: _categoryNames, ...display } = item;
    return [{ source: row, ownership, ...display }];
  });

  const care = await loadWardrobeCare(
    db,
    candidates.map(({ source }) => source.id),
  );
  const { rows, ...summary } = selectWardrobeRows(
    candidates.map((row) => ({
      ...row,
      care: care.get(row.source.id) ?? emptyWardrobeCare,
    })),
    input,
    selectedMakerName,
  );
  const offset = input.offset ?? 0;
  const page = rows.slice(offset, offset + (input.limit ?? 40));
  const nextOffset =
    offset + page.length < rows.length ? offset + page.length : null;
  if (!page.length) return { ...summary, scope, items: [], nextOffset };

  const [covers, versions, variants] = await Promise.all([
    resolvePublicEntityDisplayCovers(
      db,
      page.map((row) => ({
        entityKind: "inventory" as const,
        entityId: row.id,
      })),
    ),
    loadWardrobeVersions(
      db,
      page.map(({ source }) => source.id),
    ),
    readVariantStock(db, [
      ...new Set(page.map(({ source }) => source.productId)),
    ]),
  ]);

  const items: WardrobeItem[] = page.map(({ source, ownership, ...item }) => {
    const cover = covers.get(entityRefKey("inventory", item.id));
    const version = versions.get(source.id);
    if (!version)
      throw new Error(
        "Wardrobe version is missing for a live inventory entry.",
      );
    return {
      ...item,
      version,
      cover:
        cover && cover.sourceClass !== "brand-mark"
          ? { id: cover.id, url: preferredImageUrl(cover) }
          : null,
      sharedImpact: sharedImpact(
        ownership,
        variants.get(source.productId) ?? [],
      ),
    };
  });
  return { ...summary, scope, items, nextOffset };
}

/** Keep displayed stock, shared impact and optimistic versions on one snapshot. */
export function readWardrobe(
  db: Database,
  actor: ActorContext,
  input: WardrobeInput,
): Promise<WardrobeOut> {
  return withTransactionDatabase(
    db,
    (tx) => readWardrobeSnapshot(tx, actor, input),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
