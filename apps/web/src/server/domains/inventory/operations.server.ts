import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import {
  type EntityId,
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  bulkMovePayload,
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
  confirmInventoryOwnershipInput,
  type InventoryOwnershipSelection,
  setInventoryOwnershipInput,
} from "@cubby/schemas/inventory-ownership";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import { scanProductOut, scanStrayOut } from "@cubby/schemas/scan";
import { uniq } from "es-toolkit";
import { match } from "ts-pattern";
import type { z } from "zod";

import { inventoryContract } from "~/contracts/inventory.contract";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { recomputeRecipesForPriceAffectedProducts } from "~/server/domains/expense/repo/price-affected-recipes";
import {
  addInventoryEntries,
  bulkMoveInventoryEntries,
  getInventoryLocationSnapshotToken,
  moveInventoryEntries,
  reconcileLocationSession,
} from "~/server/domains/inventory/repo/bulk";
import { getInventoryByLocationIds } from "~/server/domains/inventory/repo/crud";
import {
  setInventoryOwnership,
  confirmInventoryOwnership,
} from "~/server/domains/inventory/repo/ownership-mutations";
import { receiveExpenseInventory } from "~/server/domains/inventory/repo/receive";
import { getReceivingContext } from "~/server/domains/inventory/service/receiving-context.service";
import {
  resolveScanStrays as resolveScanStraysService,
  scanAtLocation as scanAtLocationService,
} from "~/server/domains/inventory/service/scan-into-location.service";
import { findDuplicateUniqueProducts } from "~/server/domains/product/repo/analytics";
import { discardFromInventoryEntries } from "~/server/domains/product/repo/discard";
import type { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import {
  bindShortcodeResolver,
  lookupShortcodes,
  resolveLiveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { workflow } from "~/server/workflows/runtime/builder";
import { bindWorkflow } from "~/server/workflows/runtime/operation";

type InventoryMutationContext = { db: Database; actorContext: ActorContext };
const inventoryMutation = <
  Input,
  Resolved,
  Result extends { items: { id: string }[] },
>(
  name: string,
  resolve: (db: Database, input: Input) => Promise<Resolved>,
  write: (
    db: Database,
    actorContext: ActorContext,
    input: Input,
    resolved: Resolved,
  ) => Promise<Result>,
) => {
  const bound = bindWorkflow(
    workflow<InventoryMutationContext, Input>(name)
      .call("resolved", async ({ context }, { input }) =>
        resolve(context.db, input),
      )
      .commit("written", async ({ context }, { input, resolved }) =>
        withTransactionDatabase(context.db, async (db) => {
          const written = await write(
            db,
            context.actorContext,
            input,
            resolved,
          );
          await recordChange(db, { kind: "source", categories: ["inventory"] });
          return written;
        }),
      )
      .output(({ written }) => ({
        ...written,
        sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      })),
  );
  return (db: Database, actorContext: ActorContext, input: Input) =>
    bound({ db, actorContext }, input);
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

async function resolveEntityIds<
  T extends string,
  E extends "inventory" | "location",
>(db: Database, shortcodes: T[], entity: E): Promise<Map<T, EntityId<E>>> {
  const resolved = await resolveLiveShortcodes(db, shortcodes, entity);
  const missing = uniq(
    shortcodes.filter((shortcode) => !resolved.has(shortcode)),
  );
  if (missing.length > 0) {
    throw createAppError(
      entity === "inventory" ? "INVENTORY_NOT_FOUND" : "LOCATION_NOT_FOUND",
      `${entity === "inventory" ? "Inventory entry" : "Location"}(s) not found: ${missing.join(", ")}`,
    );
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
  "inventory.bulkAdd",
  async (db: Database, input: z.output<typeof inventoryBulkAddPayload>) => {
    const productShortcodes = uniq(input.items.map((item) => item.productId));
    const resolvedProducts = await resolveLiveShortcodes(
      db,
      productShortcodes,
      "product",
    );
    const missing = productShortcodes.filter(
      (shortcode) => !resolvedProducts.has(shortcode),
    );
    if (missing.length > 0) {
      throw createAppError(
        "PRODUCT_NOT_FOUND",
        `Product(s) not found: ${missing.join(", ")}`,
      );
    }
    const resolvedLocations = await resolveEntityIds(
      db,
      [input.locationId],
      "location",
    );

    const resolvedOwnership = await Promise.all(
      input.items.map((item) => resolveOwnership(db, item.ownership)),
    );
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
  services: { recipeCosting: RecipeCostingService };
};
export const bulkDiscardInventoryWorkflow = bindWorkflow(
  workflow<DiscardContext, z.output<typeof inventoryBulkDiscardPayload>>(
    "inventory.bulkDiscard",
  )
    .call("resolvedEntries", async ({ context }, { input }) => {
      const resolvedEntries = await resolveEntityIds(
        context.db,
        input.items.map((item) => item.inventoryEntryId),
        "inventory",
      );

      return resolvedEntries;
    })
    .commit("result", async ({ context }, { input, resolvedEntries }) => {
      return withTransactionDatabase(context.db, async (db) => {
        const result = await discardFromInventoryEntries(
          db,
          {
            items: input.items.map((item) => ({
              inventoryEntryId: parseEntityId(
                "inventory",
                resolvedEntries.get(item.inventoryEntryId)!,
              ),
              quantity: item.quantity,
            })),
            trade: input.trade,
            date: input.date,
            reason: input.reason,
          },
          context.actorContext,
        );
        await recordChange(db, {
          kind: "source",
          categories: ["expense", "inventory"],
        });
        return result;
      });
    })
    .effect("sideEffectsRun", async ({ context }, { result }) => {
      await recomputeRecipesForPriceAffectedProducts(
        context.db,
        context.services.recipeCosting,
        result.priceAffectedProductIds,
        "inventory.bulkDiscard",
      );
    })
    .output(({ result }) => ({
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
    })),
);

export const bulkMoveInventoryWorkflow = inventoryMutation(
  "inventory.bulkMove",
  async (db: Database, input: z.output<typeof bulkMovePayload>) => {
    const [resolvedLocations, resolvedInventories] = await Promise.all([
      resolveEntityIds(
        db,
        [input.sourceLocationId, input.targetLocationId],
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
    const items = await bulkMoveInventoryEntries(
      db,
      {
        sourceLocationId: parseEntityId(
          "location",
          resolvedLocations.get(input.sourceLocationId)!,
        ),
        targetLocationId: parseEntityId(
          "location",
          resolvedLocations.get(input.targetLocationId)!,
        ),
        items: input.items.map((item) => ({
          ...item,
          inventoryEntryId: parseEntityId(
            "inventory",
            resolvedInventories.get(item.inventoryEntryId)!,
          ),
        })),
      },
      actorContext,
    );
    return { items };
  },
);

export const moveInventoryEntriesWorkflow = inventoryMutation(
  "inventory.moveEntries",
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

const reconcileSessionWorkflow = bindWorkflow(
  workflow<InventoryMutationContext, z.output<typeof reconcileSessionPayload>>(
    "inventory.reconcileSession",
  )
    .call("resolvedInput", async ({ context: { db } }, { input }) => {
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
        resolveEntityIds(db, inventoryCodes, "inventory"),
        resolveEntityIds(db, locationCodes, "location"),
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
        snapshotToken: input.snapshotToken,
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
      return resolvedInput;
    })
    .commit(
      "result",
      async ({ context: { db, actorContext } }, { resolvedInput }) => {
        return withTransactionDatabase(db, async (transactionDb) => {
          const result = await reconcileLocationSession(
            transactionDb,
            resolvedInput,
            actorContext,
          );
          if (result.recomputeNeeded)
            await recordChange(transactionDb, {
              kind: "source",
              categories: ["inventory"],
            });
          return result;
        });
      },
    )
    .output(({ result: { items } }) => ({
      items,
      sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
    })),
);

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
  return { items, snapshotToken };
}

async function setOwnership(
  context: InventoryMutationContext,
  input: z.output<typeof setInventoryOwnershipInput>,
) {
  return withTransactionDatabase(context.db, async (db) => {
    const id = await inventoryShortcodes.one(db, input.inventoryEntryId);
    const ids = await setInventoryOwnership(
      db,
      id,
      input.ownership,
      input.quantity,
      context.actorContext,
    );
    await recordChange(db, { kind: "source", categories: ["inventory"] });
    return { entries: await inventoryCodesForIds(db, ids) };
  });
}

async function confirmOwnership(
  context: InventoryMutationContext,
  input: z.output<typeof confirmInventoryOwnershipInput>,
) {
  return withTransactionDatabase(context.db, async (db) => {
    const id = await inventoryShortcodes.one(db, input.inventoryEntryId);
    const ids = await confirmInventoryOwnership(
      db,
      id,
      input.evidenceFingerprint,
      input.quantity,
      context.actorContext,
    );
    await recordChange(db, { kind: "source", categories: ["inventory"] });
    return { entries: await inventoryCodesForIds(db, ids) };
  });
}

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

export const inventoryHandlers = implementOperationDomain(inventoryContract, {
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
  bulkAdd: async (context, input) => {
    const result = await bulkAddInventoryWorkflow(
      context.db,
      context.actorContext,
      input,
    );
    return {
      ...result,
      items: await readPublicEntityRows({
        db: context.db,
        entity: "inventory",
        projection: "detail",
        rows: result.items,
      }),
    };
  },
  bulkDiscard: (context, input) => bulkDiscardInventoryWorkflow(context, input),
  bulkMove: async (context, input) => {
    const result = await bulkMoveInventoryWorkflow(
      context.db,
      context.actorContext,
      input,
    );
    return {
      ...result,
      items: await readPublicEntityRows({
        db: context.db,
        entity: "inventory",
        projection: "detail",
        rows: result.items,
      }),
    };
  },
  moveEntries: async (context, input) => {
    const result = await moveInventoryEntriesWorkflow(
      context.db,
      context.actorContext,
      input,
    );
    return {
      ...result,
      items: await readPublicEntityRows({
        db: context.db,
        entity: "inventory",
        projection: "detail",
        rows: result.items,
      }),
    };
  },
  reconcileSession: async (context, input) => {
    const result = await reconcileSessionWorkflow(
      { db: context.db, actorContext: context.actorContext },
      input,
    );
    return {
      ...result,
      items: await readPublicEntityRows({
        db: context.db,
        entity: "inventory",
        projection: "detail",
        rows: result.items,
      }),
    };
  },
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
      publicFieldEnvelopeRows({
        db: context.db,
        entity: "inventory",
        schema: scanStrayOut,
        rows: result.strays.map((row) => ({ ...row, id: row.entryId })),
      }),
    ]);
    const product = products[0];
    if (!product) throw new Error("Scan result produced no public Product");
    return { ...result, product, strays };
  },
  resolveScanStrays: (context, input) =>
    resolveScanStraysService(context.db, input, context.actorContext),
  findDuplicates: (context, input) =>
    findInventoryDuplicates(context.db, input),
  locationSnapshot: async (context, input) => {
    const result = await getInventoryLocationSnapshot(context.db, input);
    return {
      ...result,
      items: await readPublicEntityRows({
        db: context.db,
        entity: "inventory",
        projection: "detail",
        rows: result.items,
      }),
    };
  },
  setOwnership: (context, input) => setOwnership(context, input),
  confirmOwnership: (context, input) => confirmOwnership(context, input),
});
