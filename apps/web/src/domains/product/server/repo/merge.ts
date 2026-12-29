import type { Amount } from "@cubby/schemas/codec";
/** Merge duplicate Products without silently discarding identity, stock, or conversion evidence.
 * Preserve keeper values; validate component cycles and surface irreconcilable slot conflicts. */
import type { ActorContext } from "@cubby/schemas/context";
import type { ImpactItem } from "@cubby/schemas/entity-integrity";
import type { EntityLinkKind } from "@cubby/schemas/entity-link-catalog";
import {
  type ExternalIdKind,
  externalIdKind,
} from "@cubby/schemas/external-id";
import {
  type InventoryId,
  type ProductId,
  type ProductShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { InventoryPlacement } from "@cubby/schemas/inventory";
import type { InventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import type { InventoryShelfCare } from "@cubby/schemas/inventory-shelf";
import {
  impliedProductFeature,
  type MergeProductsInput,
} from "@cubby/schemas/product";
import {
  isPlantingSourceFeature,
  isProjectResourceFeature,
  projectResourceFeatureLabels,
} from "@cubby/schemas/product-category-relations";
import { measuredProductColorFamily } from "@cubby/schemas/product-color";
import type { ProductAttributes } from "@cubby/schemas/product-rating-profiles";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { sumBy, uniq } from "es-toolkit";

import { validateLiveInheritedPolicies } from "~/domains/expense/server/repo/inheritance-validation";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { convergePhysicalCopyAcquisitionLinks } from "~/domains/inventory/server/repo/acquisition-convergence";
import {
  archivedInventoryShelfReminderMessage,
  assertNoUndatedInventoryShelfReminders,
  hasInventoryShelfPrivateCare,
  loadInventoryShelfCare,
  loadInventoryShelfTaskLinks,
  mergeInventoryShelfCare,
  saveInventoryShelfCare,
} from "~/domains/inventory/server/repo/inventory-shelf-care";
import { lockInventoryShelfReminders } from "~/domains/inventory/server/repo/inventory-shelf-write-state";
import { sumStockQuantities } from "~/domains/inventory/server/repo/stock-quantity";
import { assertWardrobeProductMergeAllowed } from "~/domains/inventory/server/repo/wardrobe-merge";
import { convergeOpenPhotoProposalsForProductsAfterCommit } from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import {
  getCategoryFeature,
  resolveProductCategory,
} from "~/domains/product-category/server/repo/product-category";
import { markProductConversionCoverageInputStale } from "~/domains/product/server/repo/conversion-coverage";
import { isGarmentDecisionField } from "~/domains/product/server/repo/garment-evidence";
import { lockProductIdentifierParents } from "~/domains/product/server/repo/identifier-locks";
import { findProductIdentityPeer } from "~/domains/product/server/repo/identity-peer";
import { discardMergedCatalogEntries } from "~/domains/product/server/repo/product-groups";
import { normalizeProvenModel } from "~/domains/product/server/repo/proven-identity";
import { unitMappingSides } from "~/domains/product/server/repo/unit-mappings";
import { wasm } from "~/lib/wasm";
import {
  assignmentsInForce,
  holdFieldsValues,
} from "~/server/ai/fields/repo/field-decisions";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  isTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { lockAndValidateForDelete } from "~/server/db/helpers/query";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import {
  amountToColumns,
  buildPartialUpdateValues,
} from "~/server/db/helpers/transform";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { getRelationalDb } from "~/server/db/relational";
import {
  cookbook,
  entityAttachment,
  entityExternalId,
  entityLink,
  expense,
  ingredient,
  inventoryEntry,
  inventoryTagTask,
  importSourceProduct,
  location,
  mealFoodEntry,
  planting,
  product,
  productCategory,
  productCatalogEntry,
  productConversionCoverage,
  productExperience,
  productUnitMappings,
  task,
  wishlistItem,
} from "~/server/db/schema";
import {
  impact,
  present,
  sideEffect,
} from "~/server/entity-kernel/repo/impact";
import { AppError, createAppError } from "~/server/errors/app-error";
import { DECLARED_EDGE_MERGE_POLICIES } from "~/server/generated/declared-edges.gen";
import { DECLARED_EDGE_MERGE_HOOKS } from "~/server/generated/declared-edges.gen";
import {
  type AuditEntryInput,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  assertLiveLinkEndpoints,
  linkQuantity,
  liveLinks,
  repointLinkEnd,
} from "~/server/generic/entity-links/repo/entity-links";
import {
  foldAssociation,
  planSlotCollisions,
  type SlotCollisionPlan,
} from "~/server/generic/merge/repo/collisions";
import {
  assertDistinctMergeTargets,
  finalizeMerge,
  mergeNotes,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";

import { ensureSlotPrimaries } from "./update-helpers";

/**
 * Scalar values fill the keeper's gaps, as in `foldChargeInto` and
 * `planVendorMerge`. Notes instead preserve both records' original texts.
 *
 * Barcodes are NOT here and must not be: a product carries a set of them, and
 * folding a set into a "fill the keeper's null" rule is what made every merge
 * of two barcoded products destroy one. They ride the external-id fold instead,
 * where the loser's `gtin` row survives as a demoted secondary.
 */
const CARRIED_COLUMNS = [
  // NOT NULL with "" as its empty value: a purchase-created Product starts
  // with no brandName, so a photo-created loser's brand must fill it.
  "brandId",
  "fdc_id",
  "model",
  "color",
  "garmentType",
  "colorFamily",
  "secondaryColorFamily",
  "colorSwatchHex",
  "size",
  "sizeSystem",
  "fit",
  "materialComposition",
  "careInstructions",
  "tareGrams",
  "usableCapacityMl",
  "price",
  "notes",
  "categoryId",
  "ingredientId",
  "expectedQuantity",
  // Nullable on purpose (`presenceFilter` exposes "undecided" as a real
  // state), so a deliberate `false` on a merged-away kit is a value the
  // survivor's null slot should adopt — not a default to be re-derived.
  "stockTracked",
  // Undecided (null) is a legitimate state: a loser's kind fills an empty
  // keeper slot only, and a conflicting value keeps the keeper's.
  "kind",
  // Merged key by key; different stated values block the merge.
  "attributes",
] as const;
type CarriedColumn = (typeof CARRIED_COLUMNS)[number];

const CARRIED_FIELD_LABELS = {
  brandId: "Brand",
  fdc_id: "USDA food identity",
  model: "model",
  color: "color",
  garmentType: "garment type",
  colorFamily: "color family",
  secondaryColorFamily: "secondary color family",
  colorSwatchHex: "photo shade",
  size: "size",
  sizeSystem: "size system",
  fit: "fit",
  materialComposition: "material composition",
  careInstructions: "care instructions",
  tareGrams: "empty weight",
  usableCapacityMl: "usable capacity",
  price: "price",
  notes: "notes",
  categoryId: "classification",
  ingredientId: "linked ingredient",
  expectedQuantity: "expected quantity",
  stockTracked: "stock-tracking decision",
  kind: "consumable or durable kind",
  attributes: "attributes",
} satisfies Record<CarriedColumn, string>;

type ProductMergeSource = Pick<
  typeof product.$inferSelect,
  "id" | "shortcode" | "name" | "aliases" | "tags" | CarriedColumn
>;
type ProductMergeRow = Omit<ProductMergeSource, "id" | "shortcode"> & {
  id: ProductId;
  shortcode: ProductShortcode;
};
type ProductCarriedValues = Partial<Pick<ProductMergeRow, CarriedColumn>>;

function matchingPhotoShade(
  row: Pick<ProductMergeRow, "colorFamily" | "colorSwatchHex">,
): string | null {
  return row.colorFamily &&
    row.colorSwatchHex &&
    measuredProductColorFamily(row.colorSwatchHex) === row.colorFamily
    ? row.colorSwatchHex
    : null;
}

interface ProductMergeSummary {
  /** The survivor, as a public shortcode. */
  keepId: ProductShortcode;
  /** The merged-away products. Their codes stay permanent tombstones. */
  deletedIds: ProductShortcode[];
  /** Rows `finalizeMerge` actually soft-deleted — measured, not `mergeIds.length`. */
  merged: number;
  /**
   * Internal ids for the caller's own side-effect dispatch — never serialized
   * (a uuid must not reach a URL or an MCP payload). The merged-away rows are
   * soft-deleted by the time the caller runs, so their codes can no longer be
   * re-resolved; the same reason `MergeSummary` carries `deletedEntityIds`.
   */
  keepEntityId: ProductId;
  deletedEntityIds: ProductId[];
  externalIdsMoved: number;
  /**
   * Loser identifiers whose slot the keeper already filled, kept as SECONDARY
   * rows on the survivor rather than destroyed.
   *
   * Each one is a real listing — Amazon lists one item twice — so discarding it
   * meant the next order line quoting it re-minted the duplicate the merge had
   * just removed. That happened three times in one import session.
   */
  externalIdsDemoted: Array<{
    source: string;
    kind: ExternalIdKind;
    externalId: string;
  }>;

  inventoryMoved: number;
  inventoryMerged: number;
  expensesMoved: number;
  imagesMoved: number;
  unitMappingsMoved: number;
  unitMappingsDeduped: number;
  /**
   * Loser conversion edges dropped because the survivor already answered that
   * unit pair DIFFERENTLY.
   *
   * Keeping both is the actual hazard: two live densities for one product make
   * every valuation that routes through them depend on row order, and the
   * island detector can't see it — a redundant edge makes the graph look MORE
   * connected, so the one signal watching this area gets quieter, not louder.
   */
  unitMappingsDiscarded: Array<{
    from: string;
    to: string;
    keptRatio: number | null;
    discardedRatio: number | null;
    source: string | null;
  }>;
  tasksMoved: number;
  /** Locations that ARE a merged-away product, re-pointed onto the survivor. */
  locationsMoved: number;
  /** Cookbooks whose physical copy was merged away, re-pointed onto the survivor. */
  cookbooksMoved: number;
  /** Devices whose linked hardware was merged away, re-pointed onto the survivor. */
  devicesMoved: number;
  projectUsesMoved: number;
  purchaseLinksMoved: number;
  /** Rows on a merged-away KIT's component list, re-pointed onto the survivor. */
  componentsMoved: number;
  /** Component rows dropped because the survivor already listed that part at the same quantity. */
  componentsDeduped: number;
  /** Rows where a merged-away product was the PART, re-pointed onto the survivor. */
  kitLinksMoved: number;
  /** Rows summed into the survivor's row because one kit listed two merged parts. */
  kitLinksSummed: number;
  aliasesAdded: string[];
  /** Column names the survivor adopted from a merged-away product. */
  carriedFields: string[];
}

const externalIdSlot = (row: { source: string; kind: string }) =>
  `${row.source}\u0000${row.kind}`;

type InventoryRow = {
  id: InventoryId;
  productId: ProductId;
  locationId: string;
  placement: InventoryPlacement;
  ownershipMode: InventoryOwnershipMode;
  ownerLedgerPartyId: LedgerPartyId | null;
  amount: Amount;
};

/** Raw ownership is part of the slot; inferred ownership never is. */
const inventorySlot = (row: InventoryRow) =>
  [
    row.locationId,
    row.placement,
    row.ownershipMode,
    row.ownerLedgerPartyId ?? "none",
  ].join("\u0000");

/**
 * The same-location fold, computed without writing so both the mutation and
 * `previewMergeProducts` run one implementation. Unit and care conflicts
 * come back as data so the preview can report them before a write.
 */
const planInventoryFold = (args: {
  keeperRows: InventoryRow[];
  loserRows: InventoryRow[];
  careById: ReadonlyMap<InventoryId, InventoryShelfCare>;
  archivedReminderIds: ReadonlySet<InventoryId>;
}) => {
  // Keyed by placement as well as location: the loser's spare on the shelf and
  // the keeper's unit wired into the wall are the same product in the same room
  // and still must not fold into one another.
  const plan = planSlotCollisions({
    keeperRows: args.keeperRows,
    loserRows: args.loserRows,
    slotKey: inventorySlot,
  });
  const mismatches = plan.absorb.flatMap(({ into, rows }) =>
    rows
      .filter((row) => row.amount.unit !== into.amount.unit)
      .map((row) => ({ row, into })),
  );
  const careConflicts = [...args.keeperRows, ...args.loserRows].flatMap(
    (row) => {
      const care = args.careById.get(row.id);
      return (hasInventoryShelfPrivateCare(care) ||
        args.archivedReminderIds.has(row.id)) &&
        row.ownershipMode !== "explicit"
        ? [
            {
              row,
              message:
                "Confirm ownership on stock with private notes or linked tasks before merging.",
            },
          ]
        : [];
    },
  );
  const absorb = plan.absorb.map(({ into, rows }) => {
    for (const row of [into, ...rows]) {
      if (args.archivedReminderIds.has(row.id)) {
        careConflicts.push({
          row,
          message: archivedInventoryShelfReminderMessage,
        });
      }
    }
    let care = args.careById.get(into.id);
    let amount = into.amount;
    for (const row of rows) {
      if (row.amount.unit !== amount.unit) break;
      try {
        care = mergeInventoryShelfCare(
          care,
          amount,
          args.careById.get(row.id),
          row.amount,
        );
        amount = {
          value: sumStockQuantities(amount.value, row.amount.value),
          unit: amount.unit,
        };
      } catch (error) {
        if (
          !(error instanceof AppError) ||
          error.reason !== "CONSTRAINT_VIOLATION"
        )
          throw error;
        careConflicts.push({ row, message: error.message });
        break;
      }
    }
    return { into, rows, amount, care };
  });
  return { ...plan, absorb, mismatches, careConflicts };
};

type UnitMappingRow = {
  id: string;
  productId: ProductId;
  a: Amount;
  b: Amount;
  source: string | null;
};

/**
 * The unordered unit pair — `1 ml = 0.92 g` and `1 g = 1.087 ml` are the same
 * edge stated in opposite directions, so they share a slot.
 *
 * Matching is LITERAL (trimmed + lowercased), not semantic: `ml↔g` and `L↔g`
 * are a real conflict this key deliberately does not see. Resolving that needs
 * the conversion kernel, and unit conversion does not belong in a repo
 * transaction — the same rule that makes a colliding inventory unit refuse the
 * merge rather than convert. Cross-scale contradictions stay the projection
 * lane's job; the merge already marks `ProductConversionCoverage` stale, so the
 * rebuild re-evaluates the merged graph outside this transaction. Do not
 * "improve" this by importing WASM here.
 */
const unitMappingSlot = (row: { a: Amount; b: Amount }) => {
  const x = row.a.unit.trim().toLowerCase();
  const y = row.b.unit.trim().toLowerCase();
  return x <= y ? `${x}\u0000${y}` : `${y}\u0000${x}`;
};

/**
 * How much of the edge's OTHER unit sits on one `fromUnit` — so a caller picks
 * the direction rather than inheriting whichever way the row happened to be
 * entered.
 *
 * `null` for a degenerate row (a zero or non-finite side) or a unit this edge
 * doesn't mention. A degenerate row can never be shown equal to anything, so it
 * is treated as conflicting and reported rather than silently deduped away.
 */
const ratioPerUnit = (
  row: { a: Amount; b: Amount },
  fromUnit: string,
): number | null => {
  const target = fromUnit.trim().toLowerCase();
  const [from, to] =
    row.a.unit.trim().toLowerCase() === target
      ? [row.a, row.b]
      : row.b.unit.trim().toLowerCase() === target
        ? [row.b, row.a]
        : [null, null];
  if (from === null || to === null || from.value === 0) return null;
  const ratio = to.value / from.value;
  return Number.isFinite(ratio) ? ratio : null;
};

/**
 * The edge's ratio in one canonical direction — per 1 of the lexicographically
 * earlier unit — so two rows in a slot compare regardless of which way round
 * each was entered.
 *
 * FOR COMPARISON ONLY. It is not the number to report: the canonical direction
 * is chosen by string order, so `1 ml = 0.92 g` canonicalizes to 1.087 (ml per
 * gram, since "g" < "ml"). Printing that beside a `from: ml, to: g` label reads
 * as the reciprocal of what the row says — caught by the integration test that
 * asserted 0.92 and got 1.087. Report with {@link ratioPerUnit} in the row's own
 * direction instead.
 */
const unitMappingRatio = (row: { a: Amount; b: Amount }): number | null => {
  const x = row.a.unit.trim().toLowerCase();
  const y = row.b.unit.trim().toLowerCase();
  return ratioPerUnit(row, x <= y ? x : y);
};

const sameRatio = (left: number | null, right: number | null): boolean =>
  left !== null &&
  right !== null &&
  Math.abs(left - right) <= 1e-9 * Math.max(Math.abs(left), Math.abs(right), 1);

/**
 * The conversion-edge fold, computed without writing so the mutation and
 * `previewMergeProducts` run one implementation — the same reason
 * `planInventoryFold` exists.
 *
 * Note there is NO unique index on `ProductUnitMapping`, so unlike every other
 * slotted edge here nothing in the database would have refused the duplicate:
 * before this fold a merge simply accumulated both edges, and the survivor
 * quietly held two contradictory answers for one conversion.
 */
export const planUnitMappingFold = (args: {
  keeperRows: UnitMappingRow[];
  loserRows: UnitMappingRow[];
}) => {
  const plan = planSlotCollisions({
    keeperRows: args.keeperRows,
    loserRows: args.loserRows,
    slotKey: unitMappingSlot,
  });
  const absorbed = plan.absorb.flatMap(({ into, rows }) =>
    rows.map((row) => ({
      row,
      into,
      // Same pair AND same ratio is a true duplicate — dropping it loses
      // nothing and must not be reported as data loss. A different ratio is a
      // contradiction, and the keeper's edge is the one the operator chose.
      redundant: sameRatio(unitMappingRatio(row), unitMappingRatio(into)),
    })),
  );
  return { ...plan, absorbed };
};

interface ComponentRow {
  id: string;
  parentProductId: ProductId;
  componentProductId: ProductId;
  quantity: number;
}

/** Reject a merge when the complete projected component graph contains a direct or transitive cycle. */
export const findMergeComponentCycle = (args: {
  edges: readonly {
    parentProductId: ProductId;
    componentProductId: ProductId;
  }[];
  keepId: ProductId;
  loserIds: readonly ProductId[];
}): ProductId[] | null => {
  const merged = new Set<ProductId>(args.loserIds);
  const project = (id: ProductId): ProductId =>
    merged.has(id) ? args.keepId : id;

  const children = new Map<ProductId, ProductId[]>();
  for (const edge of args.edges) {
    const parent = project(edge.parentProductId);
    const child = project(edge.componentProductId);
    const bucket = children.get(parent);
    if (bucket) bucket.push(child);
    else children.set(parent, [child]);
  }

  const cameFrom = new Map<ProductId, ProductId>();
  const seen = new Set<ProductId>([args.keepId]);
  const stack: ProductId[] = [args.keepId];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    for (const child of children.get(node) ?? []) {
      if (child === args.keepId) {
        const path: ProductId[] = [];
        let at: ProductId | undefined = node;
        while (at !== undefined && at !== args.keepId) {
          path.push(at);
          at = cameFrom.get(at);
        }
        path.push(args.keepId);
        path.reverse();
        return [...path, args.keepId];
      }
      if (seen.has(child)) continue;
      seen.add(child);
      cameFrom.set(child, node);
      stack.push(child);
    }
  }
  return null;
};

interface ComponentMergePlan {
  /** Non-null when the merge would make a product contain itself. */
  cycle: ProductId[] | null;
  kit: {
    repoint: ComponentRow[];
    /** Same part, same quantity, already on the survivor's list — drop. */
    dedupe: ComponentRow[];
    /** Same part, DIFFERENT quantity — the merge must refuse. */
    conflicts: Array<{ into: ComponentRow; rows: ComponentRow[] }>;
  };
  part: {
    repoint: ComponentRow[];
    /** One kit listed two merged parts; the quantities sum into `into`. */
    absorb: Array<{ into: ComponentRow; rows: ComponentRow[] }>;
  };
}

/**
 * The whole `productComponent` consequence of a merge, computed without
 * writing, so `mergeProducts` and `previewMergeProducts` share one
 * implementation of the rules rather than two readings of them. Throws
 * nothing: both refusals come back as data (`cycle`, `kit.conflicts`) so the
 * preview can report them as blockers before anything destructive is confirmed.
 *
 * `rows` is every LIVE component row, not just the touched ones — {@link
 * findMergeComponentCycle} needs the global edge set, and the fold plans simply
 * ignore rows that name no merged product.
 */
export const planProductComponentMerge = (args: {
  keepId: ProductId;
  loserIds: readonly ProductId[];
  rows: readonly ComponentRow[];
}): ComponentMergePlan => {
  const cycle = findMergeComponentCycle({
    edges: args.rows,
    keepId: args.keepId,
    loserIds: args.loserIds,
  });

  const merged = new Set<ProductId>(args.loserIds);
  const inMergeSet = (id: ProductId) => id === args.keepId || merged.has(id);
  // A row with BOTH ends inside the merge set folds to a self-edge — which is
  // exactly the cycle reported above, and the reason the merge is about to be
  // refused. Dropping it here keeps the two fold plans over disjoint rows so a
  // preview can still describe everything else that would have happened.
  const rows = args.rows.filter(
    (row) =>
      !(inMergeSet(row.parentProductId) && inMergeSet(row.componentProductId)),
  );

  const kitPlan = planSlotCollisions({
    keeperRows: rows.filter((row) => row.parentProductId === args.keepId),
    loserRows: rows.filter((row) => merged.has(row.parentProductId)),
    slotKey: (row) => row.componentProductId,
  });
  const sameQuantity = (group: { into: ComponentRow; rows: ComponentRow[] }) =>
    group.rows.every((row) => row.quantity === group.into.quantity);

  const partPlan = planSlotCollisions({
    keeperRows: rows.filter((row) => row.componentProductId === args.keepId),
    loserRows: rows.filter((row) => merged.has(row.componentProductId)),
    slotKey: (row) => row.parentProductId,
  });

  return {
    cycle,
    kit: {
      repoint: kitPlan.repoint,
      dedupe: kitPlan.absorb.filter(sameQuantity).flatMap(({ rows }) => rows),
      conflicts: kitPlan.absorb.filter((group) => !sameQuantity(group)),
    },
    part: partPlan,
  };
};

const loadComponentRows = async (
  db: DrizzleClient | DrizzleTransaction,
): Promise<ComponentRow[]> =>
  (
    await db
      .select({
        id: entityLink.id,
        parentProductId: entityLink.fromEntityId,
        componentProductId: entityLink.toEntityId,
        quantity: entityLink.quantity,
      })
      .from(entityLink)
      .where(liveLinks("productComponent"))
  ).map((row) => ({
    id: row.id,
    parentProductId: parseEntityId("product", row.parentProductId),
    componentProductId: parseEntityId("product", row.componentProductId),
    quantity: linkQuantity(row.quantity),
  }));

/** Render an id path as shortcodes — a uuid must never reach a client message. */
const describeProductPath = async (
  db: DrizzleClient | DrizzleTransaction,
  path: readonly ProductId[],
): Promise<string> => {
  const rows = await db
    .select({ id: product.id, shortcode: product.shortcode })
    .from(product)
    .where(inArray(product.id, uniq([...path])));
  const byId = new Map(rows.map((row) => [row.id, row.shortcode]));
  return path.map((id) => byId.get(id) ?? "?").join(" → ");
};

type ExternalIdRow = {
  id: string;
  productId: ProductId;
  source: string;
  kind: ExternalIdKind;
  externalId: string;
  url: string | null;
  isPrimary: boolean;
};

const distinctIsbns = (rows: readonly ExternalIdRow[]): string[] =>
  uniq(
    rows.flatMap((row) => {
      if (row.source !== "gtin") return [];
      const isbn = wasm.isbn_from_gtin(row.externalId);
      return isbn ? [isbn.isbn13] : [];
    }),
  );

type ProductAssociationRow = {
  id: string;
  productId: ProductId;
};

type ProductImageAssociationRow = ProductAssociationRow & {
  imageId: string;
  sha256: string | null;
  sortOrder: number;
  createdAt: Date;
};

type ProjectUseAssociationRow = ProductAssociationRow & { projectId: string };
type PurchaseAssociationRow = ProductAssociationRow & { purchaseId: string };

interface PlannedAssociation<Row extends ProductAssociationRow> {
  rows: Row[];
  collision: SlotCollisionPlan<Row>;
}

interface ProductMergePlan {
  loserIds: ProductId[];
  keeper: ProductMergeRow;
  losers: ProductMergeRow[];
  inventory: ReturnType<typeof planInventoryFold> & {
    rows: InventoryRow[];
  };
  components: ComponentMergePlan;
  unitMappings: ReturnType<typeof planUnitMappingFold>;
  externalIds: {
    rows: ExternalIdRow[];
    collision: SlotCollisionPlan<ExternalIdRow>;
  };
  images: PlannedAssociation<ProductImageAssociationRow>;
  projectUses: PlannedAssociation<ProjectUseAssociationRow>;
  purchases: PlannedAssociation<PurchaseAssociationRow>;
  expenses: ProductAssociationRow[];
  originalOrderLines: ProductAssociationRow[];
  tasks: ProductAssociationRow[];
  locations: ProductAssociationRow[];
  cookbooks: ProductAssociationRow[];
  mealFoodEntries: ProductAssociationRow[];
  conversionCoverage: ProductAssociationRow[];
  catalogEntries: ProductAssociationRow[];
  sourcePlantings: ProductAssociationRow[];
  survivorImageIds: string[];
  aliases: string[];
  aliasesAdded: string[];
  tags: string[];
  carried: ProductCarriedValues;
  carriedFields: CarriedColumn[];
  /** A Product outside this merge that the filled-in survivor would duplicate. */
  identityPeer: Awaited<ReturnType<typeof findProductIdentityPeer>>;
}

const partitionByKeeper = <Row extends { productId: ProductId }>(
  rows: readonly Row[],
  keepId: ProductId,
) => ({
  keeperRows: rows.filter((row) => row.productId === keepId),
  loserRows: rows.filter((row) => row.productId !== keepId),
});

const planAssociation = <Row extends ProductAssociationRow>(args: {
  rows: Row[];
  keepId: ProductId;
  slotKey: (row: Row) => string;
}): PlannedAssociation<Row> => ({
  rows: args.rows,
  collision: planSlotCollisions({
    ...partitionByKeeper(args.rows, args.keepId),
    slotKey: args.slotKey,
  }),
});

const loadLoserAssociations = async <TTable extends PgTable>(
  db: DrizzleClient | DrizzleTransaction,
  table: TTable,
  idColumn: Parameters<typeof inArray>[0],
  productColumn: Parameters<typeof inArray>[0],
  liveLoserIds: readonly ProductId[],
  liveOnly = true,
): Promise<ProductAssociationRow[]> => {
  if (liveLoserIds.length === 0) return [];
  const rows = await db
    .select({
      id: sql<string>`${idColumn}`,
      productId: sql<ProductId | null>`${productColumn}`,
    })
    .from(table)
    .where(
      liveOnly
        ? and(inArray(productColumn, [...liveLoserIds]), notDeleted(table))
        : inArray(productColumn, [...liveLoserIds]),
    );
  return rows.flatMap((row) =>
    row.productId
      ? [{ id: row.id, productId: parseEntityId("product", row.productId) }]
      : [],
  );
};

/**
 * Load and decide every Product-merge consequence without writing.
 *
 * This is the Product merge module's single deep interface. Advisory preview
 * presents this plan; mutation rebuilds it after locking the products inside
 * its transaction and executes these exact decisions. UUIDs remain internal to
 * the module and are translated to shortcodes by the operation-preview router.
 */
async function buildProductMergePlan(
  dbHandle: Database | DrizzleTransaction,
  input: { keepId: ProductId; loserIds: ProductId[] },
  options?: {
    allowMissingKeeper?: false;
    keeperHeldFields?: ReadonlySet<string>;
  },
): Promise<ProductMergePlan>;
async function buildProductMergePlan(
  dbHandle: Database | DrizzleTransaction,
  input: { keepId: ProductId; loserIds: ProductId[] },
  options: {
    allowMissingKeeper: true;
    keeperHeldFields?: ReadonlySet<string>;
  },
): Promise<ProductMergePlan | null>;
async function buildProductMergePlan(
  dbHandle: Database | DrizzleTransaction,
  input: { keepId: ProductId; loserIds: ProductId[] },
  options?: {
    allowMissingKeeper?: boolean;
    keeperHeldFields?: ReadonlySet<string>;
  },
): Promise<ProductMergePlan | null> {
  const db = unwrapDb(dbHandle);
  const requestedIds = [input.keepId, ...input.loserIds];
  // Deliberately sequential: this function also runs on one transaction
  // client, and pg deprecates submitting another query while that client is
  // already executing one.
  const productRows = (
    await db
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        aliases: product.aliases,
        brandId: product.brandId,
        tags: product.tags,

        fdc_id: product.fdc_id,
        model: product.model,
        color: product.color,
        garmentType: product.garmentType,
        colorFamily: product.colorFamily,
        secondaryColorFamily: product.secondaryColorFamily,
        colorSwatchHex: product.colorSwatchHex,
        size: product.size,
        sizeSystem: product.sizeSystem,
        fit: product.fit,
        materialComposition: product.materialComposition,
        careInstructions: product.careInstructions,
        tareGrams: product.tareGrams,
        usableCapacityMl: product.usableCapacityMl,
        price: product.price,
        notes: product.notes,
        categoryId: product.categoryId,
        ingredientId: product.ingredientId,
        expectedQuantity: product.expectedQuantity,
        stockTracked: product.stockTracked,
        kind: product.kind,
        attributes: product.attributes,
      })
      .from(product)
      .where(and(inArray(product.id, requestedIds), notDeleted(product)))
  ).map((row): ProductMergeRow => ({
    ...row,
    id: parseEntityId("product", row.id),
    shortcode: parseShortcodeFor("product", row.shortcode),
  }));
  const keeper = productRows.find((row) => row.id === input.keepId);
  if (!keeper) {
    if (options?.allowMissingKeeper) return null;
    throw createAppError(
      "PRODUCT_NOT_FOUND",
      `Product not found: ${input.keepId}`,
    );
  }
  const productById = new Map(productRows.map((row) => [row.id, row]));
  const losers = uniq(input.loserIds).flatMap((id) => {
    const row = productById.get(id);
    return row && row.id !== input.keepId ? [row] : [];
  });
  const liveLoserIds = losers.map((row) => row.id);
  const ids = [input.keepId, ...liveLoserIds];
  const inventoryQuery = db
    .select({
      id: inventoryEntry.id,
      productId: inventoryEntry.productId,
      locationId: inventoryEntry.locationId,
      placement: inventoryEntry.placement,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
      amountValue: inventoryEntry.amountValue,
      amountUnit: inventoryEntry.amountUnit,
    })
    .from(inventoryEntry)
    .where(
      and(inArray(inventoryEntry.productId, ids), notDeleted(inventoryEntry)),
    )
    .orderBy(asc(inventoryEntry.id));
  const inventoryRows = (
    await (isTransaction(dbHandle)
      ? inventoryQuery.for("update")
      : inventoryQuery)
  ).map(({ amountValue, amountUnit, ...row }): InventoryRow => ({
    ...row,
    id: parseEntityId("inventory", row.id),
    productId: parseEntityId("product", row.productId),
    amount: { value: amountValue, unit: amountUnit },
  }));
  const inventoryIds = inventoryRows.map((row) => row.id);
  if (isTransaction(dbHandle)) {
    await lockInventoryShelfReminders(dbHandle, inventoryIds);
  }
  const inventoryCare = await loadInventoryShelfCare(dbHandle, inventoryIds);
  const archivedReminderIds = new Set(
    (await loadInventoryShelfTaskLinks(dbHandle, inventoryIds)).flatMap(
      ({ deletedAt, inventoryEntryId }) =>
        deletedAt ? [inventoryEntryId] : [],
    ),
  );
  const componentRows = await loadComponentRows(db);
  const unitMappingRows = (
    await db
      .select({
        id: productUnitMappings.id,
        productId: productUnitMappings.productId,
        aValue: productUnitMappings.aValue,
        aUnit: productUnitMappings.aUnit,
        bValue: productUnitMappings.bValue,
        bUnit: productUnitMappings.bUnit,
        source: productUnitMappings.source,
      })
      .from(productUnitMappings)
      .where(
        and(
          inArray(productUnitMappings.productId, ids),
          notDeleted(productUnitMappings),
        ),
      )
      .orderBy(asc(productUnitMappings.createdAt), asc(productUnitMappings.id))
  ).map((row): UnitMappingRow => ({
    id: row.id,
    productId: parseEntityId("product", row.productId),
    ...unitMappingSides(row),
    source: row.source,
  }));
  const externalIdRows = (
    await db
      .select({
        id: entityExternalId.id,
        entityId: entityExternalId.entityId,
        source: entityExternalId.source,
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
        url: entityExternalId.url,
        isPrimary: entityExternalId.isPrimary,
      })
      .from(entityExternalId)
      .where(
        and(
          inArray(entityExternalId.entityId, ids),
          notDeleted(entityExternalId),
        ),
      )
      .orderBy(
        desc(entityExternalId.isPrimary),
        asc(entityExternalId.createdAt),
        asc(entityExternalId.id),
      )
  ).map(({ entityId, ...row }): ExternalIdRow => ({
    ...row,
    productId: parseEntityId("product", entityId),
    kind: externalIdKind.parse(row.kind),
    // Product identifier kinds always have a primary slot (CHECKed).
    isPrimary: row.isPrimary === true,
  }));
  const imageRows = (
    await getRelationalDb(db).query.entityAttachment.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              inArray(entityAttachment.entityId, ids),
              notDeleted(entityAttachment),
            ),
          ),
      },
      columns: {
        id: true,
        entityId: true,
        imageId: true,
        sortOrder: true,
        createdAt: true,
      },
      with: { image: { columns: { sha256: true } } },
      orderBy: (table: PgTable) =>
        [[asc(entityAttachment.sortOrder), asc(entityAttachment.createdAt)]]
          .flat()
          .map((value) => relationalSql(table, value)),
    })
  ).map(({ entityId, ...row }): ProductImageAssociationRow => ({
    ...row,
    productId: parseEntityId("product", entityId),
    sha256: row.image.sha256,
  }));
  const linkRowsOf = async (kind: EntityLinkKind) =>
    await db
      .select({
        id: entityLink.id,
        productId: entityLink.toEntityId,
        ownerId: entityLink.fromEntityId,
      })
      .from(entityLink)
      .where(and(inArray(entityLink.toEntityId, ids), liveLinks(kind)));
  const projectUseRows = (await linkRowsOf("projectTool")).map(
    (row): ProjectUseAssociationRow => ({
      id: row.id,
      productId: parseEntityId("product", row.productId),
      projectId: parseEntityId("project", row.ownerId),
    }),
  );
  const purchaseRows = (await linkRowsOf("purchaseProduct")).map(
    (row): PurchaseAssociationRow => ({
      id: row.id,
      productId: parseEntityId("product", row.productId),
      purchaseId: parseEntityId("purchase", row.ownerId),
    }),
  );
  const expenses = await loadLoserAssociations(
    db,
    expense,
    expense.id,
    expense.productId,
    liveLoserIds,
  );
  const originalOrderLines = await loadLoserAssociations(
    db,
    importSourceProduct,
    importSourceProduct.id,
    importSourceProduct.productId,
    liveLoserIds,
    false,
  );
  const tasks = await loadLoserAssociations(
    db,
    task,
    task.id,
    task.subjectProductId,
    liveLoserIds,
  );
  const locations = await loadLoserAssociations(
    db,
    location,
    location.id,
    location.productId,
    liveLoserIds,
  );
  const cookbooks = await loadLoserAssociations(
    db,
    cookbook,
    cookbook.id,
    cookbook.productId,
    liveLoserIds,
  );
  const mealFoodEntries = await loadLoserAssociations(
    db,
    mealFoodEntry,
    mealFoodEntry.id,
    mealFoodEntry.productId,
    liveLoserIds,
  );
  const conversionCoverage = await loadLoserAssociations(
    db,
    productConversionCoverage,
    productConversionCoverage.productId,
    productConversionCoverage.productId,
    liveLoserIds,
    false,
  );
  const catalogEntries = await loadLoserAssociations(
    db,
    productCatalogEntry,
    productCatalogEntry.productId,
    productCatalogEntry.productId,
    liveLoserIds,
    false,
  );
  const sourcePlantings = await loadLoserAssociations(
    db,
    planting,
    planting.id,
    planting.sourceProductId,
    liveLoserIds,
  );
  const aliases = uniq([
    ...keeper.aliases,
    ...losers.map((row) => row.name),
    ...losers.flatMap((row) => row.aliases ?? []),
  ]).filter((alias) => alias !== keeper.name);
  const existingAliases = new Set(keeper.aliases);
  const carried: ProductCarriedValues = {};
  const carriedFields: CarriedColumn[] = [];
  const isEmpty = (value: ProductMergeRow[CarriedColumn]): boolean =>
    value == null || value === "";
  const carry = <K extends CarriedColumn>(
    column: K,
    value: ProductMergeRow[K],
  ) => {
    carried[column] = value;
    carriedFields.push(column);
  };
  const carryColumn = <K extends CarriedColumn>(column: K): void => {
    if (!isEmpty(keeper[column])) return;
    if (options?.keeperHeldFields?.has(column)) return;
    const donor = losers.find((row) => !isEmpty(row[column]));
    if (donor) carry(column, donor[column]);
  };
  for (const column of CARRIED_COLUMNS) {
    if (
      column !== "notes" &&
      column !== "attributes" &&
      column !== "colorFamily" &&
      column !== "secondaryColorFamily" &&
      column !== "colorSwatchHex"
    ) {
      carryColumn(column);
    }
  }
  const attributes = Object.assign(
    {},
    ...losers.map((row) => row.attributes),
    keeper.attributes,
  ) as ProductAttributes;
  if (
    Object.keys(attributes).length > Object.keys(keeper.attributes).length &&
    !options?.keeperHeldFields?.has("attributes")
  ) {
    carried.attributes = attributes;
    carriedFields.push("attributes");
  }

  // Match the ordered families. A donor can fill a secondary only if its
  // primary agrees with the keeper's or the primary chosen in merge order.
  const colorDonors = losers.filter(
    (row) =>
      row.colorFamily !== null &&
      row.colorFamily !== row.secondaryColorFamily &&
      row.colorFamily !== keeper.secondaryColorFamily &&
      (!keeper.colorFamily || row.colorFamily === keeper.colorFamily) &&
      (!keeper.secondaryColorFamily ||
        !row.secondaryColorFamily ||
        row.secondaryColorFamily === keeper.secondaryColorFamily),
  );
  const primary =
    keeper.colorFamily ??
    (options?.keeperHeldFields?.has("colorFamily")
      ? null
      : (colorDonors[0]?.colorFamily ?? null));
  const samePrimary = colorDonors.filter((row) => row.colorFamily === primary);
  const secondary =
    keeper.secondaryColorFamily ??
    (options?.keeperHeldFields?.has("secondaryColorFamily")
      ? null
      : (samePrimary.find((row) => row.secondaryColorFamily !== null)
          ?.secondaryColorFamily ?? null));
  if (primary !== keeper.colorFamily) carry("colorFamily", primary);
  if (secondary !== keeper.secondaryColorFamily)
    carry("secondaryColorFamily", secondary);

  // A shade is evidence for the primary color of the row it came from.
  const shade =
    matchingPhotoShade(keeper) ??
    samePrimary
      .filter(
        (row) =>
          !row.secondaryColorFamily || row.secondaryColorFamily === secondary,
      )
      .map(matchingPhotoShade)
      .find((hex) => hex !== null) ??
    null;
  if (shade !== keeper.colorSwatchHex) carry("colorSwatchHex", shade);

  const notes = mergeNotes(keeper.notes, ...losers.map((row) => row.notes));
  if (notes !== keeper.notes) {
    carried.notes = notes;
    carriedFields.push("notes");
  }
  const identityPeer =
    carried.brandId || carried.size || carried.attributes
      ? await findProductIdentityPeer(
          db,
          {
            name: keeper.name,
            brandId: carried.brandId ?? keeper.brandId,
            size: carried.size ?? keeper.size,
            attributes: carried.attributes ?? keeper.attributes,
          },
          [keeper.id, ...liveLoserIds],
        )
      : null;

  return {
    loserIds: liveLoserIds,
    keeper,
    losers,
    inventory: {
      rows: inventoryRows,
      ...planInventoryFold({
        ...partitionByKeeper(inventoryRows, input.keepId),
        careById: inventoryCare,
        archivedReminderIds,
      }),
    },
    components: planProductComponentMerge({
      keepId: input.keepId,
      loserIds: liveLoserIds,
      rows: componentRows,
    }),
    unitMappings: planUnitMappingFold(
      partitionByKeeper(unitMappingRows, input.keepId),
    ),
    externalIds: {
      rows: externalIdRows,
      collision: planSlotCollisions({
        ...partitionByKeeper(externalIdRows, input.keepId),
        slotKey: externalIdSlot,
      }),
    },
    images: planAssociation({
      rows: imageRows,
      keepId: input.keepId,
      // A repeated attachment row is not the only duplicate: separate Image
      // records can contain the same bytes when an upload was retried or
      // imported through two paths. Exact verified bytes share a slot; an
      // unverified image keeps the old UUID-based behavior rather than making
      // a guess from filename or perceptual similarity.
      slotKey: (row) =>
        row.sha256 ? `sha256\u0000${row.sha256}` : `image\u0000${row.imageId}`,
    }),
    projectUses: planAssociation({
      rows: projectUseRows,
      keepId: input.keepId,
      slotKey: (row) => row.projectId,
    }),
    purchases: planAssociation({
      rows: purchaseRows,
      keepId: input.keepId,
      slotKey: (row) => row.purchaseId,
    }),
    expenses,
    originalOrderLines,
    tasks,
    locations,
    cookbooks,
    mealFoodEntries,
    conversionCoverage,
    catalogEntries,
    sourcePlantings,
    survivorImageIds: imageRows
      .filter((row) => row.productId === input.keepId)
      .map((row) => row.id),
    aliases,
    aliasesAdded: aliases.filter((alias) => !existingAliases.has(alias)),
    tags: uniq([...keeper.tags, ...losers.flatMap((row) => row.tags)]),
    carried,
    carriedFields,
    identityPeer,
  };
}

