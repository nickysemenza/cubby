import type { ActorContext } from "@cubby/schemas/context";
import { garmentColorFamily, garmentType } from "@cubby/schemas/garment";
import {
  vendorShortcode,
  type InventoryId,
  type LedgerPartyId,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import type { EditWardrobeInput, WardrobeCare } from "@cubby/schemas/wardrobe";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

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
import { loadEffectiveInventoryOwnership } from "./ownership";
import { legacyWardrobeColor } from "./wardrobe-read-facets";
import {
  assertWardrobeDependenciesClear,
  wardrobeCareStockEdge,
} from "./wardrobe-write-dependencies";
import {
  loadWardrobeAssignments,
  wardrobeHold,
  wardrobeStale,
} from "./wardrobe-write-state";

type Correction = Extract<EditWardrobeInput["change"], { kind: "correction" }>;
type Stock = typeof inventoryEntry.$inferSelect;
type Product = typeof product.$inferSelect;

const productPatch = z
  .object({
    name: z.string(),
    garmentType,
    colorFamily: garmentColorFamily,
    secondaryColorFamily: garmentColorFamily,
    size: z.string(),
    brandId: vendorShortcode,
  })
  .partial()
  .extend({
    garmentType: garmentType.nullish(),
    colorFamily: garmentColorFamily.nullish(),
    secondaryColorFamily: garmentColorFamily.nullish(),
    size: z.string().nullish(),
    brandId: vendorShortcode.nullish(),
  });

const assignment = z.object({
  field: z.string(),
  kind: z.enum(["set", "none", "release"]),
  value: z.json(),
  proposalHash: z.string().nullable(),
});

export const wardrobeCorrectionInverse = z.discriminatedUnion("kind", [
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
type CorrectionInverse = z.infer<typeof wardrobeCorrectionInverse>;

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
  const before = Object.fromEntries(
    keys.map((key) => [key, variant[key as keyof Product] ?? null]),
  );
  if (keys.includes("brandId") && variant.brandId) {
    const [maker] = await tx
      .select({ shortcode: vendor.shortcode })
      .from(vendor)
      .where(and(eq(vendor.id, variant.brandId), notDeleted(vendor)));
    if (!maker)
      throw wardrobeHold("The current maker needs review before changing it.");
    before.brandId = maker.shortcode;
  }
  const latest = await loadWardrobeAssignments(db, [variant.id]);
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
  if (variant.colorFamily !== null)
    return garmentColorFamily.safeParse(variant.colorFamily).data;
  const legacy = legacyWardrobeColor(variant.color);
  if (!legacy) return undefined;
  const assignments = await loadWardrobeAssignments(db, [variant.id]);
  const primary = assignments.find((row) => row.slot === "colorFamily");
  return primary?.kind === "none" || primary?.kind === "set"
    ? undefined
    : legacy;
}

// Existing product photos stay with their original variant. A distinct item
// gets the corrected facts and no purchase, identifiers, or images.
async function splitWardrobeVariant(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  ownerId: LedgerPartyId,
  entry: Stock,
  variant: Product,
  care: WardrobeCare | undefined,
  patch: z.infer<typeof productPatch>,
  quantity: number,
): Promise<{ entryId: InventoryId; inverse: CorrectionInverse }> {
  if (
    entry.amountUnit !== "each" ||
    !Number.isSafeInteger(entry.amountValue) ||
    quantity > entry.amountValue ||
    !patch.name
  )
    throw wardrobeHold(
      "Name the distinct product and choose how many pieces to separate.",
    );
  if (
    care?.tailoringCount ||
    care?.discardCount ||
    care?.fitNotes ||
    care?.reminder
  )
    throw wardrobeHold(
      "Review this stock’s care and fit details before separating a piece.",
    );
  if (entry.sourceExpenseId || entry.sourcePurchaseId)
    throw wardrobeHold(
      "This stock has an acquisition link. Review the acquisition before separating it.",
    );
  const colorFamily =
    patch.colorFamily === undefined && patch.secondaryColorFamily !== undefined
      ? await splitPrimaryColor(db, variant)
      : patch.colorFamily;
  if (patch.secondaryColorFamily && !colorFamily)
    throw wardrobeHold("Choose a main color before setting a secondary color.");
  await assertWardrobeDependenciesClear(
    tx,
    "product",
    variant.id,
    "This variant has linked records. Review the evidence before separating a piece.",
    splitRetained,
  );
  await assertWardrobeDependenciesClear(
    tx,
    "inventory",
    entry.id,
    "This stock has linked records. Review them before separating a piece.",
    wardrobeCareStockEdge,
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
  // The owning create writer skips null declarations on create. Wardrobe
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

export async function applyWardrobeCorrection(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  member: { id: LedgerPartyId; shortcode: LedgerPartyShortcode },
  entry: Stock,
  variant: Product,
  siblings: Stock[],
  care: WardrobeCare | undefined,
  change: Correction,
) {
  const patch = correctionPatch(change);
  if (!Object.values(patch).some((value) => value !== undefined))
    throw wardrobeHold("Choose a garment fact to correct.");
  if (change.separateQuantity)
    return splitWardrobeVariant(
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
    throw wardrobeHold(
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

export async function restoreWardrobeCorrection(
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
    if (!maker) throw wardrobeStale();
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
