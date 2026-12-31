import type { Amount } from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { FieldResolution } from "@cubby/schemas/field-resolution";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  IngredientId,
  InventoryId,
  LocationId,
  ProductId,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { inventoryValuationGapKind } from "@cubby/schemas/inventory";
import type { InventoryPlacement } from "@cubby/schemas/inventory";
import { inventoryValuationStatus } from "@cubby/schemas/inventory-fields";
import {
  rawInventoryDetail,
  rawInventoryList,
} from "@cubby/schemas/inventory-raw-read";
import { and, eq, inArray, not, or, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import {
  colorBook,
  resolveProductColor,
  type ColorBook,
} from "~/domains/color/server/policy/resolve-color";
import { loadColorBook } from "~/domains/color/server/repo/color";
import { inventoryCatalogGrouping } from "~/domains/inventory/server/repo/catalog-grouping";
import { inventorySearch } from "~/domains/inventory/server/repo/search-read-inventory";
import {
  assertValidRawInventoryOwnership,
  InventorySlotOccupiedError,
  isInventorySlotConflict,
  inventoryOwnershipSlotCondition,
  type InventoryRawOwnership,
} from "~/domains/inventory/server/repo/slot";
import type {
  CreateInventoryEntryData,
  UpdateInventoryEntryData,
} from "~/domains/inventory/server/repo/types";
import { parseLocationType } from "~/domains/location/server/repo/parse-type";
import {
  mapDbProductToInventoryList,
  primaryGtinOf,
} from "~/domains/product/server/repo/mappers";
import {
  loadProductPricing,
  storedEffectivePrice,
} from "~/domains/product/server/repo/pricing";
import { inventoryRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.inventory.gen";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import {
  liveProductAndLocation,
  placementCondition,
  stockOnly,
} from "~/server/db/computed/inventory-placement";
import { declaredStoredSourceSql } from "~/server/db/derived-source-sql";
import {
  boundTransaction,
  databaseForTransaction,
  getDb,
  unwrapDb,
  withTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { updateLiveAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { relations } from "~/server/db/helpers/relations";
import {
  amountFromColumns,
  parseInventoryAmount,
  amountToColumns,
  buildPartialUpdateValues,
} from "~/server/db/helpers/transform";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { getRelationalDb } from "~/server/db/relational";
import {
  inventoryEntry,
  ledgerParty,
  location,
  product,
} from "~/server/db/schema";
import { resolveEntityDisplayImageLists } from "~/server/entity-kernel/repo/entity-display-image";
import {
  type MutationReceipt,
  createEntityReader,
  defineMutationWriter,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import {
  loadStoredDerived,
  storedDerivedSql,
} from "~/server/generic/derived/repo/read";
import { listScaffold } from "~/server/generic/list/repo/list";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { assertLiveTargets, inventoryAuditRow } from "./helpers";
import {
  assertNoInventoryShelfRemindersForDeletion,
  loadInventoryShelfCare,
  saveInventoryShelfCare,
  inventoryShelfCareAfterRecount,
} from "./inventory-shelf-care";
import { loadInventoryShelfAssignments } from "./inventory-shelf-write-state";
import {
  inventoryDetailProduct,
  inventoryEntryOwnershipFields,
  requireLoadedProductPricing,
} from "./mappers";
import {
  assertIndividualOwner,
  inventoryAcquisitionPurchaseIdSql,
  inventoryAcquisitionPurchaseResolution,
  inventoryAcquisitionPurchaseShortcodeSql,
  inventoryOwnerFilterSql,
  loadStoredInventoryOwnershipTraces,
} from "./ownership";
import {
  applyInventoryOwnershipInTransaction,
  assertInventoryShelfOwnerUnchanged,
} from "./ownership-mutations";

export const checkUniqueProductDuplicate = async (
  db: Database,
  productId: ProductId,
  locationId: LocationId,
  placement: InventoryPlacement = "stock",
): Promise<{ productName: string; locationName: string } | null> => {
  if (placement !== "stock") return null;
  const [productData] = await getDb(db)
    .select({ expectedQuantity: product.expectedQuantity, name: product.name })
    .from(product)
    .where(eq(product.id, productId))
    .limit(1);

  if (productData?.expectedQuantity === 1) {
    const existingEntry = await getRelationalDb(
      db,
    ).query.inventoryEntry.findFirst({
      // Scoped to stock. A spare faucet on the shelf plus one wired into the
      // wall is the normal correct state for a single-unit product, not a
      // duplicate worth warning about.
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              eq(inventoryEntry.productId, productId),
              not(eq(inventoryEntry.locationId, locationId)),
              stockOnly(),
              notDeleted(inventoryEntry),
            ),
          ),
      },
      with: {
        location: {
          columns: { name: true },
        },
      },
    });

    if (existingEntry) {
      return {
        productName: productData.name,
        locationName: existingEntry.location.name,
      };
    }
  }

  return null;
};

type ColorHoldMap = ReadonlyMap<
  string,
  { noColor: boolean; noSecondColor: boolean }
>;

const EMPTY_COLOR_BOOK = colorBook([]);
const EMPTY_COLOR_HOLDS: ColorHoldMap = new Map();

async function loadInventoryColorHolds(
  db: Database | DrizzleTransaction,
  productIds: ProductId[],
): Promise<ColorHoldMap> {
  const holds = new Map<string, { noColor: boolean; noSecondColor: boolean }>();
  if (productIds.length === 0) return holds;
  for (const assignment of await loadInventoryShelfAssignments(
    db,
    productIds,
  )) {
    if (assignment.kind !== "none" && assignment.kind !== "set") continue;
    const current = holds.get(assignment.subject) ?? {
      noColor: false,
      noSecondColor: false,
    };
    if (assignment.slot === "colorFamily") current.noColor = true;
    if (assignment.slot === "secondaryColorFamily")
      current.noSecondColor = true;
    holds.set(assignment.subject, current);
  }
  return holds;
}

async function loadInventoryColorContext(
  db: Database | DrizzleTransaction,
  products: readonly Pick<typeof product.$inferSelect, "id" | "color">[],
): Promise<{ colors: ColorBook; colorHolds: ColorHoldMap }> {
  const namedColorProductIds = [
    ...new Set(
      products.filter((p) => Boolean(p.color?.trim())).map((p) => p.id),
    ),
  ];
  if (namedColorProductIds.length === 0) {
    return { colors: EMPTY_COLOR_BOOK, colorHolds: EMPTY_COLOR_HOLDS };
  }
  const [colors, colorHolds] = await Promise.all([
    loadColorBook(db),
    loadInventoryColorHolds(db, namedColorProductIds),
  ]);
  return { colors, colorHolds };
}

const resolveInventoryProductColor = (
  colors: ColorBook,
  holds: ColorHoldMap,
  p: Pick<
    typeof product.$inferSelect,
    | "id"
    | "brandId"
    | "color"
    | "colorFamily"
    | "secondaryColorFamily"
    | "colorSwatchHex"
  >,
) => {
  if (
    !p.color?.trim() &&
    !p.colorFamily &&
    !p.secondaryColorFamily &&
    !p.colorSwatchHex
  ) {
    return null;
  }
  const held = holds.get(recordScopeKey("product", p.id));
  const fact = resolveProductColor(colors, {
    brandId: p.brandId,
    color: p.color,
    colorFamily: p.colorFamily,
    secondaryColorFamily: p.secondaryColorFamily,
    colorSwatchHex: p.colorSwatchHex,
    noColor: held?.noColor,
    noSecondColor: held?.noSecondColor,
  });
  return fact.name ||
    fact.families.length > 0 ||
    fact.hexes.length > 0 ||
    fact.drawing
    ? fact
    : null;
};

/** The stored valuation (ADR 0021): rows, sort, filter and totals read one figure. */
const storedValuation = storedDerivedSql(
  "inventory",
  "valuation",
  inventoryEntry.id,
);

/** The declared read's row: stored columns plus the helper shortcodes bindings read. */
type InventoryReadRow = typeof inventoryEntry.$inferSelect & {
  readonly sourceExpenseShortcode: string | null;
  readonly explicitSourcePurchaseShortcode: string | null;
  readonly [key: string]: unknown;
};

// includes-deleted: matches the previous helper columns and title; the list
// population narrows normal reads to live products and locations.
const inventoryProduct = related(
  product,
  (p) => eq(p.id, outer(inventoryEntry.productId)),
  { includeDeleted: true },
);
const inventoryLocation = related(
  location,
  (l) => eq(l.id, outer(inventoryEntry.locationId)),
  { includeDeleted: true },
);
const inventoryDisplayNameSql = sql<string>`(${inventoryProduct.value<string>((p) => p.name)} || COALESCE(' · ' || NULLIF(${inventoryLocation.value<string>((l) => l.name)}, ''), ''))`;

// Resolve the filter's canonical identity to the UUID used by record projections.
const ownerGroupKey = sql`(SELECT ${ledgerParty.id} FROM ${ledgerParty} WHERE ${ledgerParty.shortcode} = ${inventoryOwnerFilterSql()})`;

/**
 * The Inventory read, stated once: list pages, selected projections, totals
 * and the single-record read all select through it. {@link liveProductAndLocation}
 * is the population: rows, counts and totals narrow to live products and
 * locations without joining them.
 */
export const inventoryScaffold = listScaffold<
  "inventory",
  typeof inventoryEntry,
  InventoryReadRow
>("inventory", inventoryEntry, {
  readSchema: inventoryRepositoryReadSchema,
  population: liveProductAndLocation,
  dynamicGrouping: inventoryCatalogGrouping,
  derived: {
    ownerLedgerPartyId: ownerGroupKey,
    sourcePurchaseId: {
      sql: inventoryAcquisitionPurchaseIdSql(),
      match: (selection) =>
        "options" in selection
          ? sql`${inventoryAcquisitionPurchaseShortcodeSql()} = ANY(${textArrayParam(selection.options)})`
          : undefined,
    },
    // No value matches the grouping's no-value section exactly.
    effectiveOwner: (value) =>
      or(
        value.values.length === 0
          ? undefined
          : sql`${inventoryOwnerFilterSql()} = ANY(${textArrayParam(value.values)})`,
        value.presence === undefined
          ? undefined
          : sql`${ownerGroupKey} IS ${sql.raw(value.presence === "has" ? "NOT NULL" : "NULL")}`,
      ) ?? sql`false`,
    locationRole: sql`EXISTS (
      SELECT 1 FROM "Location" inv_unknown_location
      WHERE inv_unknown_location."id" = ${inventoryEntry.locationId}
        AND ${notDeleted("inv_unknown_location")}
        AND inv_unknown_location."name" = 'Unknown'
    )`,
    valuation: storedValuation,
    // Amount is stored as a unit + value pair: group by unit, then by size.
    amount: [
      sql`${inventoryEntry.amountUnit}`,
      sql`${inventoryEntry.amountValue}`,
    ],
    valuationStatus: sql`CASE
        WHEN ${storedValuation} IS NOT NULL THEN ${inventoryValuationStatus.enum.valued}::text
        WHEN (SELECT "decidedBy" #>> '{evidence,gap}' FROM (${declaredStoredSourceSql(
          "inventory",
          "valuation",
          sql`${inventoryEntry.id}`,
        )}) projected) = ${inventoryValuationGapKind.enum.conversion} THEN ${inventoryValuationStatus.enum.priceable}::text
        ELSE ${inventoryValuationStatus.enum.unpriceable}::text END`,
  },
  read: {
    search: inventorySearch,
    graphMetadata: (column) => ({
      quantity: sql`${column(inventoryEntry.amountValue.name)}::text`,
      unit: column(inventoryEntry.amountUnit.name),
      placement: sql`${column(inventoryEntry.placement.name)}::text`,
    }),
    columns: {
      displayName: inventoryDisplayNameSql,
      sourceExpenseShortcode: sql<
        string | null
      >`(SELECT e."shortcode" FROM "Expense" e WHERE e."id" = ${inventoryEntry.sourceExpenseId} AND ${notDeleted("e")})`,
      explicitSourcePurchaseShortcode: sql<
        string | null
      >`(SELECT pu."shortcode" FROM "Purchase" pu WHERE pu."id" = ${inventoryEntry.sourcePurchaseId} AND ${notDeleted("pu")})`,
    },
    media: true,
    tieBreaker: sql`${inventoryEntry.createdAt} desc`,
    bindings: (bind) => {
      const inventoryIds = (ids: readonly string[]) =>
        ids.map((id) => parseEntityId("inventory", id));
      const ownership = bind.batch(({ db, rows }) =>
        loadStoredInventoryOwnershipTraces(db, rows),
      );
      // A record read embeds the full product: gallery, identifiers, unit
      // mappings and its display images, priced live.
      const detailPages = new WeakSet<object>();
      const products = bind.ids(async (page) => {
        detailPages.add(page);
        const { db, ids } = page;
        const related = await getRelationalDb(db).query.inventoryEntry.findMany(
          {
            where: {
              RAW: (table: PgTable) =>
                relationalSql(
                  table,
                  inArray(inventoryEntry.id, inventoryIds(ids)),
                ),
            },
            ...relations.inventory.full,
          },
        );
        const [pricing, images, colorContext] = await Promise.all([
          loadProductPricing(
            db,
            related.map((entry) => entry.product),
          ),
          resolveEntityDisplayImageLists(
            db,
            related.map((entry) => ({
              entityKind: "product" as const,
              entityId: entry.product.id,
            })),
          ),
          loadInventoryColorContext(
            db,
            related.map((entry) => entry.product),
          ),
        ]);
        return {
          byId: new Map(related.map((row) => [row.id, row])),
          pricing,
          images,
          colors: colorContext.colors,
          colorHolds: colorContext.colorHolds,
        };
      });
      const references = bind.batch(async ({ db, rows, idPage }) => {
        // Detail reads already prefetch `relations.inventory.full` + live
        // pricing for `product`; reuse that batch instead of running
        // `relations.inventory.list` + `loadStoredDerived(product, ["price"])`
        // only to discard `product`.
        if (detailPages.has(idPage)) {
          return {
            kind: "detail" as const,
            loaded: await products.load(idPage),
          };
        }
        const related = await getRelationalDb(db).query.inventoryEntry.findMany(
          {
            where: {
              RAW: (table: PgTable) =>
                relationalSql(
                  table,
                  inArray(
                    inventoryEntry.id,
                    rows.map((row) => row.id),
                  ),
                ),
            },
            ...relations.inventory.list,
          },
        );
        const listProductIds = [
          ...new Set(related.map((row) => row.productId)),
        ];
        const [prices, colorContext] = await Promise.all([
          loadStoredDerived(db, "product", listProductIds, ["price"]),
          loadInventoryColorContext(
            db,
            related.map((row) => row.product),
          ),
        ]);
        return {
          kind: "list" as const,
          byId: new Map(related.map((row) => [row.id, row])),
          prices,
          colors: colorContext.colors,
          colorHolds: colorContext.colorHolds,
        };
      });
      return [
        bind(rawInventoryList.pick({ amount: true }), (row) => ({
          amount: parseInventoryAmount(row),
        })),
        bind(
          rawInventoryList.pick({
            sourceExpenseId: true,
          }),
          (row) => ({
            sourceExpenseId: row.sourceExpenseShortcode
              ? parseShortcodeFor("expense", row.sourceExpenseShortcode)
              : null,
          }),
        ),
        // Owner and trace are stored projections the plan binds generically; a
        // page shows no resolution, a record read explains the stored owner.
        bind(rawInventoryList.pick({ fieldResolutions: true }), () => ({
          fieldResolutions: {},
        })),
        ownership.fields(
          rawInventoryList.pick({ fieldResolutions: true }),
          (row, loaded) => {
            const trace = loaded.get(row.id);
            const explicitPurchaseShortcode =
              row.explicitSourcePurchaseShortcode
                ? parseShortcodeFor(
                    "purchase",
                    row.explicitSourcePurchaseShortcode,
                  )
                : null;
            const fieldResolutions: Record<string, FieldResolution> = trace
              ? inventoryEntryOwnershipFields(trace, explicitPurchaseShortcode)
                  .fieldResolutions
              : explicitPurchaseShortcode
                ? {
                    sourcePurchaseId: inventoryAcquisitionPurchaseResolution({
                      explicitPurchaseShortcode,
                      inferredPurchaseShortcode: null,
                    }),
                  }
                : {};
            return { fieldResolutions };
          },
          { scope: "detail" },
        ),
        references.fields(
          rawInventoryList.pick({
            product: true,
            location: true,
            locationId: true,
          }),
          (row, loaded) => {
            if (loaded.kind === "detail") {
              const entry = loaded.loaded.byId.get(row.id);
              if (!entry)
                throw new Error(
                  "Inventory product/location references were not loaded",
                );
              return {
                locationId: parseShortcodeFor(
                  "location",
                  entry.location.shortcode,
                ),
                location: {
                  id: parseShortcodeFor("location", entry.location.shortcode),
                  name: entry.location.name,
                  type: parseLocationType(entry.location.type),
                },
                product: mapDbProductToInventoryList({
                  ...entry.product,
                  effectivePrice: requireLoadedProductPricing(
                    loaded.loaded.pricing,
                    entry.product.id,
                  ).effectivePrice,
                  primaryGtin: primaryGtinOf(entry.product.externalIds),
                  colorFact: resolveInventoryProductColor(
                    loaded.loaded.colors,
                    loaded.loaded.colorHolds,
                    entry.product,
                  ),
                }),
              };
            }
            const entry = loaded.byId.get(row.id);
            if (!entry)
              throw new Error(
                "Inventory product/location references were not loaded",
              );
            return {
              locationId: parseShortcodeFor(
                "location",
                entry.location.shortcode,
              ),
              location: {
                id: parseShortcodeFor("location", entry.location.shortcode),
                name: entry.location.name,
                type: parseLocationType(entry.location.type),
              },
              product: mapDbProductToInventoryList({
                ...entry.product,
                effectivePrice: storedEffectivePrice(
                  loaded.prices,
                  entry.product,
                ),
                primaryGtin: primaryGtinOf(entry.product.externalIds),
                colorFact: resolveInventoryProductColor(
                  loaded.colors,
                  loaded.colorHolds,
                  entry.product,
                ),
              }),
            };
          },
        ),
        products.fields(
          rawInventoryDetail.pick({ product: true }),
          (row, loaded) => {
            const entry = loaded.byId.get(row.id);
            if (!entry) throw new Error("Inventory product was not loaded");
            return {
              product: inventoryDetailProduct(
                entry.product,
                requireLoadedProductPricing(loaded.pricing, entry.product.id),
                loaded.images.get(entityRefKey("product", entry.product.id)) ??
                  [],
                resolveInventoryProductColor(
                  loaded.colors,
                  loaded.colorHolds,
                  entry.product,
                ),
              ),
            };
          },
          { scope: "detail" },
        ),
      ];
    },
  },
});

const inventoryReader = createEntityReader({
  entity: "inventory",
  scaffold: inventoryScaffold,
  output: rawInventoryDetail,
});
/** One live Inventory entry by internal id; throws `INVENTORY_NOT_FOUND`. */
const readInventoryById = inventoryReader.getByID;
/** One live Inventory entry by public code, or null. */
export const readInventory = inventoryReader.getByShortcode;
/** Live Inventory entries by internal id through the declared read, in id order. */
export const readInventoryEntries = async (
  db: Database | DrizzleTransaction,
  ids: readonly InventoryId[],
) => {
  const { data } = await inventoryScaffold.getByIds(db, ids);
  return data.map((row) => rawInventoryDetail.parse(row));
};

type InventoryRow = typeof inventoryEntry.$inferSelect;

const resolveUpdatedOwnership = (
  before: InventoryRow,
  data: UpdateInventoryEntryData,
): InventoryRawOwnership => ({
  // Picking an owner sets it here; clearing one goes back to inheriting.
  ownershipMode:
    data.ownershipMode ??
    (data.ownerLedgerPartyId === undefined
      ? before.ownershipMode
      : data.ownerLedgerPartyId === null
        ? "inherit"
        : "explicit"),
  ownerLedgerPartyId:
    data.ownerLedgerPartyId !== undefined
      ? data.ownerLedgerPartyId
      : data.ownershipMode === "inherit"
        ? null
        : before.ownerLedgerPartyId,
});

const validateRawOwnership = async (
  db: Database,
  ownership: InventoryRawOwnership,
) => {
  try {
    assertValidRawInventoryOwnership(ownership);
  } catch {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Inherited ownership cannot retain an owner.",
    );
  }
  if (ownership.ownerLedgerPartyId)
    await assertIndividualOwner(getDb(db), ownership.ownerLedgerPartyId);
};

