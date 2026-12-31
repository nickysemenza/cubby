/**
 * Bounded, idempotent MCP writer for photo-inventory runs.
 *
 * Turns one caller-defined group of images into one Product (new or
 * existing), attaches the images with a `purpose`, optionally records one
 * inventory entry, and marks the run's `PhotoRunImage` rows. See
 * `packages/schemas/src/photo-import-run.ts` for the wire contract and
 * `.agents/skills/photo-inventory-import/SKILL.md` for the workflow this serves.
 */
import { type ActorContext, actorInRun } from "@cubby/schemas/context";
import {
  runEntityId,
  type ImageId,
  type ImageShortcode,
  type LedgerPartyId,
  type ProductId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import type { ProductImagePurpose } from "@cubby/schemas/image-summary";
import type { InventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import {
  photoGroupReview,
  photoRunImageCommitReceipt,
  commitPhotoGroupInput,
  commitPhotoGroupOutput,
  type CommitPhotoGroupInput,
  type CommitPhotoGroupOutput,
} from "@cubby/schemas/photo-import-run";
import { combineLegacySize } from "@cubby/schemas/size";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { attachExistingImageToEntity } from "~/domains/image/server/repo/image";
import { loadImageTextEvidence } from "~/domains/image/server/repo/image-analysis-summary";
import { convergePhysicalCopyAcquisitionLinks } from "~/domains/inventory/server/repo/acquisition-convergence";
import {
  createInventoryEntry,
  updateInventoryEntry,
} from "~/domains/inventory/server/repo/crud";
import { inventoryAmountSql } from "~/domains/inventory/server/repo/helpers";
import { assertReceivable } from "~/domains/inventory/server/repo/receive";
import {
  loadPhotoProductVetoes,
  recordDistinctFromVetoedProducts,
  vetoedProductIdsFor,
} from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import {
  assertPhotoProductReviewCurrent,
  photoProductSuggestions,
} from "~/domains/photo-import/server/repo/run/photo-review-evidence";
import { createProvenProduct } from "~/domains/product/server/repo/crud";
import {
  assertPhotoIdentifierOwnership,
  PhotoProductIdentityConflict,
} from "~/domains/product/server/repo/resolve-names";
import { createProductReceiptActions } from "~/domains/product/server/repo/write/product-writes";
import { executeLeasedOperation } from "~/domains/run/server/repo/operation";
import { assertRunCapability } from "~/domains/run/server/repo/purpose-policy-rules";
import { loadRunScopeByShortcode } from "~/domains/run/server/repo/run-control";
import { resolveProductBrandName } from "~/domains/vendor/server/repo/product-brand";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  run as runTable,
  image as imageTable,
  photoRunImage,
  inventoryEntry,
  location,
  photoGroupProposal,
  product,
} from "~/server/db/schema";
import type { KernelServicesFor } from "~/server/entity-kernel/adapter";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

/**
 * Bookkeeping recorded on `PhotoRunImage.commitReceipt` for an attached (or skipped)
 * target. `groupKey` is the replay key: a target is only a legitimate replay
 * of THIS call when its commitReceipt was written by the same group, not merely
 * "already completed" (which could be a different, unrelated commit against
 * the same run).
 */
type RunScope = Awaited<ReturnType<typeof loadRunScopeByShortcode>>;

type LockedTarget = Pick<
  typeof photoRunImage.$inferSelect,
  "id" | "imageId" | "state" | "outcome" | "commitReceipt"
>;

import {
  effectivePhotoGroupConcern,
  LABEL_ONLY,
  photoSizeConflict,
  photoStockBlock,
  printedPhotoText,
  sizeConflictSettled,
  type CountedStock,
} from "~/domains/photo-import/server/repo/photo-correctness";
import { reconsiderRetainedImportProductsForProductsAfterCommit } from "~/domains/purchase-import/server/repo/retained-product-reconsideration";
import { queueRunSummary } from "~/domains/run/server/repo/run-summary-job";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import { fieldPlan } from "~/server/ai/fields/repo/plan";

type ResolvedAttach = {
  code: ImageShortcode;
  imageId: ImageId;
  purpose: ProductImagePurpose;
};
type ResolvedSkip = {
  code: ImageShortcode;
  imageId: ImageId;
  reason: string;
};

export function assertPhotoGroupReviewIntent(
  input: Pick<CommitPhotoGroupInput, "product" | "review" | "inventory">,
  phase: "draft" | "apply" = "apply",
): void {
  if (!input.review) {
    if (phase === "apply")
      throw new Error(
        "Product writes require explicit photo group review intent",
      );
    return;
  }
  if (
    phase === "apply" &&
    input.review.stockIntent === "receive" &&
    !input.inventory
  )
    throw new Error("A receive decision requires Inventory");
  if (input.review.stockIntent !== "receive" && input.inventory)
    throw new Error("Only a receive decision can change Inventory");
  const { mode, existingEntryId, anotherCopy } = input.inventory ?? {};
  if ((mode === "add" || mode === "move") && !existingEntryId)
    throw new Error(
      "Adding to or moving Inventory requires an explicit existing entry",
    );
  if (existingEntryId && mode !== "add" && mode !== "move")
    throw new Error("An existing Inventory entry requires add or move mode");
  if (mode === "move" && (input.product.kind !== "existing" || anotherCopy))
    throw new Error("A move relocates an existing Product's counted stock");
  if (
    input.product.kind !== "existing" &&
    input.review.productChanges &&
    Object.keys(input.review.productChanges).length
  )
    throw new Error("Selected field changes require an existing Product");
}

/**
 * A target row is a replay of THIS group when it already carries this exact
 * group's terminal state — an attach completed and attributed to this group,
 * or a skip recorded for this group. Anything else (still pending, completed
 * under a different group, or any other state) is not a replay match.
 */
function isReplayMatch(
  isSkip: boolean,
  target: LockedTarget | undefined,
  groupKey: string,
  fingerprint: string,
  exactRetry: boolean,
): boolean {
  if (!target) return false;
  const commitReceipt = photoRunImageCommitReceipt.safeParse(
    target.commitReceipt ?? {},
  );
  if (
    !commitReceipt.success ||
    commitReceipt.data.groupKey !== groupKey ||
    (commitReceipt.data.inputFingerprint === undefined
      ? !exactRetry
      : commitReceipt.data.inputFingerprint !== fingerprint)
  )
    return false;
  return isSkip
    ? target.state === "skipped"
    : target.state === "completed" && target.outcome === "attached";
}

export function photoGroupBusinessFingerprint(input: CommitPhotoGroupInput) {
  const {
    brandCreateInputFingerprint,
    fieldSuggestions,
    productChanges,
    stockIntent,
  } = input.review ?? {};
  return sha256CanonicalJson(
    jsonSnapshot.parse({
      images: input.images,
      skip: input.skip ?? [],
      product: input.product,
      inventory: input.inventory,
      review: {
        brandCreateInputFingerprint,
        fieldSuggestions,
        productChanges,
        stockIntent,
      },
    }),
  );
}

type LockedTargets = {
  targetByImageId: Map<string, LockedTarget>;
  allReplayed: boolean;
};

/**
 * Lock this group's `PhotoRunImage` rows and classify the group as either a
 * full replay of a prior commit under the same `groupKey`, or fresh review work
 * (targets `pending`, or `unresolved` on a run stopped for review). Any other
 * mix — partial completion, or a target already completed under a DIFFERENT
 * `groupKey` — is refused: it
 * means the caller's image roster doesn't match this run's actual state.
 */
async function lockTargets(
  txDb: Database,
  scope: RunScope,
  attaches: ResolvedAttach[],
  skips: ResolvedSkip[],
  groupKey: string,
  runStatus: string,
  fingerprint: string,
  exactRetry: boolean,
): Promise<LockedTargets> {
  const imageIds = [...attaches, ...skips].map((entry) => entry.imageId);
  const lockedTargets: LockedTarget[] = await getDb(txDb)
    .select({
      id: photoRunImage.id,
      imageId: photoRunImage.imageId,
      state: photoRunImage.state,
      outcome: photoRunImage.outcome,
      commitReceipt: photoRunImage.commitReceipt,
    })
    .from(photoRunImage)
    .where(
      and(
        eq(photoRunImage.runId, scope.public.runId),
        inArray(photoRunImage.imageId, imageIds),
      ),
    )
    .for("update");
  if (lockedTargets.length !== imageIds.length) {
    throw new Error(
      "Every image must be a live target of this photo-inventory run",
    );
  }
  const targetByImageId = new Map(
    lockedTargets.map((target) => [target.imageId, target]),
  );

  const allReplayed =
    attaches.every((entry) =>
      isReplayMatch(
        false,
        targetByImageId.get(entry.imageId),
        groupKey,
        fingerprint,
        exactRetry,
      ),
    ) &&
    skips.every((entry) =>
      isReplayMatch(
        true,
        targetByImageId.get(entry.imageId),
        groupKey,
        fingerprint,
        exactRetry,
      ),
    );
  const allReviewable = [...attaches, ...skips].every((entry) => {
    const state = targetByImageId.get(entry.imageId)?.state;
    return (
      state === "pending" ||
      (runStatus === "needs_review" && state === "unresolved")
    );
  });
  const committed = await committedGroupTargets(txDb, scope, groupKey);
  if (
    committed.length &&
    (!allReplayed || committed.length !== imageIds.length)
  )
    throw createAppError(
      "RUN_OPERATION_REPLAY_CONFLICT",
      `Group ${groupKey} was already committed to run ${scope.public.shortcode} with a different input or image roster.`,
    );
  if (!allReplayed && !allReviewable) {
    throw new Error(
      "This group's images have conflicting target states; some were already settled or belong to a different group",
    );
  }
  return { targetByImageId, allReplayed };
}

const committedGroupTargets = (
  db: Database,
  scope: RunScope,
  groupKey: string,
) =>
  getDb(db)
    .select({ id: photoRunImage.id })
    .from(photoRunImage)
    .where(
      and(
        eq(photoRunImage.runId, scope.public.runId),
        sql`${photoRunImage.commitReceipt}->>'groupKey' = ${groupKey}`,
      ),
    );

/** Reconstruct a prior commit's result from the already-completed target rows — no writes. */
function buildReplayOutput(
  scope: RunScope,
  input: CommitPhotoGroupInput,
  attaches: ResolvedAttach[],
  skips: ResolvedSkip[],
  targetByImageId: Map<string, LockedTarget>,
): CommitPhotoGroupOutput {
  let productShortcodeStr: string | undefined;
  let inventoryShortcodeStr: string | undefined;
  let fieldSuggestions: CommitPhotoGroupOutput["fieldSuggestions"];
  for (const entry of [...attaches, ...skips]) {
    const commitReceipt = photoRunImageCommitReceipt.safeParse(
      targetByImageId.get(entry.imageId)?.commitReceipt ?? {},
    );
    if (commitReceipt.success) {
      productShortcodeStr ??= commitReceipt.data.productId;
      inventoryShortcodeStr ??= commitReceipt.data.inventoryId;
      fieldSuggestions ??= commitReceipt.data.fieldSuggestions;
    }
  }
  return commitPhotoGroupOutput.parse({
    runId: scope.public.shortcode,
    groupKey: input.groupKey,
    outcome: "replayed",
    productId: productShortcodeStr,
    inventoryId: inventoryShortcodeStr,
    fieldSuggestions,
    images: [...attaches, ...skips].map((entry) => ({
      id: entry.code,
      state: targetByImageId.get(entry.imageId)!.state,
    })),
    runStatus: scope.public.status,
  });
}

/** Brand claims use the shared resolver inside the Product approval transaction. */
async function resolvePhotoBrand(
  db: Database,
  selection: {
    brandId?: VendorShortcode | null;
    brandCreate?: { name: string };
  },
) {
  if (!selection.brandCreate) return selection.brandId;
  if (selection.brandId)
    throw new Error("Choose an existing Brand or create one, not both");
  return resolveProductBrandName(db, selection.brandCreate.name);
}

function normalizeOptionalApparelFields<
  T extends {
    size?: string | null;
    sizeSystem?: string | null;
    color?: string | null;
    fit?: string | null;
    materialComposition?: string | null;
    careInstructions?: string | null;
  },
>(fields: T): Omit<T, "sizeSystem"> {
  const { sizeSystem, ...rest } = fields;
  const next = { ...rest } as Omit<T, "sizeSystem"> & {
    size?: string | null;
    color?: string | null;
    fit?: string | null;
    materialComposition?: string | null;
    careInstructions?: string | null;
  };
  for (const key of [
    "size",
    "color",
    "fit",
    "materialComposition",
    "careInstructions",
  ] as const) {
    if (key in next && next[key] !== undefined) {
      const trimmed = next[key]?.trim();
      next[key] = trimmed ? trimmed : null;
    }
  }
  if (
    sizeSystem !== undefined &&
    sizeSystem !== null &&
    sizeSystem.trim() &&
    typeof next.size === "string" &&
    next.size.trim()
  ) {
    next.size = combineLegacySize(next.size, sizeSystem);
  }
  return next;
}

/** Resolve the group's target Product — an existing one by id, or a brand-new one. */
async function resolveProduct(
  tx: DrizzleTransaction,
  txDb: Database,
  servicesFor: KernelServicesFor,
  input: CommitPhotoGroupInput,
  actor: ActorContext,
  vetoedProductIds: readonly ProductId[],
): Promise<{
  id: string;
  fieldSuggestions?: CommitPhotoGroupOutput["fieldSuggestions"];
}> {
  if (input.product.kind === "existing") {
    const id = await resolveOrThrow(txDb, "product", input.product.existingId);
    if (
      input.review?.productChanges &&
      Object.keys(input.review.productChanges).length
    ) {
      await assertPhotoProductReviewCurrent(
        txDb,
        input.product.existingId,
        input.review,
        input.images.map((image) => image.id),
      );
      const crud = servicesFor(txDb);
      const brandId = await resolvePhotoBrand(
        txDb,
        input.review.productChanges,
      );
      const {
        brandCreate: _brandCreate,
        externalIds,
        ...rawChanges
      } = input.review.productChanges;
      const changes = normalizeOptionalApparelFields(rawChanges);
      if (externalIds?.length)
        await assertPhotoIdentifierOwnership(tx, externalIds, id);
      if (brandId !== undefined) changes.brandId = brandId;
      const suggestions = [...(input.review.fieldSuggestions ?? [])].filter(
        (suggestion) =>
          suggestion.field in changes &&
          (suggestion.field !== "brandId" ||
            !input.review?.productChanges?.brandCreate),
      );
      if (input.review.productChanges.brandCreate) {
        const createdBrandSuggestions = await photoProductSuggestions(txDb, {
          productId: input.product.existingId,
          review: {
            ...input.review,
            productChanges: { brandId: changes.brandId },
          },
          imageIds: input.images.map((image) => image.id),
        });
        suggestions.push(...createdBrandSuggestions);
      }
      await createProductReceiptActions(txDb, crud.usdaClient).updateProduct(
        id,
        {
          ...changes,
          ...(externalIds?.length
            ? {
                externalIds: externalIds.map((key) => ({
                  op: "add" as const,
                  key,
                })),
              }
            : {}),
        },
        actor,
      );
      const decisions = await Promise.all(
        Object.entries(changes)
          .filter(([, value]) => value !== undefined)
          .map(async ([field, value]) => {
            const reference = fieldPlan("product", field)?.field.reference;
            const stored =
              reference &&
              typeof value === "string" &&
              !z.uuid().safeParse(value).success
                ? await resolveOrThrow(txDb, reference, value)
                : value;
            return {
              channel: "assignment" as const,
              kind: stored === null ? ("none" as const) : ("set" as const),
              subject: `product:${id}`,
              field,
              value: z.json().parse(stored),
              proposalHash:
                suggestions.find((item) => item.field === field)?.id ?? null,
            };
          }),
      );
      await appendDecisions(txDb, actor, decisions);
      return { id: input.product.existingId, fieldSuggestions: suggestions };
    }
    return { id: input.product.existingId };
  }
  const {
    brandCreate: _brandCreate,
    externalIds,
    ...rawData
  } = input.product.create;
  const data = normalizeOptionalApparelFields(rawData);
  const created = await createProvenProduct(
    tx,
    {
      ...data,
      brandId: await resolvePhotoBrand(txDb, input.product.create),
      categoryId: data.categoryId
        ? await resolveOrThrow(tx, "productCategory", data.categoryId)
        : null,
      externalIds: externalIds?.map((id, index) => ({
        ...id,
        isPrimary: index === 0,
      })),
    },
    { kind: "photo", vetoedProductIds },
    actor,
  );
  return { id: created.shortcode };
}

/** The Products' live stock, named for the reviewer; `lock` holds it for a commit. */
export async function loadCountedStock(
  db: Database,
  productIds: readonly ProductId[],
  lock = false,
): Promise<Map<ProductId, CountedStock[]>> {
  const byProduct = new Map<ProductId, CountedStock[]>();
  if (!productIds.length) return byProduct;
  const query = getDb(db)
    .select({
      productId: inventoryEntry.productId,
      id: inventoryEntry.shortcode,
      locationId: inventoryEntry.locationId,
      locationName: location.name,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
      amount: inventoryAmountSql,
      expectedQuantity: product.expectedQuantity,
    })
    .from(inventoryEntry)
    .innerJoin(location, eq(location.id, inventoryEntry.locationId))
    .innerJoin(product, eq(product.id, inventoryEntry.productId))
    .where(
      and(
        inArray(inventoryEntry.productId, [...productIds]),
        eq(inventoryEntry.placement, "stock"),
        notDeleted(inventoryEntry),
      ),
    )
    .orderBy(inventoryEntry.id);
  for (const row of lock
    ? await query.for("update", { of: inventoryEntry })
    : await query) {
    const { productId, amount, expectedQuantity, ...entry } = row;
    byProduct.set(productId, [
      ...(byProduct.get(productId) ?? []),
      {
        ...entry,
        quantity:
          amount?.unit === "each" && Number.isFinite(amount.value)
            ? amount.value
            : null,
        oneOfAKind: expectedQuantity === 1,
      },
    ]);
  }
  return byProduct;
}

/**
 * A new entry with no ownership selection defaults to `explicit` ownership under
 * the run's own member, but `explicit` without the `ownerPartyId` key is
 * refused rather than silently guessing who owns it; a null owner is household
 * stock (see `commitPhotoGroupInventory`).
 */
async function resolveReceiptOwnership(
  txDb: Database,
  scope: RunScope,
  inventory: NonNullable<CommitPhotoGroupInput["inventory"]>,
): Promise<{
  ownershipMode: InventoryOwnershipMode;
  ownerLedgerPartyId: LedgerPartyId | null;
}> {
  const { ownershipMode, ownerPartyId } = inventory;
  if (ownershipMode === undefined && ownerPartyId === undefined)
    return {
      ownershipMode: "explicit",
      ownerLedgerPartyId: scope.ledgerPartyId,
    };
  if (ownershipMode !== undefined && ownershipMode !== "explicit")
    return { ownershipMode, ownerLedgerPartyId: null };
  if (ownerPartyId === undefined)
    throw new Error(
      "Explicit ownership requires ownerPartyId (null for household stock); omit ownershipMode and ownerPartyId together to default to the run's own member",
    );
  return {
    ownershipMode: "explicit",
    ownerLedgerPartyId:
      ownerPartyId === null
        ? null
        : await resolveOrThrow(txDb, "ledgerParty", ownerPartyId),
  };
}

/**
 * Apply the group's staged stock decision: create an entry, add a copy to one,
 * or move a whole entry. Stock is locked and rechecked here, because it may
 * have changed since the reviewer decided.
 */
async function receiveInventory(
  tx: DrizzleTransaction,
  txDb: Database,
  scope: RunScope,
  input: CommitPhotoGroupInput,
  productId: ProductId,
  actor: ActorContext,
): Promise<string | undefined> {
  if (!input.inventory) return undefined;
  const { quantity, mode, existingEntryId } = input.inventory;
  const locationId = await resolveOrThrow(
    txDb,
    "location",
    input.inventory.locationId,
  );
  const moving = mode === "move";
  const ownerNamed =
    input.inventory.ownershipMode !== undefined ||
    input.inventory.ownerPartyId !== undefined;
  // A chosen entry keeps its owner; only a new entry defaults to the run member.
  const ownership =
    existingEntryId && !ownerNamed
      ? null
      : await resolveReceiptOwnership(txDb, scope, input.inventory);
  await advisoryXactLock(tx, "inventory-receive", productId);
  const stock = (await loadCountedStock(txDb, [productId], true)).get(
    productId,
  );
  const blocked = photoStockBlock(
    { ...input.inventory, locationId, owner: ownership },
    stock ?? [],
  );
  if (blocked) throw new Error(blocked);
  const existing = await assertReceivable(tx, {
    productId,
    locationId,
    action: !existingEntryId
      ? { kind: "create" }
      : moving
        ? { kind: "move", entryId: existingEntryId }
        : { kind: "add", entryId: existingEntryId, amount: { unit: "each" } },
  });
  if (existing) {
    const entry = await updateInventoryEntry(
      txDb,
      existing.id,
      moving
        ? { locationId }
        : {
            amount: { value: existing.amountValue + quantity, unit: "each" },
          },
      actor,
    );
    return entry.id;
  }
  const entry = await createInventoryEntry(
    txDb,
    {
      productId,
      locationId,
      amount: { value: quantity, unit: "each" },
      ...ownership!,
    },
    actor,
  );
  return entry.id;
}

/**
 * Refuse a Product whose saved size contradicts its photographed labels. Runs
 * after the Product write, so it compares exactly what this commit saves. A
 * member settles a conflict on the stored proposal, never in commit input.
 */
async function assertPhotoSizeAgrees(
  txDb: Database,
  productId: ProductId,
  attaches: readonly ResolvedAttach[],
  groupKey: string,
  storedReview: unknown,
) {
  const [saved] = await getDb(txDb)
    .select({
      name: product.name,
      size: product.size,
    })
    .from(product)
    .where(eq(product.id, productId));
  if (!saved) return;
  const { recognizedTextByImage, descriptionEvidence } =
    await loadImageTextEvidence(
      txDb,
      attaches.map((entry) => entry.code),
    );
  const conflict = photoSizeConflict(
    saved,
    attaches.map((entry) => ({
      purpose: entry.purpose,
      text: printedPhotoText({
        recognizedText: recognizedTextByImage.get(entry.code) ?? null,
        descriptionEvidence: descriptionEvidence.get(entry.code),
      }),
    })),
  );
  const settled = photoGroupReview
    .pick({ resolvedConcerns: true })
    .safeParse(storedReview).data?.resolvedConcerns;
  if (conflict && !sizeConflictSettled(conflict, groupKey, settled))
    throw new Error(conflict);
}

/** Attach every non-skipped image to the resolved Product's gallery. */
async function attachImages(
  txDb: Database,
  attaches: ResolvedAttach[],
  productShortcodeStr: string,
  actor: ActorContext,
): Promise<void> {
  for (const entry of attaches) {
    await attachExistingImageToEntity(
      txDb,
      {
        imageId: entry.code,
        targetId: productShortcodeStr,
        purpose: entry.purpose,
      },
      actor,
    );
  }
}

/** Mark each target row completed (attach) or skipped; the PhotoRunImage row is the record. */
async function markTargets(
  txDb: Database,
  groupKey: string,
  inputFingerprint: string,
  attaches: ResolvedAttach[],
  skips: ResolvedSkip[],
  targetByImageId: Map<string, LockedTarget>,
  productShortcodeStr: string | undefined,
  inventoryShortcodeStr: string | undefined,
  now: Date,
  fieldSuggestions: CommitPhotoGroupOutput["fieldSuggestions"],
): Promise<{ id: string; state: string }[]> {
  // Built as plain strings; `commitPhotoGroupOutput.parse` in `doCommit`
  // re-validates and brands every id on the single return path.
  const images: { id: string; state: string }[] = [];
  for (const entry of attaches) {
    const target = targetByImageId.get(entry.imageId)!;
    if (!productShortcodeStr) {
      throw new Error("An attached image needs a resolved Product");
    }
    const commitReceipt = photoRunImageCommitReceipt.parse({
      groupKey,
      inputFingerprint,
      productId: productShortcodeStr,
      purpose: entry.purpose,
      inventoryId: inventoryShortcodeStr,
      fieldSuggestions,
    });
    await getDb(txDb)
      .update(photoRunImage)
      .set({
        state: "completed",
        outcome: "attached",
        commitReceipt,
        skipReason: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(photoRunImage.id, target.id));
    images.push({ id: entry.code, state: "completed" });
  }
  for (const entry of skips) {
    const target = targetByImageId.get(entry.imageId)!;
    await getDb(txDb)
      .update(photoRunImage)
      .set({
        state: "skipped",
        outcome: "skipped",
        skipReason: entry.reason,
        commitReceipt: { groupKey, inputFingerprint },
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(photoRunImage.id, target.id));
    images.push({ id: entry.code, state: "skipped" });
  }
  return images;
}

/** Bump counters and complete only after every reviewable photo is settled. */
async function completeRunIfDone(
  txDb: Database,
  scope: RunScope,
  importedDelta: number,
  skippedDelta: number,
  now: Date,
): Promise<boolean> {
  const [pendingRow] = await getDb(txDb)
    .select({ pending: count() })
    .from(photoRunImage)
    .where(
      and(
        eq(photoRunImage.runId, scope.public.runId),
        inArray(photoRunImage.state, ["pending", "unresolved"]),
      ),
    );
  const runCompletes = (pendingRow?.pending ?? 0) === 0;

  // Two full `.set()` calls rather than one conditionally-built object: the
  // counter bump columns need `sql` increments, whose type only unifies with
  // drizzle's `.set()` overload inline, not through a separately typed
  // intermediate record.
  if (runCompletes) {
    await getDb(txDb)
      .update(runTable)
      .set({
        imported: sql`${runTable.imported} + ${importedDelta}`,
        skipped: sql`${runTable.skipped} + ${skippedDelta}`,
        updatedAt: now,
        status: "completed",
        endedAt: now,
      })
      .where(eq(runTable.id, scope.public.runId));
    await queueRunSummary(txDb, scope.public.runId);
  } else {
    await getDb(txDb)
      .update(runTable)
      .set({
        imported: sql`${runTable.imported} + ${importedDelta}`,
        skipped: sql`${runTable.skipped} + ${skippedDelta}`,
        updatedAt: now,
      })
      .where(eq(runTable.id, scope.public.runId));
  }

  await recordChange(txDb, { kind: "source", categories: ["run"] });
  return runCompletes;
}

async function doCommit(
  tx: DrizzleTransaction,
  servicesFor: KernelServicesFor,
  scope: RunScope,
  input: CommitPhotoGroupInput,
  actor: ActorContext,
  fingerprint: string,
  exactRetry: boolean,
  proposalRevision?: Pick<
    typeof photoGroupProposal.$inferSelect,
    "id" | "updatedAt"
  >,
): Promise<CommitPhotoGroupOutput> {
  const txDb = databaseForTransaction(tx);
  const skip = input.skip ?? [];
  const imageIds = await resolveAllOrThrow(txDb, "image", [
    ...input.images.map((image) => image.id),
    ...skip.map((image) => image.id),
  ]);
  const attaches: ResolvedAttach[] = input.images.map((image, index) => ({
    code: image.id,
    imageId: imageIds[index]!,
    purpose: image.purpose,
  }));
  const skips: ResolvedSkip[] = skip.map((image, index) => ({
    code: image.id,
    imageId: imageIds[input.images.length + index]!,
    reason: image.reason,
  }));

  // Lock order: moneyLock (when touching Products/Inventory) -> Run row ->
  // targets -> Products. Acquiring `moneyLock` before locking the Run row
  // avoids a lock-order inversion with Product/Inventory mutations that take
  // `moneyLock` first. `proposePhotoGroups` also locks the Run row before
  // validating targets, so proposal saves cannot interleave with a commit.
  if (groupTouchesProduct(input)) await acquireMoneyLock(tx);
  const [lockedRun] = await getDb(txDb)
    .select({ status: runTable.status })
    .from(runTable)
    .where(eq(runTable.id, scope.public.runId))
    .for("update");
  const runStatus = lockedRun?.status ?? scope.public.status;

  const { targetByImageId, allReplayed } = await lockTargets(
    txDb,
    scope,
    attaches,
    skips,
    input.groupKey,
    runStatus,
    fingerprint,
    exactRetry,
  );
  if (allReplayed) {
    return buildReplayOutput(scope, input, attaches, skips, targetByImageId);
  }

  // A photo run stopped for review can still accept the human's decision on
  // its unresolved targets. Other terminal states permit only exact replay.
  if (runStatus !== "running" && runStatus !== "needs_review") {
    throw new Error(
      `Photo-inventory run ${scope.public.shortcode} is not open for review (status: ${runStatus})`,
    );
  }
  const reviewScopeSchema = z.object({
    candidateScopeImageIds: z.array(z.string()).optional(),
  });
  const extractScopeCodes = (review: unknown): string[] => {
    const parsed = reviewScopeSchema.safeParse(review);
    return parsed.success ? (parsed.data.candidateScopeImageIds ?? []) : [];
  };
  const runId = scope.public.runId;
  const [current] = await getDb(txDb)
    .select({
      updatedAt: photoGroupProposal.updatedAt,
      state: photoGroupProposal.state,
      images: photoGroupProposal.images,
      review: photoGroupProposal.review,
    })
    .from(photoGroupProposal)
    .where(
      and(
        eq(photoGroupProposal.runId, runId),
        eq(photoGroupProposal.groupKey, input.groupKey),
        proposalRevision && eq(photoGroupProposal.id, proposalRevision.id),
      ),
    );
  if (
    proposalRevision &&
    (!current ||
      current.state !== "proposed" ||
      current.updatedAt.getTime() !== proposalRevision.updatedAt.getTime())
  )
    throw new Error(
      "Photo group review changed; reload before approving this group",
    );
  const storedReview = current?.review;

  // A skip-only group (e.g. a discarded proposal) touches no Product: it must
  // not mint a `create` Product nobody will ever see.
  let productShortcodeStr: string | undefined;
  let inventoryShortcodeStr: string | undefined;
  let fieldSuggestions: CommitPhotoGroupOutput["fieldSuggestions"];
  if (groupTouchesProduct(input)) {
    if (
      input.product.kind === "create" &&
      attaches.length > 0 &&
      attaches.every((entry) => entry.purpose === "label")
    )
      throw new Error(LABEL_ONLY);
    // Direct commits can use a stored draft's lineage when they attach one of
    // its photos. A caller's group key or review payload alone grants no veto.
    const attachedIds = new Set(attaches.map(({ imageId }) => imageId));
    const lineageCodes =
      current?.state === "proposed" &&
      (proposalRevision ||
        current.images.some(({ imageId }) => attachedIds.has(imageId)))
        ? extractScopeCodes(storedReview)
        : [];
    const lineageRows = lineageCodes.length
      ? await getDb(txDb)
          .select({ imageId: photoRunImage.imageId })
          .from(photoRunImage)
          .innerJoin(imageTable, eq(imageTable.id, photoRunImage.imageId))
          .where(
            and(
              eq(photoRunImage.runId, runId),
              inArray(imageTable.shortcode, lineageCodes),
            ),
          )
      : [];
    const lineageIds = [
      ...new Set([
        ...attachedIds,
        ...lineageRows.map(({ imageId }) => imageId),
      ]),
    ];
    const vetoedProductIds = vetoedProductIdsFor(
      await loadPhotoProductVetoes(txDb, runId, lineageIds),
      lineageIds,
    );
    const resolved = await resolveProduct(
      tx,
      txDb,
      servicesFor,
      input,
      actor,
      vetoedProductIds,
    );
    productShortcodeStr = resolved.id;
    fieldSuggestions = resolved.fieldSuggestions;
    const productId = await resolveOrThrow(
      txDb,
      "product",
      productShortcodeStr,
    );
    await assertPhotoSizeAgrees(
      txDb,
      productId,
      attaches,
      input.groupKey,
      storedReview,
    );
    inventoryShortcodeStr = await receiveInventory(
      tx,
      txDb,
      scope,
      input,
      productId,
      actor,
    );
    await attachImages(txDb, attaches, productShortcodeStr, actor);
    await recordDistinctFromVetoedProducts(txDb, actor, {
      productId,
      vetoedProductIds,
    });
    await convergePhysicalCopyAcquisitionLinks(tx, [productId], actor);
    await reconsiderRetainedImportProductsForProductsAfterCommit(tx, actor, [
      productId,
    ]);
  }
  const now = new Date();
  const images = await markTargets(
    txDb,
    input.groupKey,
    fingerprint,
    attaches,
    skips,
    targetByImageId,
    productShortcodeStr,
    inventoryShortcodeStr,
    now,
    fieldSuggestions,
  );
  const runCompletes = await completeRunIfDone(
    txDb,
    scope,
    attaches.length > 0 ? 1 : 0,
    skips.length,
    now,
  );

  return commitPhotoGroupOutput.parse({
    runId: scope.public.shortcode,
    groupKey: input.groupKey,
    outcome: "committed",
    productId: productShortcodeStr,
    inventoryId: inventoryShortcodeStr,
    fieldSuggestions,
    images,
    runStatus: runCompletes ? "completed" : runStatus,
  });
}

const groupTouchesProduct = (input: CommitPhotoGroupInput): boolean =>
  input.images.length > 0;

export async function commitPhotoGroup(
  db: Database,
  servicesFor: KernelServicesFor,
  rawInput: z.input<typeof commitPhotoGroupInput>,
  actor: ActorContext,
  proposalRevision?: Pick<
    typeof photoGroupProposal.$inferSelect,
    "id" | "updatedAt"
  >,
  settle?: (txDb: Database, result: CommitPhotoGroupOutput) => Promise<void>,
): Promise<CommitPhotoGroupOutput> {
  const input = commitPhotoGroupInput.parse(rawInput);
  if (!groupTouchesProduct(input) && input.inventory)
    throw new Error("A group with no attached photo cannot receive Inventory");
  if (groupTouchesProduct(input)) assertPhotoGroupReviewIntent(input);
  const concern = effectivePhotoGroupConcern(input.review?.unresolvedReason);
  if (groupTouchesProduct(input) && concern) throw new Error(concern);
  const scope = await loadRunScopeByShortcode(db, input.runId);
  assertRunCapability(scope.public.purpose, "photo_commit");
  // NOT gated on `status === "running"` here: a crash-window retry (see
  // `executeLeasedOperation`) can legitimately arrive after the SAME commit
  // already flipped the run to `completed`, and must still resolve as a
  // replay. `doCommit` enforces "running" only for genuinely new work.

  const fingerprint = await photoGroupBusinessFingerprint(input);
  try {
    return await executeLeasedOperation(
      db,
      {
        runId: scope.public.runId,
        operationId: `photo-group:${input.groupKey}`,
        kind: "commit_photo_group",
        payload: input,
        retryFailedWithChangedInput: async () =>
          !(await committedGroupTargets(db, scope, input.groupKey)).length,
      },
      ({ exactRetry }) =>
        withTransaction(db, async (tx) => {
          const result = await doCommit(
            tx,
            servicesFor,
            scope,
            input,
            actorInRun(actor, runEntityId.parse(scope.public.runId)),
            fingerprint,
            exactRetry,
            proposalRevision,
          );
          await settle?.(databaseForTransaction(tx), result);
          return result;
        }),
    );
  } catch (error) {
    if (!(error instanceof PhotoProductIdentityConflict)) throw error;
    return commitPhotoGroupOutput.parse({
      runId: scope.public.shortcode,
      groupKey: input.groupKey,
      outcome: "conflict",
      images: [],
      conflict: { existingProductIds: error.existingProductIds },
      runStatus: scope.public.status,
    });
  }
}
