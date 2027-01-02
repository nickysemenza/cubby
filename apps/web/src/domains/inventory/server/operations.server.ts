import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import {
  type EntityId,
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  inventoryBulkAddPayload,
  inventoryBulkDiscardPayload,
  inventoryFindDuplicatesInput,
  inventoryDuplicateUniqueProductOut,
  inventoryLocationSnapshotInput,
  inventoryReceivingStockOut,
  moveInventoryEntriesPayload,
  reconcileSessionPayload,
  type InventoryReceiveExpenseInput,
} from "@cubby/schemas/inventory";
import {
  type InventoryOwnershipSelection,
  setInventoryOwnershipInput,
} from "@cubby/schemas/inventory-ownership";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import { scanProductOut, scanStrayOut } from "@cubby/schemas/scan";
import { groupBy, uniq } from "es-toolkit";
import { match } from "ts-pattern";
import type { z } from "zod";

import { recomputeRecipesForPriceAffectedProducts } from "~/domains/expense/server/repo/price-affected-recipes";
import { inventoryContract } from "~/domains/inventory/inventory.contract";
import {
  addInventoryEntries,
  getInventoryLocationSnapshotToken,
  moveInventoryEntries,
  reconcileLocationSession,
} from "~/domains/inventory/server/repo/bulk";
import { getInventoryByLocationIds } from "~/domains/inventory/server/repo/crud";
import {
  inventoryInsights,
  inventoryLocationCategoryMatrix,
} from "~/domains/inventory/server/repo/insights";
import { readInventoryShelf } from "~/domains/inventory/server/repo/inventory-shelf-read";
import {
  editInventoryShelf,
  undoInventoryShelf,
} from "~/domains/inventory/server/repo/inventory-shelf-write";
import {
  setInventoryOwnership,
  confirmInventoryOwnership,
} from "~/domains/inventory/server/repo/ownership-mutations";
import {
  readProductOwnerPlan,
  setProductOwner,
  undoProductOwner,
} from "~/domains/inventory/server/repo/product-owner";
import { receiveExpenseInventory } from "~/domains/inventory/server/repo/receive";
import { getStockElsewhere } from "~/domains/inventory/server/repo/scan";
import { getReceivingContext } from "~/domains/inventory/server/service/receiving-context.service";
import {
  resolveScanStrays as resolveScanStraysService,
  scanAtLocation as scanAtLocationService,
} from "~/domains/inventory/server/service/scan-into-location.service";
import {
  type ScanStray,
  strayFromStock,
} from "~/domains/inventory/server/service/scan-plan";
import { findDuplicateUniqueProducts } from "~/domains/product/server/repo/analytics";
import { discardFromInventoryEntries } from "~/domains/product/server/repo/discard";
import { setVendorAccountOwnerDefault } from "~/domains/vendor-account/server/repo/vendor-account";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import type { RecipeCostingPort } from "~/server/entity-kernel/ports";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import {
  bindShortcodeResolver,
  lookupShortcodes,
  resolveLiveShortcodes,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

type InventoryMutationContext = { db: Database; actorContext: ActorContext };
const inventoryMutation =
  <Input, Resolved, Result extends { items: { id: string }[] }>(
    resolve: (db: Database, input: Input) => Promise<Resolved>,
    write: (
      db: Database,
      actorContext: ActorContext,
      input: Input,
      resolved: Resolved,
    ) => Promise<Result>,
  ) =>
  async (db: Database, actorContext: ActorContext, input: Input) => {
    const resolved = await resolve(db, input);
    const written = await withTransactionDatabase(db, async (tx) => {
      const result = await write(tx, actorContext, input, resolved);
      await recordChange(tx, { kind: "source", categories: ["inventory"] });
      return result;
    });
    return { ...written, sideEffects: EMPTY_MUTATION_SIDE_EFFECTS };
  };

const locationShortcodes = bindShortcodeResolver("location");
const inventoryShortcodes = bindShortcodeResolver("inventory");
const ledgerPartyShortcodes = bindShortcodeResolver("ledgerParty");

const resolveOwnership = async (
  db: Database,
  ownership: InventoryOwnershipSelection | undefined,
) => {
  if (!ownership) return undefined;
  return {
    ownershipMode: ownership.mode,
    ownerLedgerPartyId:
      ownership.mode === "explicit" && ownership.ownerId
        ? await ledgerPartyShortcodes.one(db, ownership.ownerId)
        : null,
  };
};

const inventoryCodesForIds = async (
  db: Database,
  ids: EntityId<"inventory">[],
) => {
  const codes = await lookupShortcodes(
    db,
    ids.map((id) => parseEntityRef("inventory", id)),
  );
  return ids.map((id) =>
    parseShortcodeFor(
      "inventory",
      codes.get(entityRefKey("inventory", id)) ?? "",
    ),
  );
};

const entityNotFoundMeta = {
  inventory: { code: "INVENTORY_NOT_FOUND", label: "Inventory entry" },
  location: { code: "LOCATION_NOT_FOUND", label: "Location" },
  product: { code: "PRODUCT_NOT_FOUND", label: "Product" },
} as const;

async function resolveEntityIds<
  T extends string,
  E extends keyof typeof entityNotFoundMeta,
>(db: Database, shortcodes: T[], entity: E): Promise<Map<T, EntityId<E>>> {
  const resolved = await resolveLiveShortcodes(db, shortcodes, entity);
  const missing = uniq(
    shortcodes.filter((shortcode) => !resolved.has(shortcode)),
  );
  if (missing.length > 0) {
    const { code, label } = entityNotFoundMeta[entity];
    throw createAppError(code, `${label}(s) not found: ${missing.join(", ")}`);
  }
  const ids = new Map<T, EntityId<E>>();
  for (const shortcode of shortcodes) {
    const id = resolved.get(shortcode);
    if (id !== undefined) ids.set(shortcode, id);
  }
  return ids;
}

/**
 * Additive: only creates or sums into the rows its own items name, and never
 * touches anything else at the location.
 */
export const bulkAddInventoryWorkflow = inventoryMutation(
  async (db: Database, input: z.output<typeof inventoryBulkAddPayload>) => {
    const [resolvedProducts, resolvedLocations, resolvedOwnership] =
      await Promise.all([
        resolveEntityIds(
          db,
          input.items.map((item) => item.productId),
          "product",
        ),
        resolveEntityIds(db, [input.locationId], "location"),
        Promise.all(
          input.items.map((item) => resolveOwnership(db, item.ownership)),
        ),
      ]);
    return { resolvedProducts, resolvedLocations, resolvedOwnership };
  },
  async (
    db,
    actorContext,
    input,
    { resolvedProducts, resolvedLocations, resolvedOwnership },
  ) => {
    const { items, createdCount, mergedCount } = await addInventoryEntries(
      db,
      {
        locationId: parseEntityId(
          "location",
          resolvedLocations.get(input.locationId)!,
        ),
        items: input.items.map((item, index) => ({
          productId: parseEntityId(
            "product",
            resolvedProducts.get(item.productId) ?? "",
          ),
          amount: item.amount,
          placement: item.placement,
          ownership: resolvedOwnership[index],
        })),
      },
      actorContext,
    );

    return { items, createdCount, mergedCount };
  },
);

/**
 * Write off units from a selection of shelf rows.
 *
 * The inventory-side counterpart to `discardProductWorkflow`: that one starts
 * from a product and has to ask which shelf, this one starts from the shelf
 * rows themselves. One transaction, N ledger lines — the same shape as
 * {@link bulkAddInventoryWorkflow}, and for the same reason: a loop of
 * per-row requests gives no cross-row atomicity, which is acceptable for a
 * reversible flag and not for ledger rows.
 */
type DiscardContext = InventoryMutationContext & {
  services: { recipeCosting: RecipeCostingPort };
};
export async function bulkDiscardInventoryWorkflow(
  context: DiscardContext,
  input: z.output<typeof inventoryBulkDiscardPayload>,
) {
  const resolvedEntries = await resolveEntityIds(
    context.db,
    input.items.map((item) => item.inventoryEntryId),
    "inventory",
  );
  const result = await withTransactionDatabase(context.db, async (db) => {
    const discarded = await discardFromInventoryEntries(
      db,
      {
        items: input.items.map((item) => ({
          inventoryEntryId: parseEntityId(
            "inventory",
            resolvedEntries.get(item.inventoryEntryId)!,
          ),
          quantity: item.quantity,
        })),
        date: input.date,
        reason: input.reason,
      },
      context.actorContext,
    );
    await recordChange(db, {
      kind: "source",
      categories: ["expense", "inventory"],
    });
    return discarded;
  });
  await recomputeRecipesForPriceAffectedProducts(
    context.db,
    context.services.recipeCosting,
    result.priceAffectedProductIds,
    "inventory.bulkDiscard",
  );
  return {
    items: result.items.map((line) => ({
      inventoryEntryId: parseShortcodeFor(
        "inventory",
        line.inventory?.entryShortcode ?? "",
      ),
      productId: line.productShortcode,
      expenseId: parseShortcodeFor("expense", line.expenseShortcode),
      storedQuantity: line.storedQuantity,
      removed: line.inventory?.removed ?? false,
      remainingValue: line.inventory?.remainingValue ?? null,
    })),
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  };
}

export const moveInventoryEntriesWorkflow = inventoryMutation(
  async (db: Database, input: z.output<typeof moveInventoryEntriesPayload>) => {
    const [resolvedLocations, resolvedInventories] = await Promise.all([
      resolveEntityIds(
        db,
        input.items.map((item) => item.targetLocationId),
        "location",
      ),
      resolveEntityIds(
        db,
        input.items.map((item) => item.inventoryEntryId),
        "inventory",
      ),
    ]);

    return { resolvedLocations, resolvedInventories };
  },
  async (
    db,
    actorContext,
    input,
    { resolvedLocations, resolvedInventories },
  ) => {
    const items = await moveInventoryEntries(
      db,
      {
        items: input.items.map((item) => ({
          inventoryEntryId: parseEntityId(
            "inventory",
            resolvedInventories.get(item.inventoryEntryId)!,
          ),
          targetLocationId: parseEntityId(
            "location",
            resolvedLocations.get(item.targetLocationId)!,
          ),
          quantity: item.quantity,
        })),
      },
      actorContext,
    );
    return { items };
  },
);

async function reconcileSessionWorkflow(
  context: InventoryMutationContext,
  input: z.output<typeof reconcileSessionPayload>,
) {
  const inventoryCodes = [
    ...input.expectedInventoryEntryIds,
    ...input.resolutions.map((resolution) => resolution.inventoryEntryId),
  ];
  const locationCodes = [
    input.locationId,
    ...input.resolutions.flatMap((resolution) =>
      resolution.kind === "relocate" ? [resolution.targetLocationId] : [],
    ),
  ];
  const [resolvedInventories, resolvedLocations] = await Promise.all([
    resolveEntityIds(context.db, inventoryCodes, "inventory"),
    resolveEntityIds(context.db, locationCodes, "location"),
  ]);
  const resolvedInput = {
    ...input,
    locationId: parseEntityId(
      "location",
      resolvedLocations.get(input.locationId)!,
    ),
    expectedInventoryEntryIds: input.expectedInventoryEntryIds.map((id) =>
      parseEntityId("inventory", resolvedInventories.get(id)!),
    ),
    resolutions: input.resolutions.map((resolution) => {
      const inventoryEntryId = parseEntityId(
        "inventory",
        resolvedInventories.get(resolution.inventoryEntryId)!,
      );
      return match(resolution)
        .with({ kind: "verify" }, () => ({
          kind: "verify" as const,
          inventoryEntryId,
        }))
        .with({ kind: "adjust" }, (r) => ({
          kind: "adjust" as const,
          inventoryEntryId,
          amount: r.amount,
        }))
        .with({ kind: "remove" }, () => ({
          kind: "remove" as const,
          inventoryEntryId,
        }))
        .with({ kind: "relocate" }, (r) => ({
          kind: "relocate" as const,
          inventoryEntryId,
          targetLocationId: parseEntityId(
            "location",
            resolvedLocations.get(r.targetLocationId)!,
          ),
        }))
        .exhaustive();
    }),
  };
  const result = await withTransactionDatabase(
    context.db,
    async (transactionDb) => {
      const reconciled = await reconcileLocationSession(
        transactionDb,
        resolvedInput,
        context.actorContext,
      );
      if (reconciled.recomputeNeeded)
        await recordChange(transactionDb, {
          kind: "source",
          categories: ["inventory"],
        });
      return reconciled;
    },
  );
  return {
    items: result.items,
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  };
}

async function findInventoryDuplicates(
  db: Database,
  input: z.output<typeof inventoryFindDuplicatesInput>,
) {
  const excludeLocationId = input.excludeLocationId
    ? await locationShortcodes.one(db, input.excludeLocationId)
    : undefined;
  const duplicates = await findDuplicateUniqueProducts(db, {
    excludeLocationId,
  });
  return publicFieldEnvelopeRows({
    db,
    entity: "product",
    schema: inventoryDuplicateUniqueProductOut,
    rows: duplicates.map((product) => ({
      id: parseShortcodeFor("product", product.shortcode),
      name: product.name,
      brandName: product.brandName,
      expectedQuantity: product.expectedQuantity,
      locations: product.inventoryEntry.map((entry) => ({
        id: parseShortcodeFor("location", entry.location.shortcode),
        name: entry.location.name,
      })),
    })),
  });
}

const publicStrays = (db: Database, strays: readonly ScanStray[]) =>
  publicFieldEnvelopeRows({
    db,
    entity: "inventory",
    schema: scanStrayOut,
    rows: strays.map((row) => ({ ...row, id: row.entryId })),
  });

async function getInventoryLocationSnapshot(
  db: Database,
  input: z.output<typeof inventoryLocationSnapshotInput>,
) {
  const locationId = await locationShortcodes.one(db, input.locationId);
  // Token first: a write after this read makes the token stale and the
  // eventual destructive reconcile refuse; reversing the reads could hand a
  // caller a current token for rows absent from its visible snapshot.
  const snapshotToken = await getInventoryLocationSnapshotToken(
    db,
    locationId,
    input.placement,
  );
  const items = await getInventoryByLocationIds(db, [locationId], {
    placement: input.placement,
  });
  if (input.placement !== "stock") return { items, snapshotToken };
  const rows = await getStockElsewhere(db, locationId);
  const strays = await publicStrays(db, rows.map(strayFromStock));
  const productByEntry = new Map(rows.map((row) => [row.id, row.productId]));
  const byProduct = groupBy(strays, (stray) =>
    productByEntry.get(stray.entryId)!,
  );
  const elsewhere = uniq(rows.map((row) => row.productId)).map((productId) => ({
    productId,
    strays: byProduct[productId] ?? [],
  }));
  return { items, snapshotToken, elsewhere };
}

async function runOwnershipMutation(
  context: InventoryMutationContext,
  inventoryEntryId: z.output<
    typeof setInventoryOwnershipInput
  >["inventoryEntryId"],
  mutate: (
    db: Database,
    id: EntityId<"inventory">,
  ) => Promise<EntityId<"inventory">[]>,
) {
  return withTransactionDatabase(context.db, async (db) => {
    const id = await inventoryShortcodes.one(db, inventoryEntryId);
    const ids = await mutate(db, id);
    await recordChange(db, { kind: "source", categories: ["inventory"] });
    return { entries: await inventoryCodesForIds(db, ids) };
  });
}

const readPublicInventoryItems = async <
  Row extends Parameters<
    typeof readPublicEntityRows<"inventory", "detail">
  >[0]["rows"][number],
  Result extends { items: Row[] },
>(
  db: Database,
  result: Result,
) => ({
  ...result,
  items: await readPublicEntityRows({
    db,
    entity: "inventory",
    projection: "detail",
    rows: result.items,
  }),
});

export async function receiveExpenseInventoryWorkflow(
  db: Database,
  actor: ActorContext,
  input: InventoryReceiveExpenseInput,
) {
  return withTransactionDatabase(db, async (transactionDb) => {
    const received = await receiveExpenseInventory(transactionDb, input, actor);
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["inventory"],
    });
    return { ...received, sideEffects: EMPTY_MUTATION_SIDE_EFFECTS };
  });
}

