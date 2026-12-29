import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
import * as wardrobe from "@cubby/schemas/wardrobe";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { withStagedUploads } from "~/domains/image/server/repo/staged-upload-promotion";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLocks } from "~/server/db/advisory-lock";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityLink,
  image,
  inventorySet,
  inventoryShelfWriteReceipt,
  product,
  productFit,
  productUse,
} from "~/server/db/schema";
import { restoreEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  liveLinks,
  replaceLinkSet,
} from "~/server/generic/entity-links/repo/entity-links";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import {
  publicWardrobeFit,
  readAvailableWardrobeStock,
  readOwnedWardrobeStock,
  readWardrobeLooks,
  requireWardrobeMember,
  wardrobeConflict,
} from "./wardrobe-read";

const id = z.uuid();
const fitBefore = z.object({
  verdict: wardrobe.productFitVerdict,
  updatedAt: z.coerce.date(),
});
const linkState = z.object({ id, productId: id });
const lookBefore = z.object({
  name: z.string(),
  inspirationImageId: id.nullable(),
  updatedAt: z.coerce.date(),
  links: z.array(linkState),
});
const inverseSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("wardrobeFit"),
    memberId: id,
    id,
    productId: id,
    revision: id,
    before: fitBefore.nullable(),
  }),
  z.object({ kind: z.literal("wardrobeUse"), memberId: id, ids: z.array(id) }),
  z.object({
    kind: z.literal("wardrobeLook"),
    memberId: id,
    id,
    revision: id,
    before: lookBefore.nullable(),
    expectedLinks: z.array(linkState),
  }),
]);
type Inverse = z.infer<typeof inverseSchema>;
type Member = Awaited<ReturnType<typeof requireWardrobeMember>>;

const changes = (tx: DrizzleTransaction) =>
  recordChange(tx, { kind: "source", categories: ["product", "inventorySet"] });
const stale = () =>
  wardrobeConflict(
    "The wardrobe records changed after this action. Refresh them and try again.",
  );
const authored = () =>
  wardrobeConflict("Only the original author can change this wardrobe record.");

function receiptKey(actor: ActorContext, requestId: string) {
  return and(
    eq(inventoryShelfWriteReceipt.userId, actor.userId),
    eq(inventoryShelfWriteReceipt.requestId, requestId),
  );
}

async function readReceipt(
  tx: DrizzleTransaction,
  actor: ActorContext,
  requestId: string,
  fingerprint: string,
) {
  await advisoryXactLocks(tx, "wardrobe", [
    `receipt/${actor.userId}/${requestId.toLowerCase()}`,
  ]);
  const [receipt] = await tx
    .select()
    .from(inventoryShelfWriteReceipt)
    .where(receiptKey(actor, requestId));
  if (receipt && receipt.fingerprint !== fingerprint)
    throw wardrobeConflict(
      "That action ID already belongs to a different change.",
    );
  return receipt;
}

async function writeReceipt(
  tx: DrizzleTransaction,
  actor: ActorContext,
  requestId: string,
  fingerprint: string,
  result: unknown,
  inverse: Inverse | null,
) {
  await tx.insert(inventoryShelfWriteReceipt).values({
    userId: actor.userId,
    requestId,
    fingerprint,
    result: jsonSnapshot.parse(result),
    inverse: inverse ? jsonSnapshot.parse(inverseSchema.parse(inverse)) : null,
  });
}

async function exactProducts(
  tx: DrizzleTransaction,
  codes: ProductShortcode[],
) {
  const distinct = [...new Set(codes)];
  const rows = await tx
    .select({ id: product.id, shortcode: product.shortcode })
    .from(product)
    .where(and(notDeleted(product), inArray(product.shortcode, distinct)))
    .orderBy(product.id)
    .for("share");
  if (rows.length !== distinct.length)
    throw wardrobeConflict(
      "A selected variant is no longer available. Refresh Wardrobe.",
    );
  return rows;
}

async function lockReferencedProducts(
  tx: DrizzleTransaction,
  ids: ProductId[],
) {
  const distinct = [...new Set(ids)];
  if (!distinct.length) return;
  const rows = await tx
    .select({ id: product.id })
    .from(product)
    .where(and(inArray(product.id, distinct), notDeleted(product)))
    .orderBy(product.id)
    .for("share");
  if (rows.length !== distinct.length) throw stale();
}

