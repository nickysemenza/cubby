import {
  BROWSER_MEDIA_CONTENT_TYPES,
  BROWSER_MEDIA_MAX_BYTES,
} from "@cubby/schemas/browser-companion";
import type { ImageId } from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";

import type { Database } from "~/server/db";
import { browserMediaReservation } from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import type { CaptureMember } from "./grants";

type BrowserKey = { member: CaptureMember; grantId: string };
type BrowserMediaContentType = (typeof BROWSER_MEDIA_CONTENT_TYPES)[number];

const ownedBy = (key: BrowserKey, imageId: ImageId) =>
  and(
    eq(browserMediaReservation.imageId, imageId),
    eq(browserMediaReservation.userId, key.member.userId),
    eq(browserMediaReservation.ledgerPartyId, key.member.ledgerPartyId),
    eq(browserMediaReservation.grantId, key.grantId),
    isNull(browserMediaReservation.consumedAt),
  );

/** Bind every staged file to the same member and browser before presigning. */
export async function reserveBrowserMedia(
  db: Database,
  key: BrowserKey,
  uploads: readonly {
    id: ImageId;
    contentType: BrowserMediaContentType;
    byteLength: number;
  }[],
): Promise<void> {
  await repositoryQueries(db)
    .insert(browserMediaReservation)
    .values(
      uploads.map(({ id, contentType, byteLength }) => ({
        imageId: id,
        contentType,
        byteLength,
        userId: key.member.userId,
        ledgerPartyId: key.member.ledgerPartyId,
        grantId: key.grantId,
      })),
    );
}

/**
 * The declared type and size of an unconsumed upload this key reserved, or
 * null: another member's or another browser's staged file, or one already
 * attached, is never readable here.
 */
export async function readMediaReservation(
  db: Database,
  key: BrowserKey,
  imageId: ImageId,
): Promise<{
  contentType: BrowserMediaContentType;
  byteLength: number;
} | null> {
  const [row] = await repositoryQueries(db)
    .select({
      contentType: browserMediaReservation.contentType,
      byteLength: browserMediaReservation.byteLength,
    })
    .from(browserMediaReservation)
    .where(ownedBy(key, imageId))
    .limit(1);
  if (
    !row ||
    row.byteLength > BROWSER_MEDIA_MAX_BYTES ||
    !BROWSER_MEDIA_CONTENT_TYPES.some((type) => type === row.contentType)
  )
    return null;
  return {
    contentType: row.contentType as BrowserMediaContentType,
    byteLength: row.byteLength,
  };
}

/**
 * Consume the reservation inside the attaching transaction. A single
 * conditional update decides the race: a replay, a concurrent attach of the
 * same key or another member's attempt finds nothing to consume.
 */
export async function consumeMediaReservation(
  db: Database,
  key: BrowserKey,
  imageId: ImageId,
): Promise<boolean> {
  const rows = await repositoryQueries(db)
    .update(browserMediaReservation)
    .set({ consumedAt: new Date() })
    .where(ownedBy(key, imageId))
    .returning({ id: browserMediaReservation.id });
  return rows.length === 1;
}
