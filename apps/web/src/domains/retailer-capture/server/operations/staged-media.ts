import {
  BROWSER_MEDIA_CONTENT_TYPES,
  BROWSER_MEDIA_MAX_BYTES,
} from "@cubby/schemas/browser-companion";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseEntityRef,
  type ImageShortcode,
} from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";

import {
  bindStagedImageUpload,
  linkBoundImageUpload,
  releaseBoundImageUpload,
} from "~/domains/image/server/repo/image-storage";
import { deleteStoredObjects } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { purchase } from "~/server/generated/entity-table-definitions.gen";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { buildCrudServices } from "~/server/http/request-context";

import { ClipRefusal } from "../policy/clip-refusal";
import { withGrantFence, type CaptureMember } from "../repo/grants";
import {
  consumeMediaReservation,
  readMediaReservation,
} from "../repo/media-reservations";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import type { ActiveGrant } from "./capture-endpoint";

export const kernelContext = (db: Database, actor: ActorContext) => ({
  ...buildCrudServices(db),
  db,
  actorContext: actor,
});

/** Create through the kernel (defaults, lifecycle, after-commit effects); the new shortcode. */
export async function kernelCreate(
  db: Database,
  actor: ActorContext,
  entity: "vendorAccount" | "product" | "wishlistItem",
  data: Record<string, unknown>,
): Promise<string> {
  const result = await executeEntity(
    kernelContext(db, actor),
    entityBrowserMutationCommandSchema.parse({
      action: "create",
      entity,
      data,
    }),
  );
  const id = (result as { item?: { id?: unknown } }).item?.id;
  if (typeof id !== "string")
    throw new Error(`Creating a ${entity} returned no id.`);
  return id;
}

/** A staged media target the member may attach to, or null. */
async function attachTarget(
  db: Database,
  member: CaptureMember,
  entityKind: "product" | "purchase" | "project" | "recipe" | "task",
  shortcode: string,
) {
  if (entityKind === "purchase") {
    const [row] = await repositoryQueries(db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(
        and(
          eq(purchase.shortcode, shortcode),
          isNull(purchase.deletedAt),
          memberOwnsPurchase(member),
        ),
      )
      .for("share");
    return row ? parseEntityRef("purchase", row.id) : null;
  }
  const id = await resolveLiveShortcode(db, shortcode, entityKind);
  return id ? parseEntityRef(entityKind, id) : null;
}

const isBrowserMediaType = (contentType: string) =>
  BROWSER_MEDIA_CONTENT_TYPES.some((type) => type === contentType);

/**
 * Attach one staged Browser Companion upload. The upload must be reserved by
 * this member through this browser key and still unconsumed, checked under
 * the live key's fence before any bytes are copied; its stored bytes must
 * match the declared size (at most `BROWSER_MEDIA_MAX_BYTES`) and an allowed
 * type before they are copied to a server-owned key. The reservation is
 * consumed, the target re-authorized and the attachment promoted in one
 * grant-fenced transaction, so a staged key is never attached twice, by
 * another member, or after its key was revoked; a refusal there rolls the
 * attachment back and releases the copy.
 */
export async function attachStagedMedia(
  db: Database,
  grant: Pick<ActiveGrant, "grantId" | "member">,
  actor: ActorContext,
  input: {
    entityKind: "product" | "purchase" | "project" | "recipe" | "task";
    entityId: string;
    uploadId: ImageShortcode;
    sourcePageUrl: string;
  },
  afterLink?: (tx: Database, imageId: ImageShortcode) => Promise<void>,
): Promise<ImageShortcode> {
  const notYours = () =>
    new ClipRefusal(
      "not_found",
      "That upload is not a staged file from this browser.",
    );
  const stagedId = await resolveLiveShortcode(db, input.uploadId, "image");
  if (!stagedId) throw notYours();
  const stagedImageId = parseEntityId("image", stagedId);
  const reservation = await withGrantFence(db, grant, (tx) =>
    readMediaReservation(tx, grant, stagedImageId),
  );
  if (!reservation) throw notYours();
  const bound = await bindStagedImageUpload(db, input.uploadId, {
    entityKind: input.entityKind,
    folder: "browser-companion",
    contentType: reservation.contentType,
    expectedBytes: reservation.byteLength,
    browserKey: {
      userId: grant.member.userId,
      ledgerPartyId: grant.member.ledgerPartyId,
      grantId: grant.grantId,
    },
  });
  let linked: Awaited<ReturnType<typeof linkBoundImageUpload>>;
  try {
    if (
      bound.record.size > BROWSER_MEDIA_MAX_BYTES ||
      !isBrowserMediaType(bound.record.contentType)
    )
      throw new ClipRefusal(
        "invalid_payload",
        "A Browser Companion upload is a JPEG, PNG, WebP or PDF of at most 25 MiB.",
      );
    linked = await withGrantFence(db, grant, async (tx) => {
      if (!(await consumeMediaReservation(tx, grant, bound.stagedImageId)))
        throw new ClipRefusal("conflict", "That upload was already attached.");
      const target = await attachTarget(
        tx,
        grant.member,
        input.entityKind,
        input.entityId,
      );
      if (!target)
        throw new ClipRefusal(
          "not_found",
          `No ${input.entityKind} of yours has that id.`,
        );
      const result = await linkBoundImageUpload(tx, bound, target, {
        ...(input.entityKind === "purchase"
          ? { documentKind: "receipt" as const }
          : {}),
        actor,
        sourcePageUrl: input.sourcePageUrl,
      });
      await afterLink?.(tx, result.imageId);
      return result;
    });
  } catch (error) {
    await releaseBoundImageUpload(db, bound, "failed");
    throw error;
  }
  await releaseBoundImageUpload(
    db,
    bound,
    linked.reused ? "unused" : "attached",
  );
  // SILENT: a replaced cover's object is swept by the pending cull; the
  // attachment itself already committed.
  await deleteStoredObjects(linked.detachedImageKeys).catch(() => undefined);
  return linked.imageId;
}