const changesInventorySlot = (data: UpdateInventoryEntryData) =>
  data.productId !== undefined ||
  data.locationId !== undefined ||
  data.placement !== undefined ||
  data.ownershipMode !== undefined ||
  data.ownerLedgerPartyId !== undefined;

const assertInventorySlotAvailable = async (
  db: Database,
  slot: {
    productId: ProductId;
    locationId: LocationId;
    placement: InventoryPlacement;
    ownership: InventoryRawOwnership;
    excludeId?: InventoryId;
  },
  hint: string,
) => {
  const [occupant] = await getDb(db)
    .select({ shortcode: inventoryEntry.shortcode })
    .from(inventoryEntry)
    .where(
      and(
        eq(inventoryEntry.productId, slot.productId),
        eq(inventoryEntry.locationId, slot.locationId),
        eq(inventoryEntry.placement, slot.placement),
        inventoryOwnershipSlotCondition(slot.ownership),
        slot.excludeId ? not(eq(inventoryEntry.id, slot.excludeId)) : undefined,
        notDeleted(inventoryEntry),
      ),
    )
    .limit(1);
  if (occupant) {
    throw new InventorySlotOccupiedError(
      `Another ${slot.placement} entry for this product already sits at this location (${occupant.shortcode}). ${hint}`,
    );
  }
};