async function assertOwnStock(
  tx: DrizzleTransaction,
  member: Member,
  products: ProductId[],
  availability: "owned" | "available" = "owned",
) {
  const readStock =
    availability === "available"
      ? readAvailableWardrobeStock
      : readOwnedWardrobeStock;
  const stock = await readStock(tx, [member.shortcode], {
    productIds: products,
  });
  const available = new Set(stock.map(({ productId }) => productId));
  if (products.some((productId) => !available.has(productId)))
    throw wardrobeConflict(
      "A selected piece is no longer in your wardrobe. Refresh or swap it before continuing.",
    );
}

export async function setWardrobeProductFit(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.setProductFitInput>,
) {
  const { actionId, productId, verdict } = input;
  return withTransaction(db, async (tx) => {
    const member = await requireWardrobeMember(tx, actor);
    const fingerprint = await sha256CanonicalJson(
      jsonSnapshot.parse({
        kind: "wardrobeFit",
        memberId: member.id,
        productId,
        verdict,
      }),
    );
    const receipt = await readReceipt(tx, actor, actionId, fingerprint);
    if (receipt) return wardrobe.setProductFitOut.parse(receipt.result);

    const [variant] = await exactProducts(tx, [productId]);
    if (!variant) throw stale();
    await advisoryXactLocks(tx, "wardrobe", [`fit/${member.id}/${variant.id}`]);
    const [current] = await tx
      .select()
      .from(productFit)
      .where(
        and(
          eq(productFit.productId, variant.id),
          eq(productFit.memberId, member.id),
          notDeleted(productFit),
        ),
      )
      .for("update");
    if (current && current.authorUserId !== actor.userId) throw authored();
    const now = new Date();
    const revision = crypto.randomUUID();
    const readFit = (verdict: wardrobe.ProductFitVerdict, updatedAt: Date) =>
      publicWardrobeFit({
        productCode: variant.shortcode,
        memberCode: member.shortcode,
        memberName: member.name,
        verdict,
        updatedAt,
        canEdit: true,
      });
    if ((current?.verdict ?? null) === verdict) {
      const result = {
        fit: current ? readFit(current.verdict, current.updatedAt) : null,
        undoToken: null,
      };
      await writeReceipt(tx, actor, actionId, fingerprint, result, null);
      return result;
    }
    if (!current && verdict) await assertOwnStock(tx, member, [variant.id]);
    const [row] = current
      ? await tx
          .update(productFit)
          .set({
            verdict: verdict ?? current.verdict,
            updatedAt: now,
            revision,
            deletedAt: verdict === null ? now : null,
          })
          .where(eq(productFit.id, current.id))
          .returning()
      : await tx
          .insert(productFit)
          .values({
            memberId: member.id,
            authorUserId: actor.userId,
            productId: variant.id,
            verdict: wardrobe.productFitVerdict.parse(verdict),
            updatedAt: now,
            revision,
          })
          .returning();
    if (!row) throw stale();
    const result = {
      fit: verdict ? readFit(row.verdict, row.updatedAt) : null,
      undoToken: actionId,
    };
    await writeReceipt(tx, actor, actionId, fingerprint, result, {
      kind: "wardrobeFit",
      memberId: member.id,
      id: row.id,
      productId: variant.id,
      revision,
      before: current
        ? { verdict: current.verdict, updatedAt: current.updatedAt }
        : null,
    });
    await logAuditEntry(tx, actor, {
      entityKind: "product",
      entityId: variant.id,
      action: "update",
      changes: {
        productFit: { from: current?.verdict ?? null, to: verdict },
      },
    });
    await changes(tx);
    return result;
  });
}