type ProductMergeCategoryAdmission = {
  categoryId: ProductMergeRow["categoryId"];
  feature: Awaited<ReturnType<typeof getCategoryFeature>>;
  hasProjectUses: boolean;
  keeperIsGardenSource: boolean;
};

/**
 * A merge can carry food/ISBN evidence and re-point resource edges at once.
 * Resolve the survivor's final category before either write so the same
 * admission rules as a direct category change protect the merged graph.
 */
const admitMergedProductCategory = async (
  tx: DrizzleTransaction,
  plan: ProductMergePlan,
): Promise<ProductMergeCategoryAdmission> => {
  const fdc_id = plan.keeper.fdc_id ?? plan.carried.fdc_id ?? null;
  const ingredientId =
    plan.keeper.ingredientId ?? plan.carried.ingredientId ?? null;
  const categoryId = await resolveProductCategory(
    tx,
    plan.keeper.categoryId ?? plan.carried.categoryId ?? null,
    impliedProductFeature({
      fdc_id,
      ingredientId,
      hasIsbn: distinctIsbns(plan.externalIds.rows).length > 0,
    }),
  );
  const feature = await getCategoryFeature(tx, categoryId);
  const [keeperGardenSource] = await tx
    .select({ id: planting.id })
    .from(planting)
    .where(
      and(eq(planting.sourceProductId, plan.keeper.id), notDeleted(planting)),
    )
    .limit(1);
  return {
    categoryId,
    feature,
    hasProjectUses: plan.projectUses.rows.length > 0,
    keeperIsGardenSource: keeperGardenSource !== undefined,
  };
};

