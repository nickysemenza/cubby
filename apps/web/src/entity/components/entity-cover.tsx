import type { Entity } from "@cubby/schemas/entity";

import { EntityIcon } from "~/entity/entity-identity";
import { MediaCover, type MediaCoverProps } from "~/ui/domain/media-cover";

interface EntityCoverProps extends Omit<MediaCoverProps, "entityKind"> {
  entity?: Entity;
}

/**
 * One selective-cover treatment for dense tables, compact cards, search, and
 * the calendar. It always reserves a square, uses transformed image widths,
 * and degrades to an intentional entity mark instead of a broken image glyph.
 */
export function EntityCover({ entity, fallback, ...props }: EntityCoverProps) {
  return (
    <MediaCover
      {...props}
      entityKind={entity}
      fallback={
        fallback ??
        (entity ? <EntityIcon entity={entity} className="size-4" /> : undefined)
      }
    />
  );
}

export type { EntityCoverProps };