export async function logWardrobeProductUse(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.logProductUseInput>,
) {
  const codes = [...new Set(input.productIds)].sort();
  return withTransaction(db, async (tx) => {
    const member = await requireWardrobeMember(tx, actor);
    const fingerprint = await sha256CanonicalJson(
      jsonSnapshot.parse({
        kind: "wardrobeUse",
        memberId: member.id,
        codes,
        localDate: input.localDate,
      }),
    );
    const receipt = await readReceipt(tx, actor, input.actionId, fingerprint);
    if (receipt) return wardrobe.logProductUseOut.parse(receipt.result);
    const products = await exactProducts(tx, codes);
    await assertOwnStock(
      tx,
      member,
      products.map(({ id }) => id),
    );
    const added = await tx
      .insert(productUse)
      .values(
        products.map((variant) => ({
          productId: variant.id,
          memberId: member.id,
          authorUserId: actor.userId,
          localDate: input.localDate,
        })),
      )
      .onConflictDoNothing()
      .returning();
    const byId = new Map(
      products.map((variant) => [
        variant.id,
        parseShortcodeFor("product", variant.shortcode),
      ]),
    );
    const result = {
      recordedProductIds: added.map((row) => byId.get(row.productId)!).sort(),
      undoToken: added.length ? input.actionId : null,
    };
    await writeReceipt(
      tx,
      actor,
      input.actionId,
      fingerprint,
      result,
      added.length
        ? {
            kind: "wardrobeUse",
            memberId: member.id,
            ids: added.map(({ id }) => id),
          }
        : null,
    );
    for (const row of added)
      await logAuditEntry(tx, actor, {
        entityKind: "product",
        entityId: row.productId,
        action: "update",
        changes: { productUse: { from: null, to: row.localDate } },
      });
    if (added.length) await changes(tx);
    return result;
  });
}

async function readSetLinks(tx: DrizzleTransaction, setId: string) {
  return tx
    .select({ id: entityLink.id, productId: entityLink.toEntityId })
    .from(entityLink)
    .where(
      and(eq(entityLink.fromEntityId, setId), liveLinks("inventorySetProduct")),
    )
    .orderBy(entityLink.id);
}

async function lockOwnedSet(
  tx: DrizzleTransaction,
  actor: ActorContext,
  member: Member,
  where: ReturnType<typeof eq>,
  allowDeleted = false,
) {
  const [set] = await tx
    .select()
    .from(inventorySet)
    .where(and(where, allowDeleted ? undefined : notDeleted(inventorySet)))
    .for("update");
  if (!set) throw wardrobeConflict("That saved look is no longer available.");
  if (set.authorUserId !== actor.userId || set.authorMemberId !== member.id)
    throw authored();
  return set;
}

function beforeLook(
  set: typeof inventorySet.$inferSelect,
  links: z.infer<typeof linkState>[],
) {
  return {
    name: set.name,
    inspirationImageId: set.inspirationImageId,
    updatedAt: set.updatedAt,
    links,
  };
}

const imageByCode = (code: string) =>
  and(eq(image.shortcode, code), notDeleted(image));
async function lockStagedInspiration(
  tx: DrizzleTransaction,
  actor: ActorContext,
  code: string,
) {
  const [row] = await tx
    .select()
    .from(image)
    .where(imageByCode(code))
    .for("update");
  if (
    !row ||
    row.status !== "PENDING" ||
    row.wardrobeUploadUserId !== actor.userId
  )
    throw wardrobeConflict(
      "Upload the selected inspiration image again before sharing it.",
    );
  return row.id;
}