/**
 * Recorded models that name different variants of one line, compared by
 * canonical key (`A-1234` and `A1234` are one model). Empty when at most one
 * distinct model is recorded. Returns each distinct model's first spelling.
 */
export const distinctRecordedModels = (
  models: readonly (string | null | undefined)[],
): string[] => {
  const byKey = new Map<string, string>();
  for (const model of models) {
    const key = normalizeProvenModel(model);
    if (key && model && !byKey.has(key)) byKey.set(key, model.trim());
  }
  return byKey.size > 1 ? [...byKey.values()] : [];
};

/** Attributes these Products state differently, such as two editions of one item. */
const conflictingAttributes = (
  rows: readonly Pick<ProductMergeRow, "attributes">[],
): string[] => {
  const values = new Map<string, Set<string>>();
  for (const { attributes } of rows)
    for (const [key, value] of Object.entries(attributes))
      values.set(
        key,
        (values.get(key) ?? new Set()).add(value.trim().toLowerCase()),
      );
  return [...values].flatMap(([key, stated]) => (stated.size > 1 ? [key] : []));
};

/** Evaluate every merge blocker once so preview and atomic execution enforce the same rules. */
const evaluateMergeBlockers = (
  plan: ProductMergePlan,
  admission: ProductMergeCategoryAdmission,
) => {
  const isbns = distinctIsbns(plan.externalIds.rows);
  return {
    distinctModels: distinctRecordedModels([
      plan.keeper.model,
      ...plan.losers.map((row) => row.model),
    ]),
    conflictingAttributes: conflictingAttributes([plan.keeper, ...plan.losers]),
    identityPeer: plan.identityPeer,
    distinctIsbns: isbns.length > 1 ? isbns : [],
    inventoryMismatches: plan.inventory.mismatches,
    careConflicts: plan.inventory.careConflicts,
    componentCycle: plan.components.cycle,
    componentConflicts: plan.components.kit.conflicts,
    projectResourceIneligible:
      admission.hasProjectUses && !isProjectResourceFeature(admission.feature),
    gardenSourceFoodCategory:
      admission.keeperIsGardenSource &&
      !isPlantingSourceFeature(admission.feature),
  };
};

