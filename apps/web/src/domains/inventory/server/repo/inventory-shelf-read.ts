import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import { garmentType } from "@cubby/schemas/garment";
import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import type { EffectiveInventoryOwnership } from "@cubby/schemas/inventory-ownership";
import type {
  InventoryShelfInput,
  InventoryShelfItem,
  InventoryShelfOut,
} from "@cubby/schemas/inventory-shelf";
import { and, asc, eq, gt, sql } from "drizzle-orm";

import { resolveProductColor } from "~/domains/color/server/policy/resolve-color";
import { loadColorBook } from "~/domains/color/server/repo/color";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { storedEffectivePrice } from "~/domains/product/server/repo/pricing";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database } from "~/server/db";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  artist,
  entityLink,
  inventoryEntry,
  inventoryStockCare,
  location,
  product,
  productCategory,
  vendor,
} from "~/server/db/schema";
import { resolvePublicEntityDisplayCovers } from "~/server/entity-kernel/repo/entity-display-image";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

import { inventoryScaffold } from "./crud";
import {
  emptyInventoryShelfCare,
  loadInventoryShelfCare,
} from "./inventory-shelf-care";
import { isPieceStock } from "./inventory-shelf-care-plan";
import {
  type InventoryShelfDescriptorDecisions,
  inventoryShelfSearchIdentity,
  legacyInventoryShelfType,
  selectInventoryShelfRows,
  inventoryShelfTextFilter,
} from "./inventory-shelf-read-facets";
import { inventoryShelfMembership } from "./inventory-shelf-read-membership";
import {
  loadInventoryShelfAssignments,
  loadInventoryShelfVersions,
} from "./inventory-shelf-write-state";
import { loadEffectiveInventoryOwnership } from "./ownership";
import { effectiveInventoryTagPresets } from "./tag-presets";
import { loadPublishedInventoryValuations } from "./valuation";

const ownershipFields = {
  id: inventoryEntry.id,
  productId: inventoryEntry.productId,
  ownershipMode: inventoryEntry.ownershipMode,
  ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
};

async function readShelfStock(
  db: Database,
  id: InventoryShelfInput["inventoryId"],
  { filters, sorts }: ReturnType<typeof inventoryShelfMembership>,
) {
  const context = await inventoryScaffold.context(
    db,
    { filters, sorts, includeMetrics: false },
    [],
    { projection: false },
  );
  // Unpublished ownership may already resolve from live evidence. Keep those
  // candidates and confirm ownership in one batch before exposing any rows.
  const plan = inventoryScaffold.plan(filters, {
    context,
    membership: "possible",
  });
  return unwrapDb(db)
    .select({
      ...ownershipFields,
      shortcode: inventoryEntry.shortcode,
      productCode: product.shortcode,
      title: product.name,
      aliases: product.aliases,
      model: product.model,
      productTags: product.tags,
      categoryId: product.categoryId,
      category: categorySummarySql(sql`${product.categoryId}`),
      makerName: vendor.name,
      makerCode: vendor.shortcode,
      size: product.size,
      colorway: product.color,
      type: product.garmentType,
      color: product.colorFamily,
      secondaryColor: product.secondaryColorFamily,
      brandId: product.brandId,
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
        plan.where,
        id ? eq(inventoryEntry.shortcode, id) : undefined,
        id ? eq(inventoryEntry.placement, "stock") : undefined,
      ),
    )
    .orderBy(
      ...plan.order(sorts, {
        tieBreaker: sql`${inventoryEntry.createdAt} desc`,
      }),
    );
}

async function readSelectedMakerName(
  db: Database,
  maker: InventoryShelfInput["maker"],
) {
  if (!maker || maker === "@unknown") return undefined;
  const [row] = await unwrapDb(db)
    .select({ name: vendor.name })
    .from(vendor)
    .where(and(eq(vendor.shortcode, maker), notDeleted(vendor)))
    .limit(1);
  return row?.name;
}

async function readSelectedCategoryName(
  db: Database,
  category: InventoryShelfInput["category"],
) {
  if (!category) return undefined;
  const [row] = await unwrapDb(db)
    .select({ name: productCategory.name })
    .from(productCategory)
    .where(
      and(eq(productCategory.shortcode, category), notDeleted(productCategory)),
    )
    .limit(1);
  return row?.name;
}

async function readArtists(db: Database, productIds: ProductId[]) {
  const byProduct = new Map<string, string[]>();
  if (!productIds.length) return byProduct;
  const linked = await unwrapDb(db)
    .select({ productId: entityLink.fromEntityId, name: artist.name })
    .from(entityLink)
    .innerJoin(
      artist,
      and(eq(artist.id, entityLink.toEntityId), notDeleted(artist)),
    )
    .where(
      and(
        liveLinks("productArtist"),
        sql`${entityLink.fromEntityId} = ANY(${uuidArrayParam(productIds)})`,
      ),
    )
    .orderBy(asc(artist.name), asc(artist.shortcode));
  for (const { productId, name } of linked) {
    const artists = byProduct.get(productId);
    if (artists) artists.push(name);
    else byProduct.set(productId, [name]);
  }
  return byProduct;
}