const isOwnershipOnlyUpdate = (data: UpdateInventoryEntryData) =>
  Object.entries(data).every(
    ([key, value]) =>
      value === undefined ||
      key === "ownershipMode" ||
      key === "ownerLedgerPartyId",
  ) &&
  (data.ownershipMode !== undefined || data.ownerLedgerPartyId !== undefined);

export const updateInventoryEntry = defineMutationWriter({
  entity: "inventory",
  read: (
    receipt: MutationReceipt<"inventory">,
    db: Database,
    _id: InventoryId,
    _data: UpdateInventoryEntryData,
    _actor: ActorContext,
  ) => readInventoryById(db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    id: InventoryId,
    data: UpdateInventoryEntryData,
    actor: ActorContext,
  ) => {
    const ownershipOnly = isOwnershipOnlyUpdate(data);
    const writesOwnership =
      data.ownershipMode !== undefined || data.ownerLedgerPartyId !== undefined;
    const receipt = await withTransaction(db, async (tx) => {
      if (writesOwnership || data.productId !== undefined)
        await acquireMoneyLock(tx);
      if (writesOwnership) await enterRemovalGate(tx);
      const txDb = databaseForTransaction(tx);
      // Guard against re-pointing the entry at a soft-deleted product/location.
      await assertLiveTargets(tx, {
        productId: data.productId,
        locationId: data.locationId,
      });

      const [before] = await tx
        .select()
        .from(inventoryEntry)
        .where(and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)))
        .limit(1)
        .for("update");

      if (!before) {
        throw createAppError(
          "INVENTORY_NOT_FOUND",
          `Inventory entry ${id} not found`,
        );
      }
      const rawOwnership = resolveUpdatedOwnership(before, data);
      await validateRawOwnership(txDb, rawOwnership);

      // An ownership-only patch (the shared Confirm / Use inherited / None
      // actions) folds into an existing entry with that ownership instead of
      // refusing the occupied slot, exactly as `setOwnership` does.
      if (ownershipOnly) {
        const [survivor] = await applyInventoryOwnershipInTransaction(
          tx,
          id,
          rawOwnership,
          undefined,
          actor,
        );
        if (!survivor)
          throw createAppError(
            "INVENTORY_NOT_FOUND",
            `Inventory entry ${id} not found after update`,
          );
        return { entityId: survivor };
      }

      // Name the occupant when the conflict is already present. The write
      // also translates races that the preflight cannot observe.
      //
      // The slot key is `(productId, locationId, placement, ownershipMode,
      // ownerLedgerPartyId)`: marking a stock row installed when an installed
      // row of that product already sits in that room (under the same raw
      // ownership) is reachable by design rather than a corrupt state.
      if (changesInventorySlot(data)) {
        await assertInventorySlotAvailable(
          txDb,
          {
            productId: data.productId ?? before.productId,
            locationId: data.locationId ?? before.locationId,
            placement: data.placement ?? before.placement,
            ownership: rawOwnership,
            excludeId: id,
          },
          "Merge them by moving one onto the other instead.",
        );
      }

      const changesProduct =
        data.productId !== undefined && data.productId !== before.productId;
      const changesPlacement =
        data.placement !== undefined && data.placement !== before.placement;
      if (changesProduct || changesPlacement) {
        await assertNoInventoryShelfRemindersForDeletion(
          tx,
          { kind: "inventory", ids: [id] },
          "changing the product or stock placement",
        );
      }
      if (
        changesProduct ||
        rawOwnership.ownershipMode !== before.ownershipMode ||
        rawOwnership.ownerLedgerPartyId !== before.ownerLedgerPartyId
      ) {
        await assertInventoryShelfOwnerUnchanged(tx, before, {
          ...before,
          ...rawOwnership,
          productId: data.productId ?? before.productId,
        });
      }
      const care =
        data.amount === undefined
          ? undefined
          : (await loadInventoryShelfCare(tx, [id])).get(id);
      const nextCare =
        data.amount === undefined
          ? care
          : inventoryShelfCareAfterRecount(
              care,
              parseInventoryAmount(before),
              data.amount,
            );
      const amountColumns =
        data.amount === undefined ? undefined : amountToColumns(data.amount);
      const updateValues = buildPartialUpdateValues({
        amountValue: amountColumns?.amountValue,
        amountUnit: amountColumns?.amountUnit,
        productId: data.productId,
        locationId: data.locationId,
        // Flipping placement is how something becomes (or stops being) a fixture.
        // It does NOT move the row — the dimmer stays in the kitchen, it just stops
        // being counted, audited, and browsed.
        placement: data.placement,
        sourceExpenseId: data.sourceExpenseId,
        sourcePurchaseId: data.sourcePurchaseId,
        // Either ownership field writes both, so an owner picked alongside other
        // edits still implies explicit (and a cleared one, inherit).
        ...(writesOwnership ? rawOwnership : {}),
      });

      const updated = await updateLiveAndReturn(
        tx,
        inventoryEntry,
        updateValues,
        id,
      ).catch((error: unknown) => {
        if (!isInventorySlotConflict(error)) throw error;
        throw new InventorySlotOccupiedError(
          "Another entry now occupies this inventory slot. Merge them by moving one onto the other instead.",
          error,
        );
      });

      if (nextCare !== care && nextCare !== undefined) {
        await saveInventoryShelfCare(tx, id, nextCare);
      }
      const changes = computeChanges(
        inventoryAuditRow(before),
        inventoryAuditRow(updated),
        [...entityFieldModels.inventory.audit],
      );
      if (changes) {
        await logAuditEntry(tx, actor, {
          entityKind: "inventory",
          entityId: id,
          action: "update",
          changes,
        });
      }

      return { entityId: updated.id, shortcode: updated.shortcode };
    });
    return readOutput(receipt);
  },
});