const validateProductMergePlan = async (
  tx: DrizzleTransaction,
  plan: ProductMergePlan,
): Promise<ProductMergeCategoryAdmission> => {
  const admission = await admitMergedProductCategory(tx, plan);
  const blockers = evaluateMergeBlockers(plan, admission);
  if (blockers.distinctModels.length > 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cannot merge Products recorded with different models (${blockers.distinctModels.join(", ")}): they name different variants. Correct a model first.`,
    );
  }
  if (blockers.conflictingAttributes.length > 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cannot merge Products with different attributes (${blockers.conflictingAttributes.join(", ")}): they name different variants. Correct one first.`,
    );
  }
  if (blockers.identityPeer) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `The merged Product would duplicate ${blockers.identityPeer.shortcode}, which has the same name, Brand, size and attributes. Include it in the merge or correct one first.`,
    );
  }
  if (blockers.distinctIsbns.length > 0) {
    throw createAppError(
      "PRODUCT_MERGE_DISTINCT_ISBNS",
      `Cannot merge Products with different ISBN editions (${blockers.distinctIsbns.join(", ")}). Correct or remove an ISBN first.`,
    );
  }
  if (blockers.inventoryMismatches.length > 0) {
    const detail = blockers.inventoryMismatches
      .map(({ row, into }) => `${row.amount.unit} vs ${into.amount.unit}`)
      .join(", ");
    throw createAppError(
      "PRODUCT_MERGE_INVENTORY_UNIT_MISMATCH",
      `Cannot merge products stocked in the same location under different units (${detail}). Convert one entry first.`,
    );
  }
  if (blockers.careConflicts.length > 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      blockers.careConflicts.map(({ message }) => message).join(" "),
    );
  }
  // Both component refusals are computed before anything is written so
  // preview and mutation reject the same plan at the same boundary.
  if (blockers.componentCycle) {
    throw createAppError(
      "PRODUCT_MERGE_COMPONENT_CYCLE",
      `Cannot merge: the result would contain itself (${await describeProductPath(tx, blockers.componentCycle)}). Detach the kit link first.`,
    );
  }
  if (blockers.componentConflicts.length > 0) {
    const detail = await Promise.all(
      blockers.componentConflicts.map(async ({ into, rows }) => {
        const part = await describeProductPath(tx, [into.componentProductId]);
        const quantities = uniq([
          into.quantity,
          ...rows.map((row) => row.quantity),
        ]).join(" vs ");
        return `${part} (${quantities})`;
      }),
    );
    throw createAppError(
      "PRODUCT_MERGE_COMPONENT_QUANTITY_MISMATCH",
      `Cannot merge kits that list the same component in different quantities: ${detail.join(", ")}. Correct one list first.`,
    );
  }
  if (blockers.projectResourceIneligible) {
    throw createAppError(
      "PRODUCT_CATEGORY_INELIGIBLE",
      `A Product used as a project resource must be in a category that allows project resources (${projectResourceFeatureLabels}). Choose an eligible category or remove the project resource links before merging.`,
    );
  }
  if (blockers.gardenSourceFoodCategory) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A planting source Product must be a garden product, not a food Product. Choose a garden Product or change the Product category before using it as a planting source.",
    );
  }
  return admission;
};

