import type { ActorContext } from "@cubby/schemas/context";
import { garmentType } from "@cubby/schemas/garment";
import {
  vendorShortcode,
  type InventoryId,
  type LedgerPartyId,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import type {
  EditInventoryShelfInput,
  InventoryShelfCare,
} from "@cubby/schemas/inventory-shelf";
import { productColorFamily } from "@cubby/schemas/product-color";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { resolveProductColor } from "~/domains/color/server/policy/resolve-color";
import { loadColorBook } from "~/domains/color/server/repo/color";
import { loadNoColor } from "~/domains/color/server/repo/color-inputs";
import {
  createProvenProduct,
  updateProduct,
} from "~/domains/product/server/repo/crud";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import { fieldPlan } from "~/server/ai/fields/repo/plan";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { inventoryEntry, product, vendor } from "~/server/db/schema";

import { insertInventoryEntry, updateInventoryEntry } from "./crud";
import {
  assertInventoryShelfDependenciesClear,
  inventoryShelfCareStockEdge,
} from "./inventory-shelf-write-dependencies";
import {
  loadInventoryShelfAssignments,
  inventoryShelfHold,
  inventoryShelfStale,
} from "./inventory-shelf-write-state";
import { loadEffectiveInventoryOwnership } from "./ownership";

type Correction = Extract<
  EditInventoryShelfInput["change"],
  { kind: "correction" }
>;
type Stock = typeof inventoryEntry.$inferSelect;
type Product = typeof product.$inferSelect;

const productPatch = z
  .object({
    name: z.string(),
    garmentType,
    colorFamily: productColorFamily,
    secondaryColorFamily: productColorFamily,
    size: z.string(),
    brandId: vendorShortcode,
  })
  .partial()
  .extend({
    garmentType: garmentType.nullish(),
    colorFamily: productColorFamily.nullish(),
    secondaryColorFamily: productColorFamily.nullish(),
    colorSwatchHex: z.string().nullish(),
    size: z.string().nullish(),
    brandId: vendorShortcode.nullish(),
  });

const assignment = z.object({
  field: z.string(),
  kind: z.enum(["set", "none", "release"]),
  value: z.json(),
  proposalHash: z.string().nullable(),
});

export const inventoryShelfCorrectionInverse = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("product"),
    patch: productPatch,
    assignments: z.array(assignment),
  }),
  z.object({
    kind: z.literal("split"),
    amount: z.number(),
    separateEntryId: z.uuid(),
    separateProductId: z.uuid(),
  }),
]);
type CorrectionInverse = z.infer<typeof inventoryShelfCorrectionInverse>;

function correctionPatch(change: Correction) {
  const clear = new Set(change.clear);
  return productPatch.parse({
    name: change.title,
    garmentType: clear.has("type") ? null : change.type,
    colorFamily: clear.has("colorFamily") ? null : change.colorFamily,
    secondaryColorFamily: clear.has("secondaryColorFamily")
      ? null
      : change.secondaryColorFamily,
    size: clear.has("size") ? null : change.size,
    brandId: clear.has("makerId") ? null : change.makerId,
  });
}

async function priorCorrection(
  db: Database,
  tx: DrizzleTransaction,
  variant: Product,
  patch: z.infer<typeof productPatch>,
) {
  const keys = Object.keys(patch).filter(
    (key) => patch[key as keyof typeof patch] !== undefined,
  );
  // A new family drops the shade that belonged to the old one.
  const restored = keys.includes("colorFamily")
    ? [...keys, "colorSwatchHex"]
    : keys;
  const before = Object.fromEntries(
    restored.map((key) => [key, variant[key as keyof Product] ?? null]),
  );
  if (keys.includes("brandId") && variant.brandId) {
    const [maker] = await tx
      .select({ shortcode: vendor.shortcode })
      .from(vendor)
      .where(and(eq(vendor.id, variant.brandId), notDeleted(vendor)));
    if (!maker)
      throw inventoryShelfHold(
        "The current maker needs review before changing it.",
      );
    before.brandId = maker.shortcode;
  }
  const latest = await loadInventoryShelfAssignments(db, [variant.id]);
  return {
    patch: productPatch.parse(before),
    assignments: keys.flatMap((field) => {
      const prior = latest.find((row) => row.slot === field);
      if (!prior && field !== "size" && !fieldPlan("product", field)) return [];
      return [
        assignment.parse({
          field,
          kind: prior?.kind ?? "release",
          value: prior?.value ?? null,
          proposalHash: prior?.proposalHash ?? null,
        }),
      ];
    }),
  };
}

const splitRetained = new Set([
  "InventoryEntry.productId",
  "EntityAttachment.entityId",
  "ProductConversionCoverage.productId",
  "ProductCatalogEntry.productId",
]);

async function splitPrimaryColor(db: Database, variant: Product) {
  const [colors, noColor] = await Promise.all([
    loadColorBook(db),
    loadNoColor(db, [variant.id]),
  ]);
  return resolveProductColor(colors, {
    ...variant,
    ...noColor.get(variant.id),
  }).families[0];
}

