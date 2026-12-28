/**
 * Inventory's stored valuation (ADR 0021). The unit-mapping graph is WASM, so
 * SQL cannot value a row; the drain values changed rows here and lists read
 * the published figure for sort, filter and footer totals.
 */
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  OWNER_FILTER_HOUSEHOLD,
  OWNER_FILTER_UNKNOWN,
} from "@cubby/schemas/values/filter";
import { and, inArray } from "drizzle-orm";

import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { inventoryEntry, product } from "~/server/db/schema";
import type {
  DerivedCompute,
  DerivedComputed,
} from "~/server/generic/derived/repo/compute";

import {
  computeProductOwners,
  loadInventoryOwnershipTraces,
} from "./ownership";
import { loadInventoryValuationFacts } from "./valuation";

const inventoryValuationCompute =
  (usdaClient?: UsdaFoodBatchPort): DerivedCompute =>
  async (db, ids) => {
    // A receipt may be split between shelves. Include every live sibling in
    // the quantity check even when the publication batch ends mid-product.
    const requested = ids.map((id) => parseEntityId("inventory", id));
    const products = unwrapDb(db)
      .select({ id: inventoryEntry.productId })
      .from(inventoryEntry)
      .where(inArray(inventoryEntry.id, requested));
    const rows = await unwrapDb(db)
      .select({
        id: inventoryEntry.id,
        productId: inventoryEntry.productId,
        amountValue: inventoryEntry.amountValue,
        amountUnit: inventoryEntry.amountUnit,
        sourceExpenseId: inventoryEntry.sourceExpenseId,
        sourcePurchaseId: inventoryEntry.sourcePurchaseId,
      })
      .from(inventoryEntry)
      .where(
        and(
          inArray(inventoryEntry.productId, products),
          notDeleted(inventoryEntry),
        ),
      );
    const valuations = await loadInventoryValuationFacts(db, rows, usdaClient);
    const out = new Map<string, DerivedComputed>();
    const admitted = new Set(requested);
    for (const row of rows) {
      if (!admitted.has(row.id)) continue;
      const facts = valuations.get(row.id);
      if (!facts)
        throw new Error("Inventory valuation omitted an admitted row");
      const value = facts.value;
      out.set(row.id, {
        value,
        sort: value,
        decision: {
          outcome:
            value === null
              ? { kind: "empty", reason: "unset" }
              : { kind: "value" },
          provenance: { kind: "computed" },
          evidence: facts.evidence,
        },
      });
    }
    return out;
  };

const inventoryOwnershipCompute: DerivedCompute = async (db, ids) => {
  const rows = await unwrapDb(db)
    .select({
      id: inventoryEntry.id,
      productId: inventoryEntry.productId,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
    })
    .from(inventoryEntry)
    .where(
      and(
        inArray(
          inventoryEntry.id,
          ids.map((id) => parseEntityId("inventory", id)),
        ),
        notDeleted(inventoryEntry),
      ),
    );
  const traces = await loadInventoryOwnershipTraces(db, rows);
  return new Map(
    [...traces].map(([id, trace]) => [
      id,
      {
        value: {
          ownership: trace.ownership,
          steps: trace.steps.map((step) => ({
            ...step,
            owner: step.owner
              ? {
                  id: parseShortcodeFor("ledgerParty", step.owner.shortcode),
                  name: step.owner.name,
                  kind: step.owner.kind,
                }
              : null,
          })),
          effectiveOwnerId: trace.ownership.effectiveOwner?.id ?? null,
          ownerFilter:
            trace.ownership.effectiveOwner?.id ??
            (trace.ownership.mode === "explicit"
              ? OWNER_FILTER_HOUSEHOLD
              : OWNER_FILTER_UNKNOWN),
          inheritedFilter:
            trace.ownership.inheritedOwner?.id ?? OWNER_FILTER_UNKNOWN,
          inheritedSource:
            trace.steps.find((step) => step.decides)?.source === "acquisition"
              ? "unresolved"
              : (trace.steps.find((step) => step.decides)?.source ??
                "unresolved"),
          fallbackSource: trace.fallbackSource,
          ruleVersion: 3,
        },
        sort: trace.ownership.effectiveOwner?.name ?? null,
        decision: {
          outcome: { kind: "value" },
          provenance:
            trace.ownership.mode === "explicit"
              ? { kind: "own", ownership: { kind: "record" } }
              : trace.fallbackSource
                ? { kind: "inherited", source: trace.fallbackSource }
                : { kind: "computed" },
        },
      } satisfies DerivedComputed,
    ]),
  );
};

export const productOwnershipCompute: DerivedCompute = async (db, ids) => {
  const products = await unwrapDb(db)
    .select({ id: product.id })
    .from(product)
    .where(
      and(
        inArray(
          product.id,
          ids.map((id) => parseEntityId("product", id)),
        ),
        notDeleted(product),
      ),
    );
  const owners = await computeProductOwners(
    db,
    products.map((row) => row.id),
  );
  return new Map(
    [...owners].map(([id, owners]) => [
      id,
      {
        value: {
          owners,
          ownerFilters: owners.map(
            (owner) =>
              owner.ref?.entityId ??
              (owner.inherited ? OWNER_FILTER_UNKNOWN : OWNER_FILTER_HOUSEHOLD),
          ),
          ruleVersion: 3,
        },
        sort: null,
      },
    ]),
  );
};

export const inventoryDerivedComputes = (usdaClient: UsdaFoodBatchPort) => ({
  "inventory.ownership": inventoryOwnershipCompute,
  "inventory.valuation": inventoryValuationCompute(usdaClient),
});