/** Validate, insert and audit one entry, returning its stored identity. */
export const insertInventoryEntry = async (
  db: Database,
  data: CreateInventoryEntryData,
  actor: ActorContext,
) =>
  withTransactionOn(boundTransaction(db) ?? db, async (tx) => {
    const transactionDb = databaseForTransaction(tx);
    if (data.placement !== "installed")
      await advisoryXactLock(tx, "inventory-receive", data.productId);
    // Guard against creating an entry pointed at a soft-deleted product/location.
    await assertLiveTargets(tx, {
      productId: data.productId,
      locationId: data.locationId,
    });

    const rawOwnership: InventoryRawOwnership = {
      ownershipMode:
        data.ownershipMode ??
        (data.ownerLedgerPartyId ? "explicit" : "inherit"),
      ownerLedgerPartyId: data.ownerLedgerPartyId ?? null,
    };
    await validateRawOwnership(transactionDb, rawOwnership);

    const placement = data.placement ?? "stock";
    await assertInventorySlotAvailable(
      transactionDb,
      {
        productId: data.productId,
        locationId: data.locationId,
        placement,
        ownership: rawOwnership,
      },
      "Add to or move into that entry instead.",
    );

    const values: Omit<typeof inventoryEntry.$inferInsert, "shortcode"> = {
      productId: data.productId,
      locationId: data.locationId,
      placement,
      ...amountToColumns(data.amount),
      ...rawOwnership,
    };
    if (data.verifiedAt) values.verifiedAt = data.verifiedAt;
    if (data.sourceExpenseId !== undefined)
      values.sourceExpenseId = data.sourceExpenseId;
    if (data.sourcePurchaseId !== undefined)
      values.sourcePurchaseId = data.sourcePurchaseId;
    const created = await insertWithShortcode(tx, "inventory", values).catch(
      (error: unknown) => {
        if (!isInventorySlotConflict(error)) throw error;
        throw new InventorySlotOccupiedError(
          "Another entry now occupies this inventory slot. Add to or move into that entry instead.",
          error,
        );
      },
    );

    await logAuditEntry(tx, actor, {
      entityKind: "inventory",
      entityId: created.id,
      action: "create",
    });

    return { id: created.id, shortcode: created.shortcode };
  });

