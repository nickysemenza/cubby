import type { ActorContext } from "@cubby/schemas/context";
/**
 * Scan-into-location: the single owner of "a code was read while standing at a
 * location, now what".
 *
 * It lives server-side rather than being composed on the client for two
 * reasons. First, it must be atomic — two reads of the same product a moment
 * apart can both observe "not stocked here" and race to create, which the
 * partial unique index on `(productId, locationId, placement)` turns into a
 * raw 23505 the UI can do nothing with. Second, the decision depends on
 * `placement`, and the obvious client-side read (`loadProductInventoryEntries`)
 * does not filter it — a resolver built on that would cheerfully offer to move
 * a faucet out of the wall it is plumbed into.
 *
 * The branching itself is pure and lives in `scan-plan.ts`.
 */
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import type {
  ResolveScanStraysInput,
  ResolveScanStraysOut,
  ScanAtLocationInput,
} from "@cubby/schemas/scan";
import type { RawScanAtLocation } from "@cubby/schemas/scan-raw-read";

import { moveInventoryEntries } from "~/domains/inventory/server/repo/bulk";
import { insertInventoryEntry } from "~/domains/inventory/server/repo/crud";
import {
  getLiveStockRowsByIds,
  getProductStockRows,
  markInventoryEntryVerified,
  type ProductStockRow,
  withInventoryReceiveLock,
} from "~/domains/inventory/server/repo/scan";
import { isInventorySlotConflict } from "~/domains/inventory/server/repo/slot";
import { findOrCreateByCode } from "~/domains/product/server/repo/write/product-orchestration";
import type { UpcLookupPort } from "~/domains/product/server/service/upc-lookup";
import type { UsdaFoodLookupPort } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { runWithConflictRecovery } from "~/server/errors/db-errors";
import {
  resolveCreatedOrInvariant,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { planScan, type ScanFacts } from "./scan-plan";

/**
 * One scanned object is one unit. A sweep records presence, so there is no
 * quantity to ask for and nothing for the caller to get wrong.
 */
const OBSERVED_AMOUNT = { value: 1, unit: "each" } as const;

const ambiguousStock = () =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    "Multiple stock entries match this product at this location. Review the stock entries before verifying one.",
  );

type ResolvedMoveItem = Parameters<
  typeof moveInventoryEntries
>[1]["items"][number];

export async function scanAtLocation(
  db: Database,
  usdaClient: UsdaFoodLookupPort,
  upcLookupClient: UpcLookupPort,
  input: ScanAtLocationInput,
  actor: ActorContext,
): Promise<RawScanAtLocation> {
  const locationId = await resolveOrThrow(db, "location", input.locationId);

  // A Cubby product label resolves by lookup and a raw scan is classified
  // first; only an external code can name a product we have never seen.
  const { product, created } = await findOrCreateByCode(
    db,
    usdaClient,
    upcLookupClient,
    input.code,
    actor,
  );

  // Invariant, not a 404: `findOrCreateByCode` just handed us this code, so a
  // miss means the write path broke its own contract rather than a caller
  // naming an absent row.
  const productId = await resolveCreatedOrInvariant(db, "product", product.id);

  return withInventoryReceiveLock(db, productId, async (transactionDb) => {
    const stockRows = await getProductStockRows(transactionDb, productId);
    const facts: ScanFacts = {
      product: { id: product.id, name: product.name },
      stock: stockRows.map((row) => ({
        id: row.id,
        amount: row.amount,
        location: { id: row.location.id, name: row.location.name },
      })),
    };
    const plan = planScan(facts, input.locationId);

    const productOut = {
      id: product.id,
      name: product.name,
      created,
      brandName: product.brandName,
    };
    const now = new Date();

    const confirm = async (observed: ProductStockRow | undefined) => {
      if (
        !observed ||
        !(await markInventoryEntryVerified(
          transactionDb,
          observed,
          productId,
          actor,
        ))
      ) {
        throw createAppError(
          "INVENTORY_STALE",
          "The stock at this location changed during the scan. Rescan to verify it.",
        );
      }
    };

    if (plan.kind === "ambiguous") throw ambiguousStock();
    if (plan.kind === "decide") {
      // Nothing is written mid-sweep. The strays ride back to the client and are
      // committed together at the end, which is what keeps a sixty-book sweep
      // down to one decision.
      return {
        outcome: "queued",
        product: productOut,
        strays: [...plan.strays],
        sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      };
    }

    if (plan.kind === "confirm") {
      await confirm(stockRows.find((row) => row.id === plan.entryId));

      return {
        outcome: "confirmed",
        product: productOut,
        strays: [...plan.strays],
        sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      };
    }

    // Scan admission shares the Product lock with receiving and stock adds.
    // A concurrent move can still fill this slot, so re-read on a slot conflict.
    return await runWithConflictRecovery<RawScanAtLocation>(
      async () => {
        await insertInventoryEntry(
          transactionDb,
          {
            productId,
            locationId,
            amount: OBSERVED_AMOUNT,
            verifiedAt: now,
          },
          actor,
        );

        return {
          outcome: "added" as const,
          product: productOut,
          strays: [...plan.strays],
          sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
        };
      },
      async () => {
        const rows = await getProductStockRows(transactionDb, productId);
        const here = rows.filter((row) => row.location.id === input.locationId);
        if (here.length > 1) throw ambiguousStock();
        await confirm(here[0]);
        return {
          outcome: "confirmed" as const,
          product: productOut,
          strays: [...plan.strays],
          sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
        };
      },
      isInventorySlotConflict,
    );
  });
}

/**
 * Commit the strays a sweep turned up, at the end, in one move.
 *
 * Every entry is re-read first rather than trusted from the client's preview.
 * Two things can have changed since a stray was queued: it may already sit at
 * the target (a full move to an empty destination keeps the row and its id),
 * or its id may be gone entirely (a move ONTO an existing row sums the
 * quantities and HARD-deletes the source). Both are skips, not failures, and
 * they are reported apart — one stale row is no reason to strand the other
 * fifty, and "already here" is not the same fact as "already moved".
 */
export async function resolveScanStrays(
  db: Database,
  input: ResolveScanStraysInput,
  actor: ActorContext,
): Promise<ResolveScanStraysOut> {
  const targetLocationId = await resolveOrThrow(
    db,
    "location",
    input.targetLocationId,
  );

  const requested = new Map(input.moves.map((move) => [move.entryId, move]));
  const live = await getLiveStockRowsByIds(db, [...requested.keys()]);
  const liveByShortcode = new Map(live.map((row) => [row.id, row]));

  const skipped: ResolveScanStraysOut["skipped"] = [];
  const items: ResolvedMoveItem[] = [];

  for (const [entryId, move] of requested) {
    const row = liveByShortcode.get(entryId);
    if (!row) {
      skipped.push({
        entryId,
        reason: "already-moved",
        message: "That entry was already moved or removed.",
      });
      continue;
    }
    if (row.location.id === input.targetLocationId) {
      skipped.push({
        entryId,
        reason: "already-here",
        message: "Already here.",
      });
      continue;
    }
    const item: ResolvedMoveItem = {
      inventoryEntryId: row.entityId,
      targetLocationId,
    };
    if (move.quantity) item.quantity = move.quantity;
    items.push(item);
  }

  if (items.length === 0) {
    return { moved: 0, skipped, sideEffects: EMPTY_MUTATION_SIDE_EFFECTS };
  }

  const moved = await moveInventoryEntries(db, { items }, actor);

  return {
    moved: moved.length,
    skipped,
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  };
}