// Existing product photos stay with their original variant. A distinct item
// gets the corrected facts and no purchase, identifiers, or images.
async function splitInventoryShelfVariant(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  ownerId: LedgerPartyId,
  entry: Stock,
  variant: Product,
  care: InventoryShelfCare | undefined,
  patch: z.infer<typeof productPatch>,
  quantity: number,
): Promise<{ entryId: InventoryId; inverse: CorrectionInverse }> {
  if (
    entry.amountUnit !== "each" ||
    !Number.isSafeInteger(entry.amountValue) ||
    quantity > entry.amountValue ||
    !patch.name
  )
    throw inventoryShelfHold(
      "Name the distinct product and choose how many pieces to separate.",
    );
  if (
    care &&
    (care.groups.length || care.notes !== null || care.reminders.length)
  )
    throw inventoryShelfHold(
      "Review this stock’s tags, notes, and reminders before separating a piece.",
    );
  if (entry.sourceExpenseId || entry.sourcePurchaseId)
    throw inventoryShelfHold(
      "This stock has an acquisition link. Review the acquisition before separating it.",
    );
  const colorFamily =
    patch.colorFamily === undefined && patch.secondaryColorFamily != null
      ? await splitPrimaryColor(db, variant)
      : patch.colorFamily;
  if (patch.secondaryColorFamily && !colorFamily)
    throw inventoryShelfHold(
      "Choose a main color before setting a secondary color.",
    );
  await assertInventoryShelfDependenciesClear(
    tx,
    "product",
    variant.id,
    "This variant has linked records. Review the evidence before separating a piece.",
    splitRetained,
  );
  await assertInventoryShelfDependenciesClear(
    tx,
    "inventory",
    entry.id,
    "This stock has linked records. Review them before separating a piece.",
    inventoryShelfCareStockEdge,
  );

  const separate = await createProvenProduct(
    tx,
    {
      ...patch,
      name: patch.name,
      colorFamily,
      categoryId: variant.categoryId,
      ingredientId: null,
    },
    { kind: "manual" },
    actor,
    { enqueueFieldFill: false },
  );
  // The owning create writer skips null declarations on create. Inventory
  // explicitly supplied these clears, so settle them through the update writer.
  const clears = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value === null),
  );
  if (Object.keys(clears).length)
    await updateProduct(
      db,
      separate.id,
      clears,
      actor,
      async (_tx, row) => row,
      { enqueueFieldFill: false },
    );

  let entryId: InventoryId;
  if (quantity === entry.amountValue) {
    // Keep the same identity and its physical history when the entire slot moves.
    await updateInventoryEntry(
      db,
      entry.id,
      {
        productId: separate.id,
        ownershipMode: "explicit",
        ownerLedgerPartyId: ownerId,
      },
      actor,
    );
    entryId = entry.id;
  } else {
    await updateInventoryEntry(
      db,
      entry.id,
      {
        amount: { value: entry.amountValue - quantity, unit: "each" },
      },
      actor,
    );
    const placed = await insertInventoryEntry(
      db,
      {
        productId: separate.id,
        locationId: entry.locationId,
        amount: { value: quantity, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: ownerId,
        verifiedAt: entry.verifiedAt,
      },
      actor,
    );
    entryId = placed.id;
  }
  return {
    entryId,
    inverse: {
      kind: "split",
      amount: entry.amountValue,
      separateEntryId: entryId,
      separateProductId: separate.id,
    },
  };
}

export async function applyInventoryShelfCorrection(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  member: { id: LedgerPartyId; shortcode: LedgerPartyShortcode },
  entry: Stock,
  variant: Product,
  siblings: Stock[],
  care: InventoryShelfCare | undefined,
  isApparel: boolean,
  change: Correction,
) {
  const patch = correctionPatch(change);
  if (!Object.values(patch).some((value) => value !== undefined))
    throw inventoryShelfHold("Choose a product detail to correct.");
  if (
    !isApparel &&
    (patch.garmentType !== undefined ||
      patch.size !== undefined ||
      change.separateQuantity)
  )
    throw inventoryShelfHold(
      "Garment type, garment size and garment splits require clothing stock.",
    );
  if (change.separateQuantity)
    return splitInventoryShelfVariant(
      db,
      tx,
      actor,
      member.id,
      entry,
      variant,
      care,
      patch,
      change.separateQuantity,
    );

  const others = siblings.filter(
    (row) => row.id !== entry.id && row.amountValue > 0,
  );
  const owners = await loadEffectiveInventoryOwnership(db, others);
  if (
    others.some(
      (row) => owners.get(row.id)?.effectiveOwner?.id !== member.shortcode,
    ) &&
    !change.confirmShared
  )
    throw inventoryShelfHold(
      "This correction affects other owners’ stock. Review and confirm the shared change.",
    );
  const prior = await priorCorrection(db, tx, variant, patch);
  await updateProduct(db, variant.id, patch, actor, async (_tx, row) => row, {
    enqueueFieldFill: false,
  });
  return {
    entryId: entry.id,
    inverse: { kind: "product" as const, ...prior },
  };
}

export async function restoreInventoryShelfCorrection(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  variant: Product,
  inverse: Extract<CorrectionInverse, { kind: "product" }>,
) {
  if (inverse.patch.brandId) {
    const [maker] = await tx
      .select({ id: vendor.id })
      .from(vendor)
      .where(
        and(eq(vendor.shortcode, inverse.patch.brandId), notDeleted(vendor)),
      );
    if (!maker) throw inventoryShelfStale();
  }
  await updateProduct(
    db,
    variant.id,
    inverse.patch,
    actor,
    async (_tx, row) => row,
    { enqueueFieldFill: false },
  );
  await appendDecisions(
    db,
    actor,
    inverse.assignments.map(({ field, ...prior }) => ({
      ...prior,
      channel: "assignment",
      subject: recordScopeKey("product", variant.id),
      field,
    })),
  );
}