/** Create and return the API entry; identity-only callers use `insertInventoryEntry`. */
export const createInventoryEntry = defineMutationWriter({
  entity: "inventory",
  read: (
    receipt: MutationReceipt<"inventory">,
    db: Database,
    _data: CreateInventoryEntryData,
    _actor: ActorContext,
  ) => readInventoryById(db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: CreateInventoryEntryData,
    actor: ActorContext,
  ) => {
    const created = await insertInventoryEntry(db, data, actor);
    return readOutput({ entityId: created.id, shortcode: created.shortcode });
  },
});

/**
 * Inventory entries at these locations through the declared read.
 *
 * Two callers with opposite needs, so placement is a parameter and the default
 * is "all" rather than the browse default.
 *
 * The audit session passes "stock" — a recount cannot include fixtures, and the
 * predicate it uses here MUST match the snapshot queries inside
 * `reconcileLocationSession`, or the stale guard compares two different
 * populations and throws INVENTORY_STALE on every commit. The location card
 * grid passes nothing and keeps its existing behaviour.
 */
export const getInventoryByLocationIds = async (
  db: Database,
  locationIds: LocationId[],
  options: { placement?: InventoryPlacement | "all" } = {},
) => {
  if (locationIds.length === 0) return [];
  const rows = await getDb(db)
    .select({ id: inventoryEntry.id })
    .from(inventoryEntry)
    .where(
      and(
        notDeleted(inventoryEntry),
        placementCondition(options.placement ?? "all"),
        inArray(inventoryEntry.locationId, locationIds),
      ),
    );
  return readInventoryEntries(
    db,
    rows.map((row) => row.id),
  );
};