async function readVariantStock(db: Database, productIds: ProductId[]) {
  const stock = await unwrapDb(db)
    .select({ ...ownershipFields, quantity: inventoryEntry.amountValue })
    .from(inventoryEntry)
    .where(
      and(
        notDeleted(inventoryEntry),
        gt(inventoryEntry.amountValue, 0),
        sql`${inventoryEntry.productId} = ANY(${uuidArrayParam(productIds)})`,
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
): InventoryShelfItem["sharedImpact"] {
  const key = ownerKey(owner);
  const others = new Map<string, NonNullable<InventoryShelfItem["owner"]>>();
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
  const decisions = new Map<string, InventoryShelfDescriptorDecisions>();
  if (productIds.length === 0) return decisions;
  for (const assignment of await loadInventoryShelfAssignments(
    db,
    productIds,
  )) {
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

async function readInventoryShelfSnapshot(
  db: Database,
  actor: ActorContext,
  input: InventoryShelfInput,
): Promise<InventoryShelfOut> {
  const member = await currentMemberLedgerParty(db, actor);
  const membership = inventoryShelfMembership(input, member?.shortcode);
  const { scope } = membership;
  const selection: InventoryShelfInput = input.inventoryId ? {} : input;
  const [colors, stock, maker, category] = await Promise.all([
    loadColorBook(db),
    scope === "me" && !member
      ? []
      : readShelfStock(db, input.inventoryId, membership),
    readSelectedMakerName(db, selection.maker),
    readSelectedCategoryName(db, selection.category),
  ]);
  const owners = await loadEffectiveInventoryOwnership(db, stock);
  const matchesText = inventoryShelfTextFilter(selection.text);

  const scoped = stock.flatMap((row) => {
    const ownership = owners.get(row.id);
    return ownership && membership.matchesOwner(ownership)
      ? [{ row, ownership }]
      : [];
  });
  const productIds = [...new Set(scoped.map(({ row }) => row.productId))];
  const [decisions, searchArtists] = await Promise.all([
    readDescriptorDecisions(db, [
      ...new Set(
        scoped.flatMap(({ row }) =>
          (row.category?.feature === "apparel" && row.type === null) ||
          (row.color === null && (row.colorway || selection.text))
            ? [row.productId]
            : [],
        ),
      ),
    ]),
    selection.text && !inventoryShelfSearchIdentity(selection.text)
      ? readArtists(db, productIds)
      : undefined,
  ]);

  const candidates = scoped.flatMap(({ row, ownership }) => {
    const isApparel = row.category?.feature === "apparel";
    const held = decisions.get(recordScopeKey("product", row.productId));
    const color = resolveProductColor(colors, {
      brandId: row.brandId,
      color: row.colorway,
      colorFamily: row.color,
      secondaryColorFamily: row.secondaryColor,
      colorSwatchHex: row.swatch,
      noColor: held?.primaryColor,
      noSecondColor: held?.secondaryColor,
    });
    const fallback = {
      colorFamily: row.color === null ? color.families[0] : undefined,
      secondaryColorFamily:
        row.secondaryColor === null ? color.families[1] : undefined,
      type:
        isApparel && row.type === null && !held?.type
          ? legacyInventoryShelfType(row.category?.name)
          : undefined,
    };
    const person = ownership.effectiveOwner;
    const item = {
      id: parseShortcodeFor("inventory", row.shortcode),
      productId: parseShortcodeFor("product", row.productCode),
      title: row.title,
      canEdit:
        actor.channel !== "system" &&
        member !== null &&
        (person?.id === member.shortcode ||
          (row.ownershipMode === "explicit" &&
            row.ownerLedgerPartyId === null)),
      isApparel,
      isPieceStock: isPieceStock(row.quantity, row.unit),
      category: row.category
        ? { id: row.category.id, name: row.category.name }
        : null,
      type: isApparel
        ? (garmentType.safeParse(row.type).data ?? fallback.type ?? null)
        : null,
      maker:
        row.makerCode && row.makerName
          ? {
              id: parseShortcodeFor("vendor", row.makerCode),
              name: row.makerName,
            }
          : null,
      size: isApparel ? row.size : null,
      colorway: row.colorway,
      colorFamily: color.families[0] ?? null,
      secondaryColorFamily: color.families[1] ?? null,
      color: { ...color, name: row.colorway },
      location: {
        id: parseShortcodeFor("location", row.locationCode),
        name: row.locationName,
      },
      owner: person ? { id: person.id, name: person.name } : null,
      productTags: row.productTags ?? [],
      quantity: row.quantity,
      unit: row.unit,
    };
    const categoryPath = row.category?.path ?? [];
    const searchable = {
      ...item,
      categoryNames: categoryPath.map(({ name }) => name),
      catalog: {
        isApparel,
        identifiers: [item.id, item.productId],
        model: row.model,
        descriptions: [
          ...(row.aliases ?? []),
          ...item.productTags,
          ...(searchArtists?.get(row.productId) ?? []),
          ...(isApparel ? [] : [item.location.name]),
        ],
      },
    };
    if (!matchesText(searchable, held, fallback)) return [];
    return [{ source: row, ownership, categoryPath, ...item }];
  });

  const careGroups =
    candidates.length > 0 &&
    (selection.tag !== undefined || membership.facets.includes("tag"))
      ? await unwrapDb(db)
          .select({
            id: inventoryStockCare.inventoryEntryId,
            groups: inventoryStockCare.groups,
          })
          .from(inventoryStockCare)
          .where(
            sql`${inventoryStockCare.inventoryEntryId} = ANY(${uuidArrayParam(candidates.map(({ source }) => source.id))})`,
          )
      : [];
  const groupsById = new Map(careGroups.map(({ id, groups }) => [id, groups]));
  const { rows, ...summary } = selectInventoryShelfRows(
    candidates.map((row) => ({
      ...row,
      groups: groupsById.get(row.source.id) ?? [],
    })),
    selection,
    { maker, category },
    membership.facets,
  );
  const offset = selection.offset ?? 0;
  const page = rows.slice(offset, offset + (selection.limit ?? 40));
  const nextOffset =
    offset + page.length < rows.length ? offset + page.length : null;
  if (!page.length) return { ...summary, scope, items: [], nextOffset };

  const pageProductIds = [
    ...new Set(page.map(({ source }) => source.productId)),
  ];
  const pageStockIds = page.map(({ source }) => source.id);
  const [
    covers,
    versions,
    variants,
    care,
    presets,
    artists,
    valuations,
    productPrices,
  ] = await Promise.all([
    resolvePublicEntityDisplayCovers(
      db,
      page.map((row) => ({
        entityKind: "inventory" as const,
        entityId: row.id,
      })),
    ),
    loadInventoryShelfVersions(db, pageStockIds),
    readVariantStock(db, pageProductIds),
    loadInventoryShelfCare(db, pageStockIds),
    effectiveInventoryTagPresets(db, [
      ...new Set(
        page.flatMap(({ source }) =>
          source.categoryId ? [source.categoryId] : [],
        ),
      ),
    ]),
    searchArtists ?? readArtists(db, pageProductIds),
    loadPublishedInventoryValuations(db, pageStockIds),
    loadStoredDerived(db, "product", pageProductIds, ["price"]),
  ]);

  const items: InventoryShelfItem[] = page.map(
    ({ source, ownership, groups: _groups, categoryPath: _path, ...item }) => {
      const cover = covers.get(entityRefKey("inventory", item.id));
      const version = versions.get(source.id);
      if (!version)
        throw new Error(
          "Inventory version is missing for a live inventory entry.",
        );
      const tagPresets = source.categoryId
        ? presets.get(source.categoryId)
        : undefined;
      return {
        ...item,
        valuation: valuations.get(source.id)?.value ?? null,
        productPrice: storedEffectivePrice(productPrices, {
          id: source.productId,
          category: source.category,
        }),
        version,
        ownershipEvidenceFingerprint:
          item.canEdit && source.ownershipMode !== "explicit"
            ? ownership.evidenceFingerprint
            : undefined,
        care:
          item.canEdit && source.ownershipMode === "explicit"
            ? (care.get(source.id) ?? emptyInventoryShelfCare)
            : {
                ...emptyInventoryShelfCare,
                groups: care.get(source.id)?.groups ?? [],
              },
        tagPresets: tagPresets?.tagPresets ?? [],
        hiddenTagPresets: tagPresets?.hiddenTagPresets ?? [],
        artists: artists.get(source.productId) ?? [],
        cover:
          cover && cover.sourceClass !== "brand-mark"
            ? { id: cover.id, url: preferredImageUrl(cover) }
            : null,
        sharedImpact: sharedImpact(
          ownership,
          variants.get(source.productId) ?? [],
        ),
      };
    },
  );
  return { ...summary, scope, items, nextOffset };
}

/** Keep displayed stock, shared impact and optimistic versions on one snapshot. */
export function readInventoryShelf(
  db: Database,
  actor: ActorContext,
  input: InventoryShelfInput,
): Promise<InventoryShelfOut> {
  return withTransactionDatabase(
    db,
    (tx) => readInventoryShelfSnapshot(tx, actor, input),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
