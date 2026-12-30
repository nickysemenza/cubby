import type { Entity } from "@cubby/schemas/entity";
import {
  shouldContainImageFit,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { cn } from "cn";
import type { ReactNode } from "react";

import { EntityCover } from "~/entity/components/entity-cover";

import { MemberAvatar } from "./member-avatar";
import { RecordEmoji } from "./record-emoji";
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
}) {
  const pixels = pixelOverride ?? MARK_SIZE[size];
  // A pill's mark follows the pill's own slot (14px in an 18px desktop pill,
  // 18px on the base scale); a fixed 18px image overflowed the desktop slot.
  const fluid = size === "pill" && pixelOverride === undefined;
  const box = fluid ? undefined : { width: pixels, height: pixels };
  const avatarSize =
    pixels <= 16
      ? "compact"
      : fluid
        ? "pill"
        : pixels >= 36
          ? "lg"
          : pixels >= 24
            ? "sm"
            : "default";
  const glyphSize =
    pixels <= 14 ? 10 : pixels <= 18 ? 12 : pixels <= 28 ? 16 : 20;
  const people =
    entity === "ledgerTransfer" && !emoji ? transferPeople(name, record) : [];
  const fallbackMark =
    people.length > 0 ? (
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
    ) : entity === "ledgerParty" && id && name ? (
      <MemberAvatar
        ledgerPartyId={id}
        name={name}
        size={avatarSize}
        className={cn(
          fluid && "size-(--record-pill-mark)",
          !fluid && "size-full",
        )}
      />
    ) : emoji || !fallback ? (
      <RecordEmoji
        entity={entity}
        emoji={emoji}
        record={record}
        size={glyphSize}
      />
    ) : (
      fallback
    );

  // A chosen emoji replaces any image, own or borrowed.
  if (!displayImage || emoji) {
    return (
      <span
        aria-hidden
        className={cn(
          "flex shrink-0 items-center justify-center",
          fluid && "size-(--record-pill-mark)",
          className,
        )}
        style={box}
      >
        {fallbackMark}
      </span>
    );
  }

  return (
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
      fallback={
        <span className="flex h-full w-full items-center justify-center bg-sheet">
          {fallbackMark}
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
}
