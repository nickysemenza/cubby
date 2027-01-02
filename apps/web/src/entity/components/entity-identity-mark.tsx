import type { Entity } from "@cubby/schemas/entity";
import {
  shouldContainImageFit,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import { EntityCover } from "~/entity/components/entity-cover";
import { EntityIcon } from "~/entity/entity-identity";

import { MemberAvatar } from "./member-avatar";
import { RecordEmoji, recordGlyphOf, recordIconEntityOf } from "./record-emoji";
import { transferPeople } from "./transfer-people";

export type EntityIdentityMarkSize =
  | "compact"
  | "inline"
  | "pill"
  | "row"
  | "card";

const MARK_SIZE = {
  compact: 14,
  inline: 16,
  pill: 18,
  row: 24,
  card: 40,
} as const satisfies Record<EntityIdentityMarkSize, number>;

function avatarSizeFor(pixels: number, fluid: boolean) {
  if (pixels <= 16) return "compact" as const;
  if (fluid) return "pill" as const;
  if (pixels >= 36) return "lg" as const;
  if (pixels >= 24) return "sm" as const;
  return "default" as const;
}

function glyphSizeFor(pixels: number) {
  if (pixels <= 14) return 10;
  if (pixels <= 18) return 12;
  if (pixels <= 28) return 16;
  return 20;
}

function EntityCornerBadge({
  entity,
  pixels,
}: {
  entity: Entity;
  pixels: number;
}) {
  const badgePixels = pixels <= 18 ? 12 : pixels <= 28 ? 14 : 18;
  const badgeIconPixels = pixels <= 18 ? 8 : pixels <= 28 ? 10 : 12;
  const badgeOffsetClass =
    pixels >= 24 ? "-right-1 -bottom-1" : "-right-0.5 -bottom-0.5";
  return (
    <span
      aria-hidden="true"
      data-entity-badge={entity}
      className={cn(
        "pointer-events-none absolute flex items-center justify-center rounded-full border border-hairline-soft bg-sheet ring-1 ring-sheet",
        badgeOffsetClass,
      )}
      style={{ width: badgePixels, height: badgePixels }}
    >
      <EntityIcon entity={entity} size={badgeIconPixels} aria-hidden="true" />
    </span>
  );
}

function resolveFallbackMark({
  entity,
  id,
  name,
  emoji,
  record,
  fallback,
  pixels,
  fluid,
}: {
  entity: Entity;
  id?: string;
  name?: string;
  emoji?: string | null;
  record?: unknown;
  fallback?: ReactNode;
  pixels: number;
  fluid: boolean;
}): { node: ReactNode; distinctFromEntityIcon: boolean } {
  const avatarSize = avatarSizeFor(pixels, fluid);
  const people =
    entity === "ledgerTransfer" && !emoji ? transferPeople(name, record) : [];
  if (people.length > 0) {
    return {
      distinctFromEntityIcon: true,
      node: (
        // Two people share the box, giver above receiver.
        <span className="relative flex size-full items-center justify-center">
          {people.map((person, index) => (
            <MemberAvatar
              key={person.id ?? person.name}
              ledgerPartyId={person.id}
              name={person.name}
              size={avatarSize}
              className={cn(
                people.length === 1 && "size-full",
                people.length > 1 &&
                  "absolute size-2/3 ring-1 ring-sheet [&_span>span]:scale-50",
                people.length > 1 && index === 0 && "top-0 left-0",
                people.length > 1 && index === 1 && "right-0 bottom-0",
              )}
            />
          ))}
        </span>
      ),
    };
  }
  if (entity === "ledgerParty" && id && name) {
    return {
      distinctFromEntityIcon: true,
      node: (
        <MemberAvatar
          ledgerPartyId={id}
          name={name}
          size={avatarSize}
          className={cn(
            fluid && "size-(--record-pill-mark)",
            !fluid && "size-full",
          )}
        />
      ),
    };
  }
  if (!emoji && fallback) {
    return { distinctFromEntityIcon: true, node: fallback };
  }
  const hasOptionGlyph = !emoji && Boolean(recordGlyphOf(entity, record));
  const iconEntity = !emoji ? recordIconEntityOf(entity, record) : null;
  return {
    distinctFromEntityIcon:
      Boolean(emoji) ||
      hasOptionGlyph ||
      Boolean(iconEntity && iconEntity !== entity),
    node: (
      <RecordEmoji
        entity={entity}
        emoji={emoji}
        record={record}
        size={glyphSizeFor(pixels)}
      />
    ),
  };
}

/**
 * Progressive identity shared by entity record links: the record's own emoji,
 * else its image, else its icon.
 *
 * The box is stable before image data arrives, while the image downloads, and
 * after a failure. Text therefore never shifts when a cover replaces its mark.
 */
export function EntityIdentityMark({
  entity,
  displayImage,
  emoji,
  record,
  size = "inline",
  pixels: pixelOverride,
  fallback,
  id,
  name,
  className,
  preview,
  entityBadge = false,
}: {
  entity: Entity;
  id?: string;
  name?: string;
  displayImage: ImageUrlSummary | null;
  emoji?: string | null;
  record?: unknown;
  size?: EntityIdentityMarkSize;
  /** Optional explicit square size in px when a surface uses a non-preset box (e.g. 28, 32, 36, 56). */
  pixels?: number;
  fallback?: ReactNode;
  className?: string;
  preview?: boolean;
  /**
   * Layer a compact entity-type icon badge in the bottom-right corner whenever
   * the primary mark shows record-specific imagery (photo, logo, emoji, member
   * avatar, option glyph, or another entity's icon) rather than the bare entity icon.
   */
  entityBadge?: boolean;
}) {
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);
  const pixels = pixelOverride ?? MARK_SIZE[size];
  // A pill's mark follows the pill's own slot (14px in an 18px desktop pill,
  // 18px on the base scale); a fixed 18px image overflowed the desktop slot.
  const fluid = size === "pill" && pixelOverride === undefined;
  const box = fluid ? undefined : { width: pixels, height: pixels };
  const resolvedFallback = resolveFallbackMark({
    entity,
    id,
    name,
    emoji,
    record,
    fallback,
    pixels,
    fluid,
  });

  const hasCoverImage = Boolean(displayImage && !emoji);
  const imageFailed =
    hasCoverImage &&
    displayImage !== null &&
    failedImageUrl === displayImage.url;
  const showEntityBadge =
    entityBadge &&
    (hasCoverImage
      ? !imageFailed || resolvedFallback.distinctFromEntityIcon
      : resolvedFallback.distinctFromEntityIcon);

  // A chosen emoji replaces any image, own or borrowed.
  if (!displayImage || emoji) {
    return (
      <span
        aria-hidden
        className={cn(
          "flex shrink-0 items-center justify-center",
          showEntityBadge && "relative",
          fluid && "size-(--record-pill-mark)",
          className,
        )}
        style={box}
      >
        {resolvedFallback.node}
        {showEntityBadge ? (
          <EntityCornerBadge entity={entity} pixels={pixels} />
        ) : null}
      </span>
    );
  }

  const cover = (
    <EntityCover
      images={[
        {
          url: displayImage.url,
          representations: displayImage.representations,
        },
      ]}
      entity={entity}
      preview={preview}
      alt=""
      size={fluid ? undefined : pixels}
      fit={shouldContainImageFit({ entityKind: entity }) ? "contain" : "cover"}
      onImageError={
        entityBadge ? () => setFailedImageUrl(displayImage.url) : undefined
      }
      fallback={
        <span className="flex h-full w-full items-center justify-center bg-sheet">
          {resolvedFallback.node}
        </span>
      }
      // A hairline ring inside the chip radius: a 0px-contrast border vanished
      // against light photos.
      className={cn(
        pixels < 32 ? "rounded-chip" : "rounded-well",
        "bg-sheet outline-1 -outline-offset-1 outline-(--thumbnail-ring-color)",
        fluid && "size-(--record-pill-mark)",
        className,
      )}
    />
  );

  if (!showEntityBadge) return cover;

  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex shrink-0",
        fluid && "size-(--record-pill-mark)",
      )}
      style={box}
    >
      {cover}
      <EntityCornerBadge entity={entity} pixels={pixels} />
    </span>
  );
}