export async function saveWardrobeLook(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.saveWardrobeLookInput>,
) {
  if (input.inspirationImageId && input.shareInspirationImage !== true)
    throw wardrobeConflict(
      "Choose to share the inspiration image before including it.",
    );
  const imageCode = input.shareInspirationImage
    ? input.inspirationImageId
    : null;
  if (input.shareInspirationImage && !imageCode)
    throw wardrobeConflict("Select an inspiration image to share.");

  const fingerprint = await sha256CanonicalJson(
    jsonSnapshot.parse({ kind: "wardrobeLook", ...input }),
  );
  const replay = async (tx: DrizzleTransaction, member: Member) => {
    const receipt = await readReceipt(tx, actor, input.actionId, fingerprint);
    if (!receipt) return null;
    const result = wardrobe.saveWardrobeLookOut.parse(receipt.result);
    if (result.look.authorMemberId !== member.shortcode) throw authored();
    return result;
  };
  const preflight = (checkImage: boolean) =>
    withTransaction(db, async (tx) => {
      const member = await requireWardrobeMember(tx, actor);
      const result = await replay(tx, member);
      if (!result && checkImage && imageCode) {
        if (input.id)
          await lockOwnedSet(
            tx,
            actor,
            member,
            eq(inventorySet.shortcode, input.id),
          );
        await lockStagedInspiration(tx, actor, imageCode);
      }
      return result;
    });
  const previous = imageCode ? await preflight(true) : null;
  if (previous) return previous;

  try {
    return await withStagedUploads(
      db,
      imageCode ? [imageCode] : [],
      { folder: "wardrobe", wardrobeUploadUserId: actor.userId },
      (adopt) =>
        withTransaction(db, async (tx) => {
          const txDb = databaseForTransaction(tx);
          const member = await requireWardrobeMember(tx, actor);
          const prior = await replay(tx, member);
          if (prior) return prior;
          const existing = input.id
            ? await lockOwnedSet(
                tx,
                actor,
                member,
                eq(inventorySet.shortcode, input.id),
              )
            : null;
          const links = existing ? await readSetLinks(tx, existing.id) : [];
          const products = await exactProducts(tx, input.productIds);
          if (products.length !== input.productIds.length)
            throw wardrobeConflict("Choose each variant once per look.");
          const existingIds = new Set(links.map((link) => link.productId));
          await assertOwnStock(
            tx,
            member,
            products
              .filter(({ id }) => !existingIds.has(id))
              .map(({ id }) => id),
            "available",
          );
          let inspirationImageId =
            input.shareInspirationImage === false ||
            input.inspirationImageId === null
              ? null
              : (existing?.inspirationImageId ?? null);
          if (imageCode) {
            inspirationImageId = await lockStagedInspiration(
              tx,
              actor,
              imageCode,
            );
            await adopt(txDb);
            const [adopted] = await tx
              .select({ status: image.status })
              .from(image)
              .where(eq(image.id, parseEntityId("image", inspirationImageId)));
            if (adopted?.status !== "UPLOADED") throw stale();
          }
          const revision = crypto.randomUUID();
          const now = new Date();
          const row = existing
            ? (
                await tx
                  .update(inventorySet)
                  .set({
                    name: input.name,
                    inspirationImageId,
                    revision,
                    updatedAt: now,
                  })
                  .where(eq(inventorySet.id, existing.id))
                  .returning()
              )[0]
            : await insertWithShortcode(tx, "inventorySet", {
                name: input.name,
                authorMemberId: member.id,
                authorUserId: actor.userId,
                inspirationImageId,
                revision,
              });
          if (!row) throw stale();
          await replaceLinkSet(
            tx,
            "inventorySetProduct",
            row.id,
            products.map(({ id }) => id),
          );
          const expectedLinks = await readSetLinks(tx, row.id);
          const [look] = (
            await readWardrobeLooks(txDb, actor, {}, row.shortcode)
          ).looks;
          if (!look) throw stale();
          const result = { look, undoToken: input.actionId };
          await writeReceipt(tx, actor, input.actionId, fingerprint, result, {
            kind: "wardrobeLook",
            memberId: member.id,
            id: row.id,
            revision,
            before: existing ? beforeLook(existing, links) : null,
            expectedLinks,
          });
          await logAuditEntry(tx, actor, {
            entityKind: "inventorySet",
            entityId: row.id,
            action: existing ? "update" : "create",
            changes: {
              name: { from: existing?.name ?? null, to: row.name },
              products: {
                from: links.map((link) => link.productId),
                to: expectedLinks.map((link) => link.productId),
              },
              inspirationImage: {
                from: existing?.inspirationImageId ?? null,
                to: inspirationImageId,
              },
            },
          });
          await changes(tx);
          return result;
        }),
    );
  } catch (error) {
    // Another attempt may have adopted the same staging key while this one
    // was copying it. Return the committed result if that attempt finished.
    if (imageCode) {
      const prior = await preflight(false);
      if (prior) return prior;
    }
    throw error;
  }
}