const foldProductExternalIds = async (
  tx: DrizzleTransaction,
  keepId: ProductId,
  plan: ProductMergePlan,
  summary: ProductMergeSummary,
): Promise<string[]> => {
  const externalIdPlan = plan.externalIds.collision;
  if (externalIdPlan.repoint.length > 0) {
    await tx
      .update(entityExternalId)
      .set({ entityId: keepId })
      .where(
        inArray(
          entityExternalId.id,
          externalIdPlan.repoint.map((row) => row.id),
        ),
      );
    summary.externalIdsMoved = externalIdPlan.repoint.length;
  }

  const demoted: string[] = [];
  for (const { into, rows } of externalIdPlan.absorb) {
    // Fill-never-overwrite across the whole collision group.
    const filledUrl =
      into.url ?? rows.find((row) => row.url != null)?.url ?? null;
    if (into.url == null && filledUrl != null) {
      await tx
        .update(entityExternalId)
        .set({ url: filledUrl })
        .where(eq(entityExternalId.id, into.id));
    }
    // A slot holds one primary. Conflicting loser identities survive as
    // secondaries and are named in both the response and audit trail.
    await tx
      .update(entityExternalId)
      .set({ entityId: keepId, isPrimary: false })
      .where(
        inArray(
          entityExternalId.id,
          rows.map((row) => row.id),
        ),
      );
    for (const row of rows) {
      summary.externalIdsDemoted.push({
        source: row.source,
        kind: row.kind,
        externalId: row.externalId,
      });
      demoted.push(
        `${row.source}/${row.kind}=${row.externalId} (secondary; ${into.externalId} stays primary)`,
      );
    }
  }
  await ensureSlotPrimaries(tx, keepId, plan.externalIds.rows);
  return demoted;
};

type ProductMergeSurvivorChanges = {
  mergedFrom: { from: null; to: ProductId[] };
  carriedOver?: { from: null; to: ProductCarriedValues };
  demotedExternalIds?: { from: null; to: string[] };
  discardedUnitMappings?: { from: null; to: string[] };
};

const productMergeSurvivorChanges = (
  plan: ProductMergePlan,
  mergedFrom: ProductId[],
  summary: ProductMergeSummary,
  demotedExternalIds: string[],
  discardedUnitMappings: string[],
): ProductMergeSurvivorChanges => {
  const changes: ProductMergeSurvivorChanges = {
    mergedFrom: { from: null, to: mergedFrom },
  };
  if (summary.carriedFields.length > 0) {
    changes.carriedOver = { from: null, to: plan.carried };
  }
  if (demotedExternalIds.length > 0) {
    changes.demotedExternalIds = { from: null, to: demotedExternalIds };
  }
  if (discardedUnitMappings.length > 0) {
    changes.discardedUnitMappings = {
      from: null,
      to: discardedUnitMappings,
    };
  }
  return changes;
};

/**
 * Merge `mergeIds` into `keepId`.
 *
 * Re-points or folds all sixteen incoming edges (see the file doc for the two
 * collision rules), folds the losers' names/aliases/tags into the survivor,
 * fills the survivor's null columns from them, then soft-deletes them through
 * {@link finalizeMerge} — which is also what cascades their embeddings.
 */
async function loadKeeperHeldFields(
  db: Database,
  keepId: ProductId,
): Promise<Set<string>> {
  const inForce = await assignmentsInForce(db, "product", keepId, [
    ...CARRIED_COLUMNS,
  ]);
  return new Set(
    [...inForce]
      .filter(
        ([field, entry]) =>
          entry.kind === "none" || isGarmentDecisionField("product", field),
      )
      .map(([field]) => field),
  );
}

export const mergeProducts = async (
  db: Database,
  input: MergeProductsInput,
  actor: ActorContext,
  options?: {
    /** Re-verify caller preconditions (e.g. automatic convergence proof/veto) under lock before writing. */
    verifyUnderLock?: (
      txDb: Database,
      plan: { keeper: ProductMergeRow; losers: ProductMergeRow[] },
    ) => Promise<void>;
  },
): Promise<ProductMergeSummary> => {
  const { keepId, loserIds } = await resolveMergeTargets(db, {
    entity: "product",
    keepId: input.keepId,
    mergeIds: input.mergeIds,
  });

  return await withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    // Lock every row first so a concurrent merge or delete can't interleave and
    // leave a unique index deciding the outcome.
    await lockAndValidateForDelete(
      tx,
      product,
      [keepId, ...loserIds],
      "Product",
    );
    await lockProductIdentifierParents(
      tx,
      [keepId, ...loserIds].map((entityId) => ({
        entityId,
        entityKind: "product",
      })),
    );

    await assertWardrobeProductMergeAllowed(tx, loserIds);
    const txDb = databaseForTransaction(tx);
    const keeperHeldFields = await loadKeeperHeldFields(txDb, keepId);
    // Rebuild after the locks: preview is advisory, while this is the plan the
    // executor is allowed to trust.
    const plan = await buildProductMergePlan(
      tx,
      { keepId, loserIds },
      { keeperHeldFields },
    );
    const { keeper, losers } = plan;
    if (losers.length === 0) {
      return emptySummary(keeper.shortcode, keepId);
    }
    if (options?.verifyUnderLock) {
      await options.verifyUnderLock(txDb, { keeper, losers });
    }

    const now = new Date();
    const summary: ProductMergeSummary = emptySummary(keeper.shortcode, keepId);
    summary.deletedIds = losers.map((row) =>
      parseShortcodeFor("product", row.shortcode),
    );
    summary.deletedEntityIds = losers.map((row) => row.id);

    const categoryAdmission = await validateProductMergePlan(tx, plan);
    if (categoryAdmission.categoryId !== plan.keeper.categoryId) {
      plan.carried.categoryId = categoryAdmission.categoryId;
      if (!plan.carriedFields.includes("categoryId")) {
        plan.carriedFields.push("categoryId");
      }
    }

    const discardedUnitMappings: string[] = [];
    let demotedExternalIds: string[] = [];

    const repointed = await applyMergePolicy(tx, {
      entity: "product",
      keepId,
      loserIds,
      liveOnly: true,
      // Order is load-bearing for the partial unique indexes: slot-bearing
      // rows fold before the plain repoints, and unit mappings before kits.
      order: [
        "EntityExternalId.entityId",
        "InventoryEntry.productId",
        "EntityAttachment.entityId",
        "EntityLink[projectTool].to",
        "EntityLink[purchaseProduct].to",
        "EntityLink[productComponent].from",
        "EntityLink[productComponent].to",
        "ProductUnitMapping.productId",
      ],

      overrides: (
        await DECLARED_EDGE_MERGE_HOOKS.product({
          tx,
          keepId,
          plan,
          summary,
          actor,
          now,
          discardedUnitMappings,
          setDemotedExternalIds: (values) => {
            demotedExternalIds = values;
          },
        })
      ).overrides,
    });
    summary.tasksMoved = repointed["Task.subjectProductId"] ?? 0;
    summary.locationsMoved = repointed["Location.productId"] ?? 0;
    summary.cookbooksMoved = repointed["Cookbook.productId"] ?? 0;
    summary.devicesMoved = repointed["Device.productId"] ?? 0;

    const folded = plan.aliases;
    summary.aliasesAdded = plan.aliasesAdded;
    const tags = plan.tags;

    const carried = plan.carried;
    summary.carriedFields = plan.carriedFields;

    const held = holdFieldsValues("product", {
      aliases: folded,
      tags,
      ...buildPartialUpdateValues(carried),
    });
    const survivorChanges = productMergeSurvivorChanges(
      plan,
      loserIds,
      summary,
      demotedExternalIds,
      discardedUnitMappings,
    );

    const { removed } = await finalizeMerge(tx, {
      entity: "product",
      table: product,
      keepId,
      loserIds,
      removal: "soft",
      actor,
      survivorChanges,
    });
    summary.merged = removed;
    // After the losers are gone: a filled-in size or attribute can make the
    // survivor what a loser was, and one live Product holds each identity.
    await tx.update(product).set(held.values).where(eq(product.id, keepId));
    await held.settle(tx, actor, keepId, plan.keeper);
    await validateLiveInheritedPolicies(tx, { kind: "product", ids: [keepId] });

    // Moved mappings, adopted food identity and kit composition all change the
    // survivor's effective conversion graph. Absorbed rows are no longer live;
    // the survivor must wait for the shared rebuild before it can match a
    // persisted conversion filter.
    await markProductConversionCoverageInputStale(tx, [keepId]);
    // If a merged loser brought an Expense and the keeper held stock (or vice
    // versa), link the surviving physical copy's acquisition Expense now.
    await convergePhysicalCopyAcquisitionLinks(tx, [keepId], actor);
    const hasLinkedIngredient = [keeper, ...losers].some(
      (row) => row.ingredientId !== null,
    );
    await recordChange(tx, {
      kind: "source",
      categories: hasLinkedIngredient ? ["product", "ingredient"] : ["product"],
    });
    // Open photo proposals pre-bound to a loser re-verify against the keeper
    // once this (money-locked) transaction commits.
    await convergeOpenPhotoProposalsForProductsAfterCommit(tx, [keepId]);

    return summary;
  });
};

const emptySummary = (
  shortcode: string,
  keepEntityId: ProductId,
): ProductMergeSummary => ({
  keepId: parseShortcodeFor("product", shortcode),
  deletedIds: [],
  merged: 0,
  keepEntityId,
  deletedEntityIds: [],
  externalIdsMoved: 0,
  externalIdsDemoted: [],
  inventoryMoved: 0,
  inventoryMerged: 0,
  expensesMoved: 0,
  imagesMoved: 0,
  unitMappingsMoved: 0,
  unitMappingsDeduped: 0,
  unitMappingsDiscarded: [],
  tasksMoved: 0,
  locationsMoved: 0,
  cookbooksMoved: 0,
  devicesMoved: 0,
  projectUsesMoved: 0,
  purchaseLinksMoved: 0,
  componentsMoved: 0,
  componentsDeduped: 0,
  kitLinksMoved: 0,
  kitLinksSummed: 0,
  aliasesAdded: [],
  carriedFields: [],
});

/**
 * What `mergeProducts` would do to the given products, without doing it.
 *
 * Reads the SAME `DECLARED_EDGE_MERGE_POLICIES.product` the mutation writes against, and
 * runs the SAME `planInventoryFold` and `planProductComponentMerge` — so the
 * three refusals (unit mismatch, kit-graph cycle, disagreeing component
 * quantities) show up as blockers the dialog can disable confirmation on,
 * instead of only surfacing as an error toast after the merge was attempted.
 *
 * Advisory only. `mergeProducts` re-plans everything inside its own
 * transaction; nothing here is a lock or a permission.
 */