import { readWardrobeOutfits } from "./operations/wardrobe-outfits";
import {
  previewWardrobeStyle,
  styleWardrobe,
} from "./operations/wardrobe-style";
import {
  readWardrobe,
  readWardrobeFitComparison,
  readWardrobeFits,
  readWardrobeInsights,
  readWardrobeLooks,
} from "./repo/wardrobe-read";
import {
  deleteWardrobeLook,
  logWardrobeProductUse,
  saveWardrobeLook,
  setWardrobeProductFit,
  undoWardrobe,
} from "./repo/wardrobe-write";

export const inventoryHandlers = implementOperationDomain(inventoryContract, {
  wardrobe: (context, input) =>
    readWardrobe(context.db, context.actorContext, input),
  wardrobeFits: (context, input) =>
    readWardrobeFits(context.db, context.actorContext, input),
  setProductFit: (context, input) =>
    setWardrobeProductFit(context.db, context.actorContext, input),
  wardrobeFitComparison: (context, input) =>
    readWardrobeFitComparison(context.db, context.actorContext, input),
  logProductUse: (context, input) =>
    logWardrobeProductUse(context.db, context.actorContext, input),
  undoWardrobe: (context, input) =>
    undoWardrobe(context.db, context.actorContext, input),
  wardrobeLooks: (context, input) =>
    readWardrobeLooks(context.db, context.actorContext, input),
  saveWardrobeLook: (context, input) =>
    saveWardrobeLook(context.db, context.actorContext, input),
  deleteWardrobeLook: (context, input) =>
    deleteWardrobeLook(context.db, context.actorContext, input),
  wardrobeInsights: (context, input) =>
    readWardrobeInsights(context.db, context.actorContext, input),
  wardrobeOutfits: (context, input) =>
    readWardrobeOutfits(context.db, context.actorContext, input),
  wardrobeStylePreview: (context, input) =>
    previewWardrobeStyle(context.db, context.actorContext, input),
  styleWardrobe: (context, input) =>
    styleWardrobe(context.db, context.actorContext, input),
  inventoryShelf: (context, input) =>
    readInventoryShelf(context.db, context.actorContext, input),
  editInventoryShelf: (context, input) =>
    editInventoryShelf(context.db, context.actorContext, input),
  undoInventoryShelf: (context, input) =>
    undoInventoryShelf(context.db, context.actorContext, input),
  receiveExpense: async (context, input) => {
    const result = await receiveExpenseInventoryWorkflow(
      context.db,
      context.actorContext,
      input,
    );
    const [item] = await readPublicEntityRows({
      db: context.db,
      entity: "inventory",
      projection: "detail",
      rows: [result.item],
    });
    if (!item) throw new Error("Received inventory result is missing");
    return { ...result, item };
  },
  receivingContext: async (context, input) => {
    const result = await getReceivingContext(context.db, input);
    const stock = await publicFieldEnvelopeRows({
      db: context.db,
      entity: "inventory",
      schema: inventoryReceivingStockOut,
      rows: result.stock,
    });
    return { ...result, stock };
  },
  bulkAdd: async (context, input) =>
    readPublicInventoryItems(
      context.db,
      await bulkAddInventoryWorkflow(context.db, context.actorContext, input),
    ),
  bulkDiscard: (context, input) => bulkDiscardInventoryWorkflow(context, input),
  moveEntries: async (context, input) =>
    readPublicInventoryItems(
      context.db,
      await moveInventoryEntriesWorkflow(
        context.db,
        context.actorContext,
        input,
      ),
    ),
  reconcileSession: async (context, input) =>
    readPublicInventoryItems(
      context.db,
      await reconcileSessionWorkflow(
        { db: context.db, actorContext: context.actorContext },
        input,
      ),
    ),
  scanAtLocation: async (context, input) => {
    const result = await scanAtLocationService(
      context.db,
      context.usdaClient,
      context.upcLookupClient,
      input,
      context.actorContext,
    );
    const [products, strays] = await Promise.all([
      publicFieldEnvelopeRows({
        db: context.db,
        entity: "product",
        schema: scanProductOut,
        rows: [result.product],
      }),
      publicStrays(context.db, result.strays),
    ]);
    const product = products[0];
    if (!product) throw new Error("Scan result produced no public Product");
    return { ...result, product, strays };
  },
  resolveScanStrays: (context, input) =>
    resolveScanStraysService(context.db, input, context.actorContext),
  findDuplicates: (context, input) =>
    findInventoryDuplicates(context.db, input),
  insights: (context) => inventoryInsights(context.db),
  locationCategoryMatrix: (context) =>
    inventoryLocationCategoryMatrix(context.db),
  locationSnapshot: async (context, input) =>
    readPublicInventoryItems(
      context.db,
      await getInventoryLocationSnapshot(context.db, input),
    ),
  productOwnerPlan: async (context, input) =>
    readProductOwnerPlan(
      context.db,
      await resolveOrThrow(context.db, "product", input.productId),
    ),
  setProductOwner: async (context, input) =>
    setProductOwner(
      context.db,
      await resolveOrThrow(context.db, "product", input.productId),
      input,
      context.actorContext,
    ),
  undoProductOwner: async (context, input) =>
    undoProductOwner(
      context.db,
      await resolveOrThrow(context.db, "product", input.productId),
      input,
      context.actorContext,
    ),
  setVendorAccountOwnerDefault: async (context, input) =>
    setVendorAccountOwnerDefault(context.db, input, context.actorContext),
  setOwnership: (context, input) =>
    runOwnershipMutation(context, input.inventoryEntryId, (db, id) =>
      setInventoryOwnership(
        db,
        id,
        input.ownership,
        input.quantity,
        context.actorContext,
      ),
    ),
  confirmOwnership: (context, input) =>
    runOwnershipMutation(context, input.inventoryEntryId, (db, id) =>
      confirmInventoryOwnership(
        db,
        id,
        input.evidenceFingerprint,
        input.quantity,
        context.actorContext,
      ),
    ),
});