export async function deleteWardrobeLook(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.deleteWardrobeLookInput>,
) {
  const { actionId, id: lookId } = input;
  return withTransaction(db, async (tx) => {
    const member = await requireWardrobeMember(tx, actor);
    const fingerprint = await sha256CanonicalJson(
      jsonSnapshot.parse({
        kind: "wardrobeLookDelete",
        memberId: member.id,
        lookId,
      }),
    );
    const receipt = await readReceipt(tx, actor, actionId, fingerprint);
    if (receipt) return wardrobe.deleteWardrobeLookOut.parse(receipt.result);

    const set = await lockOwnedSet(
      tx,
      actor,
      member,
      eq(inventorySet.shortcode, lookId),
    );
    const links = await readSetLinks(tx, set.id);
    const now = new Date();
    const revision = crypto.randomUUID();
    await replaceLinkSet(tx, "inventorySetProduct", set.id, []);
    await tx
      .update(inventorySet)
      .set({ deletedAt: now, updatedAt: now, revision })
      .where(eq(inventorySet.id, set.id));
    const result = { undoToken: actionId };
    await writeReceipt(tx, actor, actionId, fingerprint, result, {
      kind: "wardrobeLook",
      memberId: member.id,
      id: set.id,
      revision,
      before: beforeLook(set, links),
      expectedLinks: [],
    });
    await cascadeRemoval(tx, {
      entity: "inventorySet",
      ids: [set.id],
      audit: { actor },
      counts: { piecesRemoved: { [set.id]: links.length } },
    });
    await changes(tx);
    return result;
  });
}

async function undoFit(
  tx: DrizzleTransaction,
  actor: ActorContext,
  member: Member,
  inverse: Extract<Inverse, { kind: "wardrobeFit" }>,
) {
  const productId = parseEntityId("product", inverse.productId);
  await lockReferencedProducts(tx, [productId]);
  await advisoryXactLocks(tx, "wardrobe", [`fit/${member.id}/${productId}`]);
  const [row] = await tx
    .select()
    .from(productFit)
    .where(eq(productFit.id, inverse.id))
    .for("update");
  if (
    !row ||
    row.revision !== inverse.revision ||
    row.memberId !== member.id ||
    row.authorUserId !== actor.userId
  )
    throw stale();
  if (inverse.before && row.deletedAt) {
    const [another] = await tx
      .select({ id: productFit.id })
      .from(productFit)
      .where(
        and(
          eq(productFit.memberId, member.id),
          eq(productFit.productId, productId),
          notDeleted(productFit),
        ),
      );
    if (another) throw stale();
  }
  const now = new Date();
  await tx
    .update(productFit)
    .set({
      verdict: inverse.before?.verdict ?? row.verdict,
      deletedAt: inverse.before ? null : now,
      updatedAt: inverse.before?.updatedAt ?? now,
      revision: crypto.randomUUID(),
    })
    .where(eq(productFit.id, row.id));
  await logAuditEntry(tx, actor, {
    entityKind: "product",
    entityId: productId,
    action: "update",
    changes: {
      productFit: {
        from: row.deletedAt ? null : row.verdict,
        to: inverse.before?.verdict ?? null,
      },
    },
  });
}

async function undoUse(
  tx: DrizzleTransaction,
  actor: ActorContext,
  member: Member,
  inverse: Extract<Inverse, { kind: "wardrobeUse" }>,
) {
  const rows = await tx
    .update(productUse)
    .set({ deletedAt: new Date() })
    .where(
      and(
        inArray(productUse.id, inverse.ids),
        eq(productUse.authorUserId, actor.userId),
        eq(productUse.memberId, member.id),
        notDeleted(productUse),
      ),
    )
    .returning();
  if (rows.length !== inverse.ids.length) throw stale();
  for (const row of rows)
    await logAuditEntry(tx, actor, {
      entityKind: "product",
      entityId: row.productId,
      action: "update",
      changes: { productUse: { from: row.localDate, to: null } },
    });
}

