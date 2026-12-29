import { entityRefKey, type EntityRef } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import type {
  EntityDisplayImagesOutput,
  SetCoverPreferenceInput,
  SetImageHiddenInput,
  SetImageSubjectsInput,
  SetShipmentItemsInput,
} from "@cubby/schemas/entity-media";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  imageUrlSummary,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { and, eq, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  isTransaction,
  unwrapDb,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  entityHiddenImage,
  entityIdentity,
  entityImagePreference,
  imageSubject,
  ledgerParty,
  product,
  shipmentItem,
  user,
} from "~/server/db/schema";
import {
  resolveEntityDisplayImageChainDetailed,
  resolvePublicEntityDisplayImages,
} from "~/server/entity-kernel/repo/entity-display-image";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

/**
 * Explicit member avatar precedence shared across Connections, detail activity,
 * and batch display-image reads: a canonical resolved cover wins when present,
 * and a linked `User.image` fills the slot when the member has no cover image
 * (without turning account avatars into gallery evidence).
 */
export function mergeMemberAvatarFallbacks(
  covers: ReadonlyMap<string, ImageUrlSummary>,
  avatars: readonly { code: string; url: string | null }[],
): Map<string, ImageUrlSummary> {
  const merged = new Map(covers);
  for (const avatar of avatars) {
    const key = entityRefKey("ledgerParty", avatar.code);
    if (merged.has(key)) continue;
    const parsed = imageUrlSummary.safeParse({ url: avatar.url });
    if (parsed.success) merged.set(key, parsed.data);
  }
  return merged;
}

/**
 * Resolve public display images for `refs` together with linked member user
 * avatars so every identity surface shares one cover/avatar precedence rule.
 */
export async function resolvePublicEntityDisplayImagesWithAvatars(
  db: Database | DrizzleTransaction,
  refs: readonly EntityRef[],
): Promise<Map<string, ImageUrlSummary>> {
  const uniqueRefs = [
    ...new Map(
      refs.map((ref) => [entityRefKey(ref.entityKind, ref.entityId), ref]),
    ).values(),
  ];
  if (uniqueRefs.length === 0) return new Map();
  const partyCodes = [
    ...new Set(
      uniqueRefs.flatMap((ref) =>
        ref.entityKind === "ledgerParty" ? [ref.entityId] : [],
      ),
    ),
  ];
  const [covers, avatars] = await Promise.all([
    resolvePublicEntityDisplayImages(db, uniqueRefs),
    partyCodes.length > 0
      ? unwrapDb(db)
          .select({ code: ledgerParty.shortcode, url: user.image })
          .from(ledgerParty)
          .innerJoin(user, eq(ledgerParty.userId, user.id))
          .where(
            and(
              inArray(ledgerParty.shortcode, partyCodes),
              notDeleted(ledgerParty),
            ),
          )
      : [],
  ]);
  return mergeMemberAvatarFallbacks(covers, avatars);
}

/**
 * The shared resolver joins public codes to identities in the same SQL read
 * as image selection. Missing, deleted, foreign, and external refs remain
 * explicit nulls so a bad link cannot erase neighboring thumbnails.
 */
export async function getEntityDisplayImages(
  db: Database | DrizzleTransaction,
  refs: readonly EntityRef[],
): Promise<EntityDisplayImagesOutput> {
  const uniqueRefs = [
    ...new Map(
      refs.map((ref) => [entityRefKey(ref.entityKind, ref.entityId), ref]),
    ).values(),
  ];
  const images = await resolvePublicEntityDisplayImagesWithAvatars(
    db,
    uniqueRefs,
  );
  return Object.fromEntries(
    uniqueRefs.map((ref) => {
      const key = entityRefKey(ref.entityKind, ref.entityId);
      return [key, images.get(key) ?? null];
    }),
  );
}

