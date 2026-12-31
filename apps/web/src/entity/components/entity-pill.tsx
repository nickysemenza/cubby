import type { Entity } from "@cubby/schemas/entity";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import type { ReactNode } from "react";

import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { useTightCell } from "~/ui/data-ink/table/cell-fit";
import {
  RecordPill,
  type RecordPillFact,
  useRecordPillSlots,
} from "~/ui/domain/record-pill";

import { EntityIdentityMark } from "./entity-identity-mark";
import { recordTypeCode, titleWithoutQualifier } from "./record-pill-identity";

/**
 * Noninteractive record identity; links and selectable rows own the action.
 * Callers pass what the reference carries and the surrounding
 * `RecordPillHost` picks which slots draw.
 */
export function EntityPill({
  entity,
  id,
  name,
  displayImage,
  emoji,
  record,
  fallback,
  parent,
  qualifier,
  fact,
  state,
  replaced,
  preview,
}: {
  entity: Entity;
  id: string;
  name: string;
  /** Hierarchy ancestors drawn muted after the leaf `name` when the host shows qualifiers; preserved on `title` when elided. */
  parent?: string | null;
  /** The shared part of `name`: cut from the title and drawn muted after it. */
  qualifier?: string | null;
  fact?: RecordPillFact | null;
  state?: "deleted" | "current";
  /** The merged-away code this reference still holds; `id` is the survivor. */
  replaced?: string | null;
  displayImage?: ImageUrlSummary | null;
  emoji?: string | null;
  record?: unknown;
  fallback?: ReactNode;
  /**
   * The mark's image hover preview. A pill inside a hover-card link passes
   * `false`: the link's card already previews the record, and a second
   * interactive preview must not nest inside the link.
   */
  preview?: boolean;
}) {
  const slots = useRecordPillSlots();
  // A person is known by their avatar; no other record is by its mark alone.
  const markOnly = useTightCell() && entity === "ledgerParty";
  // An emoji replaces the image, so the pill never joins the image batch.
  // Preserve explicit `null` so callers that already know a record has no
  // cover never trigger a redundant `entityMedia.displayImages` lookup.
  const resolvedImage = useEntityDisplayImage(
    { entityKind: entity, entityId: id },
    emoji ? null : displayImage,
  );
  const displayName = parent
    ? name
    : titleWithoutQualifier(name, qualifier ?? null);
  const displayQualifier = slots.qualifier
    ? (parent ??
      (qualifier &&
      qualifier.trim().toLowerCase() !== displayName.trim().toLowerCase()
        ? qualifier
        : null))
    : null;
  const fullTitle = parent ? `${parent} / ${displayName}` : undefined;
  return (
    <RecordPill
      name={displayName}
      type={slots.type ? recordTypeCode(entity) : null}
      qualifier={displayQualifier}
      fact={slots.fact ? fact : null}
      state={state}
      replaced={replaced}
      title={fullTitle}
      wrap={slots.wrap}
      oneLine={slots.oneLine}
      markOnly={markOnly}
      mark={
        <EntityIdentityMark
          entity={entity}
          id={id}
          name={name}
          displayImage={displayImage ?? resolvedImage}
          emoji={emoji}
          record={record}
          fallback={fallback}
          size="pill"
          preview={preview}
        />
      }
    />
  );
}
