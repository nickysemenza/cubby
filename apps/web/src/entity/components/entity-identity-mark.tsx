import type { Entity } from "@cubby/schemas/entity";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { cn } from "cn";
import type { ReactNode } from "react";

import { EntityCover } from "~/entity/components/entity-cover";
import { PersonAvatar } from "~/ui/domain/person-avatar";

import { useMemberFullName } from "./member-full-name";
import { RecordEmoji } from "./record-emoji";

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

const containedEntities = new Set<Entity>(["product", "vendor", "cookbook"]);

/** A person's initials from their login's full name when one is cached. */
function MemberAvatar({
  id,
  name,
  ...props
}: {
  id: string;
  name: string;
  size: "compact" | "pill" | "default";
  className?: string;
}) {
  const fullName = useMemberFullName(id, name) ?? name;
  return <PersonAvatar id={id} name={fullName} {...props} />;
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
  size = "inline",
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
  size?: EntityIdentityMarkSize;
  fallback?: ReactNode;
  className?: string;
  preview?: boolean;
}) {
  const pixels = MARK_SIZE[size];
  // A pill's mark follows the pill's own slot (14px in an 18px desktop pill,
  // 18px on the base scale); a fixed 18px image overflowed the desktop slot.
  const fluid = size === "pill";
  const box = fluid ? undefined : { width: pixels, height: pixels };
  const fallbackMark =
    entity === "ledgerParty" && id && name ? (
      <MemberAvatar
        id={id}
        name={name}
        size={size === "compact" ? "compact" : fluid ? "pill" : "default"}
        className={
          size === "compact"
            ? "size-3.5"
            : fluid
              ? "size-(--record-pill-mark)"
              : undefined
        }
      />
    ) : emoji || !fallback ? (
      <RecordEmoji
        entity={entity}
        emoji={emoji}
        size={size === "compact" ? 10 : size === "inline" || fluid ? 12 : 16}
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
      fit={containedEntities.has(entity) ? "contain" : "cover"}
      fallback={
        <span className="flex h-full w-full items-center justify-center bg-sheet">
          {fallbackMark}
        </span>
      }
      // A hairline ring inside the chip radius: a 0px-contrast border vanished
      // against light photos.
      className={cn(
        "rounded-chip bg-sheet outline-1 -outline-offset-1 outline-(--thumbnail-ring-color)",
        fluid && "size-(--record-pill-mark)",
        className,
      )}
    />
  );
}