async function resolvePublicEntityId(
  db: Database | DrizzleTransaction,
  ref: EntityRef,
): Promise<string> {
  const kind = shortcodeEntities.find((entity) => entity === ref.entityKind);
  if (!kind) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Entity ${ref.entityKind} does not support media curation`,
    );
  }
  const id = await resolveLiveShortcode(db, ref.entityId, kind);
  if (!id) {
    throw createAppError(
      "REFERENCED_RECORD_MISSING",
      `Record ${ref.entityKind} ${ref.entityId} was not found`,
    );
  }
  return id;
}

/**
 * Resolve a record for a gallery-curation write. A Product's row lock is the
 * one automatic cover publication takes (`publishProductCoverLookup`), so an
 * explicit cover or hide choice and a late catalog cover serialize instead of
 * both passing the gallery fingerprint check.
 */
async function lockCuratedEntityId(
  tx: DrizzleTransaction,
  ref: EntityRef,
): Promise<string> {
  if (ref.entityKind === "inventorySet")
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Change look inspiration through the Wardrobe save.",
    );
  const entityId = await resolvePublicEntityId(tx, ref);
  // Hide and pin use separate tables. Serialize both on the same root
  // before testing eligibility, even if neither preference exists yet.
  const [locked] =
    ref.entityKind !== "product"
      ? await unwrapDb(tx)
          .select({ id: entityIdentity.id })
          .from(entityIdentity)
          .where(
            and(eq(entityIdentity.id, entityId), notDeleted(entityIdentity)),
          )
          .for("no key update")
      : await unwrapDb(tx)
          .select({ id: product.id })
          .from(product)
          .where(
            and(
              eq(product.id, parseEntityId("product", entityId)),
              notDeleted(product),
            ),
          )
          .for("update");
  if (!locked) {
    throw createAppError(
      "REFERENCED_RECORD_MISSING",
      `Record ${ref.entityKind} ${ref.entityId} was not found`,
    );
  }
  return entityId;
}

/** Set root-local cover preference: auto, pinned to an eligible candidate, or explicit none. */
export async function setEntityCoverPreference(
  db: Database | DrizzleTransaction,
  input: SetCoverPreferenceInput,
): Promise<{ ok: true }> {
  await withTransactionOn(db, async (tx) => {
    const entityId = await lockCuratedEntityId(tx, input.entity);
    if (input.mode === "auto") {
      await unwrapDb(tx)
        .delete(entityImagePreference)
        .where(eq(entityImagePreference.entityId, entityId));
    } else if (input.mode === "none") {
      await unwrapDb(tx)
        .insert(entityImagePreference)
        .values({
          entityId,
          entityKind: input.entity.entityKind,
          coverMode: "none",
          coverImageId: null,
        })
        .onConflictDoUpdate({
          target: entityImagePreference.entityId,
          set: { coverMode: "none", coverImageId: null, updatedAt: new Date() },
        });
    } else {
      const imageCode = input.imageId;
      if (!imageCode) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Pinned cover mode requires imageId",
        );
      }
      const imageId = await resolveOrThrow(tx, "image", imageCode);
      // Validate that the requested image is an eligible candidate for this record.
      const chain = await resolveEntityDisplayImageChainDetailed(tx, {
        entityKind: input.entity.entityKind,
        entityId,
      });
      const candidate = chain.images.find(
        (entry) => entry.image.id === imageCode && !entry.hidden,
      );
      if (!candidate) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Image ${imageCode} is not an eligible cover candidate for ${input.entity.entityKind} ${input.entity.entityId}`,
        );
      }
      await unwrapDb(tx)
        .insert(entityImagePreference)
        .values({
          entityId,
          entityKind: input.entity.entityKind,
          coverMode: "pinned",
          coverImageId: imageId,
        })
        .onConflictDoUpdate({
          target: entityImagePreference.entityId,
          set: {
            coverMode: "pinned",
            coverImageId: imageId,
            updatedAt: new Date(),
          },
        });
    }
    await recordChange(tx, {
      kind: "source",
      categories: ["image", "relatedData"],
    });
  });
  return { ok: true };
}