export const previewMergeProducts = async (
  db: Database,
  input: { keepId: ProductId; mergeIds: ProductId[] },
): Promise<{
  blockers: ImpactItem[];
  changes: ImpactItem[];
  sideEffects: ImpactItem[];
}> => {
  const { keepId } = input;
  // Refuses exactly where the mutation refuses. This used to silently filter
  // the keeper out of the loser set, mirroring the same silent filter
  // `resolveMergeTargets` used to make — so preview and mutation agreed on a
  // merge neither of them was actually going to perform.
  assertDistinctMergeTargets("product", keepId, input.mergeIds);
  const losers = input.mergeIds;
  if (losers.length === 0) {
    return { blockers: [], changes: [], sideEffects: [] };
  }
  const keeperHeldFields = await loadKeeperHeldFields(db, keepId);
  const plan = await buildProductMergePlan(
    db,
    { keepId, loserIds: losers },
    { allowMissingKeeper: true, keeperHeldFields },
  );
  if (plan === null) {
    return { blockers: [], changes: [], sideEffects: [] };
  }
  return previewMergeProductsFromPlan(db, plan);
};

type ProductMergeEdgeKey = keyof typeof DECLARED_EDGE_MERGE_POLICIES.product;

const previewMergeProductsFromPlan = async (
  db: Database,
  plan: ProductMergePlan,
  admitted?: ProductMergeCategoryAdmission,
): Promise<{
  blockers: ImpactItem[];
  changes: ImpactItem[];
  sideEffects: ImpactItem[];
}> => {
  const keepId = plan.keeper.id;
  const losers = plan.loserIds;
  const dbClient = getDb(db);
  const inventoryPlan = plan.inventory;
  const unitMappingPlan = plan.unitMappings;
  const componentPlan = plan.components;
  // Read-only admission uses a transaction so it resolves the same inherited
  // category feature and keeper planting edge as the atomic executor.
  const categoryAdmission =
    admitted ??
    (await withTransaction(db, async (tx) =>
      admitMergedProductCategory(tx, plan),
    ));
  const evaluated = evaluateMergeBlockers(plan, categoryAdmission);
  // Blockers are labelled, not just described: `ImpactRow` renders
  // total/label/code and never `description`, so naming the cycle or the
  // disagreeing quantities anywhere else would make them invisible in the UI.
  const cycleLabel = evaluated.componentCycle
    ? `merge would make a product contain itself (${await describeProductPath(dbClient, evaluated.componentCycle)})`
    : null;

  const byProduct = (rows: Array<{ productId: ProductId }>) => {
    const out: Record<string, number> = {};
    for (const row of rows) out[row.productId] = (out[row.productId] ?? 0) + 1;
    return out;
  };
  const absorbedRows = <Row>(groups: ReadonlyArray<{ rows: Row[] }>) =>
    groups.flatMap(({ rows }) => rows);
  const declaredEdgeImpact = (
    edgeKey: ProductMergeEdgeKey,
    label: string,
    rows: Array<{ productId: ProductId }>,
  ) =>
    impact({
      disposition: DECLARED_EDGE_MERGE_POLICIES.product[edgeKey],
      edgeKey,
      label,
      byTargetId: byProduct(rows),
    });
  const customImpact = (
    effect: "block" | "move-dedupe" | "preserve" | "soft-delete",
    code: string,
    label: string,
    description: string,
    byTargetId: Record<string, number>,
    edgeKey?: ProductMergeEdgeKey,
  ) =>
    impact({
      disposition: { code, effect, description },
      ...(edgeKey ? { edgeKey } : {}),
      label,
      byTargetId,
    });

  const modelRows = [plan.keeper, ...plan.losers].filter(
    (row) => normalizeProvenModel(row.model) !== null,
  );
  const blockers = present([
    customImpact(
      "block",
      "block-distinct-models",
      evaluated.distinctModels.length > 0
        ? `different recorded models (${evaluated.distinctModels.join(", ")})`
        : "different recorded models",
      "Different recorded models name different variants of one line. Correct a model before merging these Products.",
      evaluated.distinctModels.length > 0
        ? byProduct(modelRows.map((row) => ({ productId: row.id })))
        : {},
    ),
    customImpact(
      "block",
      "block-conflicting-attributes",
      `different attributes (${evaluated.conflictingAttributes.join(", ")})`,
      "Different stated attributes name different variants. Correct one before merging these Products.",
      evaluated.conflictingAttributes.length > 0
        ? byProduct(
            [plan.keeper, ...plan.losers].map((row) => ({ productId: row.id })),
          )
        : {},
    ),
    customImpact(
      "block",
      "block-identity-peer",
      `same name, Brand, size and attributes as ${evaluated.identityPeer?.shortcode ?? "another Product"}`,
      "The merged Product would duplicate one outside this merge. Include it or correct one first.",
      evaluated.identityPeer
        ? byProduct([{ productId: evaluated.identityPeer.id }])
        : {},
    ),
    customImpact(
      "block",
      "block-distinct-isbn-editions",
      evaluated.distinctIsbns.length > 0
        ? `distinct ISBN editions (${evaluated.distinctIsbns.join(", ")})`
        : "distinct ISBN editions",
      "Different ISBNs identify different physical editions or formats. Correct or remove an ISBN before merging these Products.",
      evaluated.distinctIsbns.length > 0
        ? byProduct(
            plan.externalIds.rows.filter(
              (row) =>
                row.source === "gtin" &&
                wasm.isbn_from_gtin(row.externalId) != null,
            ),
          )
        : {},
      "EntityExternalId.entityId",
    ),
    customImpact(
      "block",
      "block-component-cycle",
      cycleLabel ?? "kit graph cycles",
      "A product cannot be its own component, at any depth. Merging these would close a loop in the kit graph; detach the kit link first.",
      cycleLabel ? Object.fromEntries(losers.map((id) => [id, 1])) : {},
      "EntityLink[productComponent].from",
    ),
    customImpact(
      "block",
      "block-component-quantity-mismatch",
      "components listed at conflicting quantities",
      "Both kits list the same component but disagree on how many, and only one row can survive the (parentProductId, componentProductId) index. Correct one list first.",
      byProduct(
        absorbedRows(evaluated.componentConflicts).map((row) => ({
          productId: row.parentProductId,
        })),
      ),
      "EntityLink[productComponent].from",
    ),
    customImpact(
      "block",
      "block-inventory-unit-mismatch",
      "stock entries that can't be merged",
      "Two entries in the same location carry different units, so their quantities can't be summed. Convert one first.",
      byProduct(evaluated.inventoryMismatches.map(({ row }) => row)),
      "InventoryEntry.productId",
    ),
    customImpact(
      "block",
      "block-inventory-shelf-care-conflict",
      "stock entries with conflicting tags, notes, or linked tasks",
      evaluated.careConflicts.map(({ message }) => message).join(" "),
      byProduct(evaluated.careConflicts.map(({ row }) => row)),
      "InventoryEntry.productId",
    ),
    customImpact(
      "block",
      "block-project-resource-category-ineligible",
      "project uses that require an eligible category",
      "Project resource usage requires a category that allows project resources (Tools, Tool accessories, Software). The merged survivor would no longer be eligible.",
      evaluated.projectResourceIneligible
        ? byProduct(plan.projectUses.rows)
        : {},
      "EntityLink[projectTool].to",
    ),
    customImpact(
      "block",
      "block-garden-source-food-category",
      "planting source that cannot become Food",
      "A planting source Product cannot be classified as Food. The keeper remains the source after merging. Choose a garden category or change the planting source before merging.",
      evaluated.gardenSourceFoodCategory ? { [keepId]: 1 } : {},
      "Planting.sourceProductId",
    ),
  ]);

  const changes = present([
    customImpact(
      "soft-delete",
      "soft-delete-merged-product",
      "products merged into the survivor",
      "Each merged-away Product becomes a permanent shortcode tombstone after its consequences are folded into the survivor.",
      Object.fromEntries(plan.loserIds.map((id) => [id, 1])),
    ),
    customImpact(
      "preserve",
      "carry-product-aliases",
      "names or aliases added to the survivor",
      "Merged names and aliases are added to the survivor so old descriptions remain searchable.",
      plan.aliasesAdded.length > 0
        ? { [keepId]: plan.aliasesAdded.length }
        : {},
    ),
    customImpact(
      "preserve",
      "carry-product-fields",
      "survivor fields preserved",
      `Survivor fields carried (notes combine both records): ${
        plan.carriedFields
          .map((field) => CARRIED_FIELD_LABELS[field])
          .join(", ") || "none"
      }.`,
      plan.carriedFields.length > 0
        ? { [keepId]: plan.carriedFields.length }
        : {},
    ),
    customImpact(
      "preserve",
      "carry-product-tags",
      "tags added to the survivor",
      "Tags present only on merged-away Products are added to the survivor.",
      {
        [keepId]: plan.tags.filter((tag) => !plan.keeper.tags.includes(tag))
          .length,
      },
    ),
    declaredEdgeImpact(
      "InventoryEntry.productId",
      "stock entries moved",
      inventoryPlan.repoint,
    ),
    customImpact(
      "move-dedupe",
      "sum-same-location-stock",
      "stock entries summed into the survivor",
      "Stock in a location the survivor already stocks is summed into the survivor's entry and the absorbed entry is soft-deleted.",
      byProduct(absorbedRows(inventoryPlan.absorb)),
      "InventoryEntry.productId",
    ),
    declaredEdgeImpact(
      "EntityExternalId.entityId",
      "external ids moved",
      plan.externalIds.collision.repoint,
    ),
    customImpact(
      "move-dedupe",
      "demote-conflicting-external-id",
      "conflicting external ids kept as secondary",
      "The survivor already fills this source and kind slot. The merged identifier is retained as a secondary while the survivor's identifier stays primary.",
      byProduct(absorbedRows(plan.externalIds.collision.absorb)),
      "EntityExternalId.entityId",
    ),
    declaredEdgeImpact(
      "Expense.productId",
      "ledger lines re-pointed",
      plan.expenses,
    ),
    declaredEdgeImpact(
      "ImportSourceProduct.productId",
      "original order lines re-pointed",
      plan.originalOrderLines,
    ),
    declaredEdgeImpact(
      "ProductUnitMapping.productId",
      "unit mappings re-pointed",
      unitMappingPlan.repoint,
    ),
    customImpact(
      "move-dedupe",
      "drop-duplicate-conversion",
      "duplicate unit mappings dropped",
      "A conversion the survivor already states at the same ratio is dropped as a true duplicate.",
      byProduct(
        unitMappingPlan.absorbed
          .filter(({ redundant }) => redundant)
          .map(({ row }) => row),
      ),
      "ProductUnitMapping.productId",
    ),
    // Its own row, and labelled rather than described: `ImpactRow` renders the
    // label and never `description`, so a contradiction folded into the line
    // above would be indistinguishable from a harmless duplicate — which is the
    // whole thing an operator needs to see before confirming.
    customImpact(
      "move-dedupe",
      "discard-conflicting-conversion",
      "conflicting unit mappings discarded (survivor's ratio wins)",
      "The survivor already answers this unit pair with a DIFFERENT ratio. Its edge stands; the merged product's is dropped and named in the audit trail.",
      byProduct(
        unitMappingPlan.absorbed
          .filter(({ redundant }) => !redundant)
          .map(({ row }) => row),
      ),
      "ProductUnitMapping.productId",
    ),
    declaredEdgeImpact(
      "EntityAttachment.entityId",
      "image associations moved",
      plan.images.collision.repoint,
    ),
    customImpact(
      "move-dedupe",
      "drop-duplicate-image-association",
      "duplicate image associations dropped",
      "The survivor already has this image, so the duplicate association is soft-deleted and the survivor's existing image order wins.",
      byProduct(absorbedRows(plan.images.collision.absorb)),
      "EntityAttachment.entityId",
    ),
    declaredEdgeImpact("Task.subjectProductId", "tasks re-pointed", plan.tasks),
    declaredEdgeImpact(
      "EntityLink[projectTool].to",
      "project uses moved",
      plan.projectUses.collision.repoint,
    ),
    customImpact(
      "move-dedupe",
      "drop-duplicate-project-use",
      "duplicate project uses dropped",
      "The project already lists the survivor, so the duplicate Product use is soft-deleted.",
      byProduct(absorbedRows(plan.projectUses.collision.absorb)),
      "EntityLink[projectTool].to",
    ),
    declaredEdgeImpact(
      "EntityLink[purchaseProduct].to",
      "purchase links moved",
      plan.purchases.collision.repoint,
    ),
    customImpact(
      "move-dedupe",
      "drop-duplicate-purchase-link",
      "duplicate purchase links dropped",
      "The Purchase already links the survivor, so the duplicate Product link is soft-deleted.",
      byProduct(absorbedRows(plan.purchases.collision.absorb)),
      "EntityLink[purchaseProduct].to",
    ),
    declaredEdgeImpact(
      "EntityLink[productComponent].from",
      "kit component rows moved",
      componentPlan.kit.repoint.map((row) => ({
        productId: row.parentProductId,
      })),
    ),
    customImpact(
      "move-dedupe",
      "dedupe-identical-component",
      "duplicate component rows deduped",
      "The survivor already lists this component at the same quantity, so the duplicate row is soft-deleted rather than moved.",
      byProduct(
        componentPlan.kit.dedupe.map((row) => ({
          productId: row.parentProductId,
        })),
      ),
      "EntityLink[productComponent].from",
    ),
    declaredEdgeImpact(
      "EntityLink[productComponent].to",
      "kit memberships moved",
      componentPlan.part.repoint.map((row) => ({
        productId: row.componentProductId,
      })),
    ),
    customImpact(
      "move-dedupe",
      "sum-same-kit-quantity",
      "kit quantities summed into the survivor",
      "One kit listed two of the merged products, so their quantities are summed into the survivor's row and the absorbed row is soft-deleted.",
      byProduct(
        absorbedRows(componentPlan.part.absorb).map((row) => ({
          productId: row.componentProductId,
        })),
      ),
      "EntityLink[productComponent].to",
    ),
    declaredEdgeImpact(
      "Location.productId",
      "locations re-pointed",
      plan.locations,
    ),
    declaredEdgeImpact(
      "Cookbook.productId",
      "cookbooks re-pointed",
      plan.cookbooks,
    ),
    declaredEdgeImpact(
      "MealFoodEntry.productId",
      "meal food entries re-pointed",
      plan.mealFoodEntries,
    ),
    declaredEdgeImpact(
      "ProductConversionCoverage.productId",
      "conversion coverage projections discarded",
      plan.conversionCoverage,
    ),
    declaredEdgeImpact(
      "ProductCatalogEntry.productId",
      "product group entries discarded",
      plan.catalogEntries,
    ),
  ]);

  const sideEffects = [
    sideEffect({
      code: "preserve-planting-source-product",
      label: "plantings retain merged source product provenance",
      description:
        "Live plantings keep the merged product tombstone as their recorded source rather than rewriting history.",
      total: plan.sourcePlantings.length,
      byTargetId: byProduct(plan.sourcePlantings),
    }),
    sideEffect({
      code: "resync-inventory-valuations",
      label: "stock entries re-valued",
      description:
        "Every surviving stock entry re-values at the surviving Product's effective price.",
      total:
        inventoryPlan.rows.length -
        inventoryPlan.absorb.reduce((sum, group) => sum + group.rows.length, 0),
    }),
    sideEffect({
      code: "rebuild-conversion-coverage",
      label: "survivor conversion coverage marked for rebuild",
      description:
        "Moved mappings, carried food identity, and kit composition can change the survivor's conversion graph, so its rebuildable projection is marked stale.",
      total: 1,
    }),
    sideEffect({
      code: "preserve-survivor-image-order",
      label: "survivor image order retained ahead of moved images",
      description:
        "Existing survivor images keep their relative priority so an older merged image cannot silently become the cover.",
      total:
        plan.images.collision.repoint.length > 0 &&
        plan.survivorImageIds.length > 0
          ? plan.survivorImageIds.length
          : 0,
    }),
  ].filter((item) => item.total > 0);

  return { blockers, changes, sideEffects };
};