async function undoLook(
  tx: DrizzleTransaction,
  actor: ActorContext,
  member: Member,
  inverse: Extract<Inverse, { kind: "wardrobeLook" }>,
) {
  const set = await lockOwnedSet(
    tx,
    actor,
    member,
    eq(inventorySet.id, parseEntityId("inventorySet", inverse.id)),
    true,
  );
  const links = await readSetLinks(tx, set.id);
  if (
    set.revision !== inverse.revision ||
    links.length !== inverse.expectedLinks.length ||
    links.some(
      (link, index) =>
        link.id !== inverse.expectedLinks[index]?.id ||
        link.productId !== inverse.expectedLinks[index]?.productId,
    )
  )
    throw stale();
  const before = inverse.before;
  if (before) {
    await lockReferencedProducts(
      tx,
      before.links.map(({ productId }) => parseEntityId("product", productId)),
    );
    if (before.inspirationImageId) {
      const [existing] = await tx
        .select({ id: image.id })
        .from(image)
        .where(
          and(
            eq(image.id, parseEntityId("image", before.inspirationImageId)),
            notDeleted(image),
            eq(image.status, "UPLOADED"),
          ),
        )
        .for("share");
      if (!existing) throw stale();
    }
    const retained = new Set(before.links.map(({ id }) => id));
    const removed = links
      .filter((link) => !retained.has(link.id))
      .map(({ id }) => id);
    if (removed.length)
      await tx
        .update(entityLink)
        .set({ deletedAt: new Date() })
        .where(inArray(entityLink.id, removed));
    const live = new Set(links.map(({ id }) => id));
    const restored = before.links.filter((link) => !live.has(link.id));
    if (restored.length) {
      const rows = await tx
        .update(entityLink)
        .set({ deletedAt: null })
        .where(
          and(
            inArray(
              entityLink.id,
              restored.map(({ id }) => id),
            ),
            eq(entityLink.fromEntityId, set.id),
            eq(entityLink.kind, "inventorySetProduct"),
            sql`${entityLink.deletedAt} IS NOT NULL`,
          ),
        )
        .returning({ id: entityLink.id, productId: entityLink.toEntityId });
      if (
        rows.length !== restored.length ||
        rows.some(
          (row) =>
            !restored.some(
              (link) => row.id === link.id && row.productId === link.productId,
            ),
        )
      )
        throw stale();
    }
    if (set.deletedAt) await restoreEntityIdentities(tx, [set.id]);
    await tx
      .update(inventorySet)
      .set({
        name: before.name,
        inspirationImageId: before.inspirationImageId,
        updatedAt: before.updatedAt,
        revision: crypto.randomUUID(),
        deletedAt: null,
      })
      .where(eq(inventorySet.id, set.id));
  } else {
    const now = new Date();
    await replaceLinkSet(tx, "inventorySetProduct", set.id, []);
    await tx
      .update(inventorySet)
      .set({ deletedAt: now, revision: crypto.randomUUID(), updatedAt: now })
      .where(eq(inventorySet.id, set.id));
    await cascadeRemoval(tx, {
      entity: "inventorySet",
      ids: [set.id],
      audit: { actor },
      counts: { piecesRemoved: { [set.id]: links.length } },
    });
    return;
  }
  await logAuditEntry(tx, actor, {
    entityKind: "inventorySet",
    entityId: set.id,
    action: "update",
    changes: {
      name: { from: set.deletedAt ? null : set.name, to: before?.name ?? null },
      products: {
        from: links.map((link) => link.productId),
        to: before?.links.map((link) => link.productId) ?? [],
      },
      inspirationImage: {
        from: set.inspirationImageId,
        to: before?.inspirationImageId ?? null,
      },
    },
  });
}

export async function undoWardrobe(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.undoWardrobeInput>,
) {
  return withTransaction(db, async (tx) => {
    const member = await requireWardrobeMember(tx, actor);
    const key = receiptKey(actor, input.undoToken);
    const [receipt] = await tx
      .select()
      .from(inventoryShelfWriteReceipt)
      .where(key)
      .for("update");
    const inverse = inverseSchema.safeParse(receipt?.inverse);
    if (!inverse.success || inverse.data.memberId !== member.id)
      return { undone: false };
    switch (inverse.data.kind) {
      case "wardrobeFit":
        await undoFit(tx, actor, member, inverse.data);
        break;
      case "wardrobeUse":
        await undoUse(tx, actor, member, inverse.data);
        break;
      case "wardrobeLook":
        await undoLook(tx, actor, member, inverse.data);
        break;
    }
    await tx
      .update(inventoryShelfWriteReceipt)
      .set({ inverse: null })
      .where(key);
    await changes(tx);
    return { undone: true };
  });
}