/** Hide or unhide an image on one root record without detaching it from its owner. */
export async function setEntityImageHidden(
  db: Database | DrizzleTransaction,
  input: SetImageHiddenInput,
): Promise<{ ok: true }> {
  await withTransactionOn(db, async (tx) => {
    const entityId = await lockCuratedEntityId(tx, input.entity);
    const imageId = await resolveOrThrow(tx, "image", input.imageId);
    if (input.hidden) {
      await unwrapDb(tx)
        .insert(entityHiddenImage)
        .values({
          entityId,
          entityKind: input.entity.entityKind,
          imageId,
        })
        .onConflictDoNothing();
      // Clear a pinned cover pointing at the newly hidden image.
      await unwrapDb(tx)
        .delete(entityImagePreference)
        .where(
          and(
            eq(entityImagePreference.entityId, entityId),
            eq(entityImagePreference.coverImageId, imageId),
          ),
        );
    } else {
      await unwrapDb(tx)
        .delete(entityHiddenImage)
        .where(
          and(
            eq(entityHiddenImage.entityId, entityId),
            eq(entityHiddenImage.imageId, imageId),
          ),
        );
    }
    await recordChange(tx, {
      kind: "source",
      categories: ["image", "relatedData"],
    });
  });
  return { ok: true };
}

/** Replace per-image subject tags for scoping multi-subject events (e.g. GardenEntry, Meal). */
export async function setImageSubjectAssociations(
  db: Database | DrizzleTransaction,
  input: SetImageSubjectsInput,
): Promise<{ ok: true }> {
  await withTransactionOn(db, async (tx) => {
    const imageId = await resolveOrThrow(tx, "image", input.imageId);
    const resolvedSubjects: Array<{
      subjectEntityId: string;
      subjectEntityKind: EntityRef["entityKind"];
    }> = [];
    const seen = new Set<string>();
    for (const ref of input.subjects) {
      if (ref.entityKind === "inventorySet")
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Change look inspiration through the Wardrobe save.",
        );
      const subjectEntityId = await resolvePublicEntityId(tx, ref);
      if (seen.has(subjectEntityId)) continue;
      seen.add(subjectEntityId);
      resolvedSubjects.push({
        subjectEntityId,
        subjectEntityKind: ref.entityKind,
      });
    }
    await unwrapDb(tx)
      .delete(imageSubject)
      .where(eq(imageSubject.imageId, imageId));
    if (resolvedSubjects.length > 0) {
      await unwrapDb(tx)
        .insert(imageSubject)
        .values(
          resolvedSubjects.map((subject) => ({
            imageId,
            ...subject,
          })),
        );
    }
    await recordChange(tx, {
      kind: "source",
      categories: ["image", "relatedData"],
    });
  });
  return { ok: true };
}

/** Replace parcel-level product items on a Shipment for split-shipment scoping. */
export async function setShipmentItemMemberships(
  db: Database | DrizzleTransaction,
  input: SetShipmentItemsInput,
): Promise<{ ok: true }> {
  const database = isTransaction(db) ? databaseForTransaction(db) : db;
  await withMoneyLock(database, async (tx) => {
    const shipmentId = await resolveOrThrow(tx, "shipment", input.shipmentId);
    const rows: Array<{
      shipmentId: typeof shipmentId;
      productId: Awaited<ReturnType<typeof resolveOrThrow<"product">>>;
      expenseId: Awaited<ReturnType<typeof resolveOrThrow<"expense">>> | null;
      quantity: number | null;
    }> = [];
    const seenProducts = new Set<string>();
    for (const item of input.items) {
      const productId = await resolveOrThrow(tx, "product", item.productId);
      if (seenProducts.has(productId)) continue;
      seenProducts.add(productId);
      const expenseId = item.expenseId
        ? await resolveOrThrow(tx, "expense", item.expenseId)
        : null;
      rows.push({
        shipmentId,
        productId,
        expenseId,
        quantity: item.quantity ?? null,
      });
    }
    await unwrapDb(tx)
      .delete(shipmentItem)
      .where(eq(shipmentItem.shipmentId, shipmentId));
    if (rows.length > 0) {
      await unwrapDb(tx).insert(shipmentItem).values(rows);
    }
    await recordChange(tx, {
      kind: "source",
      categories: ["image", "relatedData"],
    });
  });
  return { ok: true };
}