/** Values shown before a two-product merge. Derived from the mutation's plan. */
export async function previewProductMergeDecisions(
  db: Database,
  input: { keepId: ProductId; mergeId: ProductId },
) {
  assertDistinctMergeTargets("product", input.keepId, [input.mergeId]);
  const keeperHeldFields = await loadKeeperHeldFields(db, input.keepId);
  const plan = await buildProductMergePlan(
    db,
    { keepId: input.keepId, loserIds: [input.mergeId] },
    { allowMissingKeeper: true, keeperHeldFields },
  );
  if (!plan || plan.losers.length !== 1)
    throw createAppError(
      "PRODUCT_NOT_FOUND",
      "Both products must be available to preview a merge",
    );
  const incoming = plan.losers[0]!;
  const categoryAdmission = await withTransaction(db, async (tx) =>
    admitMergedProductCategory(tx, plan),
  );
  const categoryIds = uniq(
    [
      plan.keeper.categoryId,
      incoming.categoryId,
      categoryAdmission.categoryId,
    ].filter((id): id is NonNullable<typeof id> => id != null),
  );
  const ingredientIds = uniq(
    [
      plan.keeper.ingredientId,
      incoming.ingredientId,
      plan.carried.ingredientId,
    ].filter((id): id is NonNullable<typeof id> => id != null),
  );
  const categories = categoryIds.length
    ? await getDb(db)
        .select({ id: productCategory.id, name: productCategory.name })
        .from(productCategory)
        .where(inArray(productCategory.id, categoryIds))
    : [];
  const ingredients = ingredientIds.length
    ? await getDb(db)
        .select({ id: ingredient.id, name: ingredient.name })
        .from(ingredient)
        .where(inArray(ingredient.id, ingredientIds))
    : [];
  const categoryName = new Map(categories.map((row) => [row.id, row.name]));
  const ingredientName = new Map(ingredients.map((row) => [row.id, row.name]));
  const value = (input: string | number | boolean | null | undefined) =>
    input == null || input === "" ? "—" : String(input);
  const fieldValue = (
    row: ProductMergeRow | ProductCarriedValues,
    column: CarriedColumn,
  ) => {
    const field = row[column];
    if (field == null || field === "") return "—";
    if (column === "price" || column === "expectedQuantity")
      return JSON.stringify(field);
    return String(field);
  };
  const category = (id: ProductMergeRow["categoryId"] | undefined) =>
    id ? value(categoryName.get(id)) : "—";
  const list = (values: readonly string[]) =>
    values.length ? values.join(", ") : "—";
  const count = (n: number) => `${n} ${n === 1 ? "image" : "images"}`;
  const decisions: Array<{
    field: string;
    keeper: string;
    incoming: string;
    result: string;
    action: "keep" | "fill" | "combine" | "dedupe";
  }> = [];
  const add = (
    field: string,
    keeper: string,
    incomingValue: string,
    result: string,
    action: (typeof decisions)[number]["action"],
  ) =>
    decisions.push({ field, keeper, incoming: incomingValue, result, action });
  add("Name", plan.keeper.name, incoming.name, plan.keeper.name, "keep");
  for (const [field, column] of [
    ["Brand", "brandId"],
    ["Model", "model"],
    ["Price", "price"],
    ["Notes", "notes"],
    ["Expected quantity", "expectedQuantity"],
    ["Stock tracking", "stockTracked"],
    ["Kind", "kind"],
    ["USDA food identity", "fdc_id"],
    ["Garment type", "garmentType"],
    ["Color family", "colorFamily"],
    ["Secondary color family", "secondaryColorFamily"],
  ] as const) {
    const carried = plan.carriedFields.includes(column);
    add(
      field,
      fieldValue(plan.keeper, column),
      fieldValue(incoming, column),
      fieldValue(carried ? plan.carried : plan.keeper, column),
      column === "notes" && carried && plan.keeper.notes
        ? "combine"
        : carried
          ? "fill"
          : "keep",
    );
  }
  const keeperShade = matchingPhotoShade(plan.keeper);
  const incomingShade = matchingPhotoShade(incoming);
  const resultShade = plan.carried.colorSwatchHex ?? keeperShade;
  add(
    "Photo shade",
    value(keeperShade),
    value(incomingShade),
    value(resultShade),
    resultShade === keeperShade ? "keep" : "fill",
  );
  add(
    "Category",
    category(plan.keeper.categoryId),
    category(incoming.categoryId),
    category(categoryAdmission.categoryId),
    categoryAdmission.categoryId !== plan.keeper.categoryId ? "fill" : "keep",
  );
  const ingredientLabel = (id: ProductMergeRow["ingredientId"] | undefined) =>
    id ? value(ingredientName.get(id)) : "—";
  add(
    "Linked ingredient",
    ingredientLabel(plan.keeper.ingredientId),
    ingredientLabel(incoming.ingredientId),
    ingredientLabel(plan.carried.ingredientId ?? plan.keeper.ingredientId),
    plan.carriedFields.includes("ingredientId") ? "fill" : "keep",
  );
  add(
    "Aliases",
    list(plan.keeper.aliases),
    list([incoming.name, ...incoming.aliases]),
    list(plan.aliases),
    "combine",
  );
  add(
    "Tags",
    list(plan.keeper.tags),
    list(incoming.tags),
    list(plan.tags),
    "combine",
  );
  const keeperImages = plan.survivorImageIds.length;
  const incomingImages = plan.images.rows.length - keeperImages;
  const duplicateImages = plan.images.collision.absorb.flatMap(
    ({ rows }) => rows,
  ).length;
  add(
    "Images",
    count(keeperImages),
    count(incomingImages),
    `${count(keeperImages + incomingImages - duplicateImages)}${duplicateImages ? ` (${duplicateImages} duplicate ${duplicateImages === 1 ? "attachment" : "attachments"} removed)` : ""}`,
    duplicateImages ? "dedupe" : "combine",
  );
  const preview = await previewMergeProductsFromPlan(
    db,
    plan,
    categoryAdmission,
  );
  return {
    decisions,
    blockers: preview.blockers.map((item) => item.label),
  };
}