/**
 * Live inventory amounts of every live product linked to these ingredients,
 * keyed by product shortcode — one join, so availability reads stock beside
 * the products instead of after them.
 */
export const getInventoryForIngredients = async (
  db: Database,
  ingredientIds: readonly IngredientId[],
): Promise<Array<{ productId: ProductShortcode; amount: Amount }>> => {
  if (ingredientIds.length === 0) return [];
  const rows = await unwrapDb(db)
    .select({
      shortcode: product.shortcode,
      amountValue: inventoryEntry.amountValue,
      amountUnit: inventoryEntry.amountUnit,
    })
    .from(inventoryEntry)
    .innerJoin(product, eq(product.id, inventoryEntry.productId))
    .where(
      and(
        inArray(product.ingredientId, [...ingredientIds]),
        stockOnly(),
        notDeleted(product),
        notDeleted(inventoryEntry),
      ),
    );
  return rows.map((row) => ({
    productId: parseShortcodeFor("product", row.shortcode),
    amount: amountFromColumns(row),
  }));
};

/** Inventory deletes take uuids; no incoming edge outlives an entry. */
export const deleteInventoryEntries = (
  db: Database,
  ids: InventoryId[],
  actor: ActorContext,
) =>
  deleteByPolicy(db, {
    entity: "inventory",
    ids,
    actor,
    beforeDelete: (tx, ids) =>
      assertNoInventoryShelfRemindersForDeletion(tx, {
        kind: "inventory",
        ids,
      }),
  });