interface ProductMergeEdgeContext {
  tx: DrizzleTransaction;
  keepId: ProductId;
  plan: ProductMergePlan;
  summary: ProductMergeSummary;
  actor: ActorContext;
  now: Date;
  discardedUnitMappings: string[];
  setDemotedExternalIds: (values: string[]) => void;
}
export const productMergeEdgeHandlers = (context: ProductMergeEdgeContext) => {
  const {
    tx,
    keepId,
    plan,
    summary,
    actor,
    now,
    discardedUnitMappings,
    setDemotedExternalIds,
  } = context;
  const inventoryPlan = plan.inventory,
    componentPlan = plan.components;
  return {
    moveExternalIds: async () => {
      setDemotedExternalIds(
        await foldProductExternalIds(tx, keepId, plan, summary),
      );
    },
    foldInventory: async () => {
      await assertNoUndatedInventoryShelfReminders(
        tx,
        inventoryPlan.absorb.flatMap(({ into, rows }) => [
          into.id,
          ...rows.map((row) => row.id),
        ]),
      );
      if (inventoryPlan.repoint.length > 0) {
        await tx
          .update(inventoryEntry)
          .set({ productId: keepId })
          .where(
            inArray(
              inventoryEntry.id,
              inventoryPlan.repoint.map((row) => row.id),
            ),
          );
        summary.inventoryMoved = inventoryPlan.repoint.length;
      }
      let inventoryMerged = 0;
      for (const { into, rows, amount: to, care } of inventoryPlan.absorb) {
        const absorbedIds = rows.map((row) => row.id);
        const [survivorBefore] = await tx
          .select({
            sourceExpenseId: inventoryEntry.sourceExpenseId,
            sourcePurchaseId: inventoryEntry.sourcePurchaseId,
          })
          .from(inventoryEntry)
          .where(eq(inventoryEntry.id, into.id));
        const removed = await tx
          .update(inventoryEntry)
          .set({ deletedAt: now })
          .where(inArray(inventoryEntry.id, absorbedIds))
          .returning();
        const uniqueSourceExpenses = [
          ...new Set(
            removed
              .map((row) => row.sourceExpenseId)
              .filter((id): id is NonNullable<typeof id> => id !== null),
          ),
        ];
        const uniqueSourcePurchases = [
          ...new Set(
            removed
              .map((row) => row.sourcePurchaseId)
              .filter((id): id is NonNullable<typeof id> => id !== null),
          ),
        ];
        await tx
          .update(inventoryEntry)
          .set({
            ...amountToColumns(to),
            ...(!survivorBefore?.sourceExpenseId &&
            uniqueSourceExpenses.length === 1
              ? { sourceExpenseId: uniqueSourceExpenses[0] }
              : {}),
            ...(!survivorBefore?.sourcePurchaseId &&
            uniqueSourcePurchases.length === 1
              ? { sourcePurchaseId: uniqueSourcePurchases[0] }
              : {}),
          })
          .where(eq(inventoryEntry.id, into.id));
        if (care) await saveInventoryShelfCare(tx, into.id, care);
        // The absorbed rows are soft-deleted, so their links need clearing.
        await tx
          .delete(inventoryTagTask)
          .where(inArray(inventoryTagTask.inventoryEntryId, absorbedIds));
        const entries: AuditEntryInput[] = [
          {
            entityKind: "inventory",
            entityId: into.id,
            action: "update",
            changes: { amount: { from: into.amount, to } },
          },
        ];
        await cascadeRemoval(tx, {
          entity: "inventory",
          ids: absorbedIds,
          audit: { into: entries },
          removed: removed.map((row) => ({ ...row, deletedAt: null })),
        });
        await logAuditEntries(tx, actor, entries);
        inventoryMerged += rows.length;
      }
      summary.inventoryMerged = inventoryMerged;
    },
    moveImages: async () => {
      // Four edges, one shape: re-point what fits, soft-delete the duplicate.
      // An absorbed row here carries no data the survivor's row doesn't already
      // have (the pair IS the row), so there is nothing to fold.
      //
      // Images are the exception, and it is about ORDER rather than data. The
      // cover is whichever row sorts first under
      // `asc(sortOrder), asc(createdAt)`, many rows tie at `sortOrder` 0,
      // and `foldAssociation` re-points without touching it — so a
      // merged-in image that happened to be created earlier silently became the
      // survivor's cover. (A barcode scan hijacked a product's cover exactly this
      // way.) Read the survivor's own rows in their current order first, then
      // renumber survivor-first once the fold has moved everything across.
      const survivorImagesBefore = plan.survivorImageIds.map((id) => ({
        id,
      }));
      summary.imagesMoved = await foldAssociation(tx, {
        column: "productId",
        table: entityAttachment,
        // A retry key was scoped to the loser; it must not become reusable
        // against the survivor (ADR 0006).
        repointValues: (entityId) => ({
          entityId,
          idempotencyKey: null,
        }),
        softDeleteValues: (deletedAt) => ({ deletedAt }),
        rows: plan.images.rows,
        keepId,
        slotKey: (row) => row.imageId,
        now,
        plan: plan.images.collision,
      });
      if (summary.imagesMoved > 0 && survivorImagesBefore.length > 0) {
        const survivorFirst = new Set(
          survivorImagesBefore.map((row) => row.id),
        );
        const afterFold = await tx
          .select({ id: entityAttachment.id })
          .from(entityAttachment)
          .where(
            and(
              eq(entityAttachment.entityId, keepId),
              notDeleted(entityAttachment),
            ),
          )
          .orderBy(
            asc(entityAttachment.sortOrder),
            asc(entityAttachment.createdAt),
          );
        const ordered = [
          ...survivorImagesBefore.map((row) => row.id),
          ...afterFold
            .map((row) => row.id)
            .filter((id) => !survivorFirst.has(id)),
        ];
        for (const [index, id] of ordered.entries()) {
          await tx
            .update(entityAttachment)
            .set({ sortOrder: index })
            .where(eq(entityAttachment.id, id));
        }
      }
    },
    foldProjectUses: async () => {
      summary.projectUsesMoved = await foldAssociation(tx, {
        column: "productId",
        table: entityLink,
        repointValues: (productId) => ({ toEntityId: productId }),
        softDeleteValues: (deletedAt) => ({ deletedAt }),
        rows: plan.projectUses.rows,
        keepId,
        slotKey: (row) => row.projectId,
        now,
        plan: plan.projectUses.collision,
      });
    },
    movePurchaseLinks: async () => {
      const result = await repointLinkEnd(tx, {
        kind: "purchaseProduct",
        end: "to",
        keepId,
        loserIds: plan.loserIds,
        now,
      });
      summary.purchaseLinksMoved = result.moved;
    },
    moveProductArtists: async () => {
      if (plan.loserIds.length === 0) return;
      await repointLinkEnd(tx, {
        kind: "productArtist",
        end: "from",
        keepId,
        loserIds: plan.loserIds,
        now,
      });
    },
    repointExperiences: async () => {
      if (plan.loserIds.length === 0) return;
      // Removed experiences can be restored, so they follow too.
      await tx
        .update(productExperience)
        .set({ productId: keepId, updatedAt: now })
        .where(inArray(productExperience.productId, plan.loserIds));
    },
    repointCorrectionSources: async () => {
      if (plan.loserIds.length === 0) return;
      await tx
        .update(productExperience)
        .set({ previousProductId: keepId, updatedAt: now })
        .where(inArray(productExperience.previousProductId, plan.loserIds));
    },
    moveWishlistItems: async () => {
      if (plan.loserIds.length === 0) return;
      const survivorRows = await tx
        .select({
          id: wishlistItem.id,
          ledgerPartyId: wishlistItem.ledgerPartyId,
          note: wishlistItem.note,
          tags: wishlistItem.tags,
        })
        .from(wishlistItem)
        .where(
          and(eq(wishlistItem.productId, keepId), notDeleted(wishlistItem)),
        );
      const survivorByParty = new Map(
        survivorRows.map((row) => [row.ledgerPartyId, row]),
      );
      const loserRows = await tx
        .select({
          id: wishlistItem.id,
          ledgerPartyId: wishlistItem.ledgerPartyId,
          note: wishlistItem.note,
          tags: wishlistItem.tags,
        })
        .from(wishlistItem)
        .where(
          and(
            inArray(wishlistItem.productId, plan.loserIds),
            notDeleted(wishlistItem),
          ),
        );
      for (const row of loserRows) {
        const existing = survivorByParty.get(row.ledgerPartyId);
        if (existing) {
          const mergedNote = existing.note ?? row.note;
          const seen = new Set(existing.tags.map((t) => t.toLowerCase()));
          const mergedTags = [...existing.tags];
          for (const tag of row.tags) {
            const key = tag.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              mergedTags.push(tag);
            }
          }
          const noteChanged = mergedNote !== existing.note;
          const tagsChanged = mergedTags.length !== existing.tags.length;
          if (noteChanged || tagsChanged) {
            await tx
              .update(wishlistItem)
              .set({
                ...(noteChanged ? { note: mergedNote } : {}),
                ...(tagsChanged ? { tags: mergedTags } : {}),
                updatedAt: now,
              })
              .where(eq(wishlistItem.id, existing.id));
            existing.note = mergedNote;
            existing.tags = mergedTags;
          }
          await tx
            .update(wishlistItem)
            .set({ deletedAt: now, updatedAt: now })
            .where(eq(wishlistItem.id, row.id));
        } else {
          await tx
            .update(wishlistItem)
            .set({ productId: keepId, updatedAt: now })
            .where(eq(wishlistItem.id, row.id));
          survivorByParty.set(row.ledgerPartyId, {
            id: row.id,
            ledgerPartyId: row.ledgerPartyId,
            note: row.note,
            tags: row.tags,
          });
        }
      }
    },
    moveKitComponents: async () => {
      if (componentPlan.kit.repoint.length > 0) {
        await assertLiveLinkEndpoints(tx, "productComponent", [
          keepId,
          ...componentPlan.kit.repoint.map((row) => row.componentProductId),
        ]);
        await tx
          .update(entityLink)
          .set({ fromEntityId: keepId })
          .where(
            inArray(
              entityLink.id,
              componentPlan.kit.repoint.map((row) => row.id),
            ),
          );
        summary.componentsMoved = componentPlan.kit.repoint.length;
      }
      if (componentPlan.kit.dedupe.length > 0) {
        await tx
          .update(entityLink)
          .set({ deletedAt: now })
          .where(
            inArray(
              entityLink.id,
              componentPlan.kit.dedupe.map((row) => row.id),
            ),
          );
        summary.componentsDeduped = componentPlan.kit.dedupe.length;
      }
    },
    moveComponentMemberships: async () => {
      if (componentPlan.part.repoint.length > 0) {
        await assertLiveLinkEndpoints(tx, "productComponent", [
          keepId,
          ...componentPlan.part.repoint.map((row) => row.parentProductId),
        ]);
        await tx
          .update(entityLink)
          .set({ toEntityId: keepId })
          .where(
            inArray(
              entityLink.id,
              componentPlan.part.repoint.map((row) => row.id),
            ),
          );
        summary.kitLinksMoved = componentPlan.part.repoint.length;
      }
      let kitLinksSummed = 0;
      for (const { into, rows } of componentPlan.part.absorb) {
        // Summed per GROUP, not per row — one kit can list three parts that all
        // merge into the survivor, and per-row updates would each read the
        // unmutated `into.quantity` and overwrite rather than accumulate.
        await tx
          .update(entityLink)
          .set({
            quantity: into.quantity + sumBy(rows, (row) => row.quantity),
          })
          .where(eq(entityLink.id, into.id));
        await tx
          .update(entityLink)
          .set({ deletedAt: now })
          .where(
            inArray(
              entityLink.id,
              rows.map((row) => row.id),
            ),
          );
        kitLinksSummed += rows.length;
      }
      summary.kitLinksSummed = kitLinksSummed;
    },
    foldUnitMappings: async () => {
      const unitMappingPlan = plan.unitMappings;

      if (unitMappingPlan.repoint.length > 0) {
        await tx
          .update(productUnitMappings)
          .set({ productId: keepId })
          .where(
            inArray(
              productUnitMappings.id,
              unitMappingPlan.repoint.map((row) => row.id),
            ),
          );
        summary.unitMappingsMoved = unitMappingPlan.repoint.length;
      }
      if (unitMappingPlan.absorbed.length > 0) {
        await tx
          .update(productUnitMappings)
          .set({ deletedAt: now })
          .where(
            inArray(
              productUnitMappings.id,
              unitMappingPlan.absorbed.map(({ row }) => row.id),
            ),
          );
        for (const { row, into, redundant } of unitMappingPlan.absorbed) {
          if (redundant) {
            summary.unitMappingsDeduped += 1;
            continue;
          }
          summary.unitMappingsDiscarded.push({
            from: row.a.unit,
            to: row.b.unit,
            keptRatio: ratioPerUnit(into, row.a.unit),
            discardedRatio: ratioPerUnit(row, row.a.unit),
            source: row.source,
          });
          discardedUnitMappings.push(
            `${row.a.value} ${row.a.unit} = ${row.b.value} ${row.b.unit} (dropped; ${into.a.value} ${into.a.unit} = ${into.b.value} ${into.b.unit} stays)`,
          );
        }
      }
    },
    moveExpenses: async () => {
      const movedExpenses = await updatePurchaseEventWhere(
        tx,
        "expense",
        { productId: keepId },
        and(inArray(expense.productId, plan.loserIds), notDeleted(expense)),
        actor,
      );
      summary.expensesMoved = movedExpenses.length;
    },
    discardConversionCoverage: async () => {
      if (plan.conversionCoverage.length > 0) {
        await tx.delete(productConversionCoverage).where(
          inArray(
            productConversionCoverage.productId,
            plan.conversionCoverage.map((row) =>
              parseEntityId("product", row.id),
            ),
          ),
        );
      }
    },
    discardCatalogEntry: async () => {
      // Even without entries: the keeper inherits the losers' corrections.
      await discardMergedCatalogEntries(tx, keepId, plan.loserIds);
    },
  };
};
