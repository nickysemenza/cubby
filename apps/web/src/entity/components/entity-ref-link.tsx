import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import type { ReactNode } from "react";

import { isBrowserRoutedEntity } from "~/entity/entities";

import { EntityPill } from "./entity-pill";
import {
  recordFact,
  recordQualifier,
  type ReferenceRecord,
} from "./record-pill-identity";
import { ByIdRefLink } from "./ref-link/by-id";
import { InlineRefLink, type InlineRefLinkProps } from "./ref-link/inline";
import { ChipRefLink } from "./ref-link/leaf";

// These are navigation actions or composition boundaries, not record appearances.
export {
  AuditRefLink as EntityAuditLink,
  FilterRefLink as EntityFilterLink,
  OrderRefLink as VendorOrderLink,
  SelectableEntityChip,
  TableRefLink as EntityRouteLink,
} from "./ref-link/leaf";

type RecordLinkProps = {
  entity: Entity;
  id: string;
  name?: string | null;
  /** Hierarchy ancestors of `name`; the pill draws the leaf first. */
  parent?: string | null;
  /**
   * The row this reference came from, when the caller holds one. The pill
   * reads the entity's declared qualifier and fact off it; nothing is fetched.
   */
  record?: ReferenceRecord | null;
  /** Muted text after the title, when the caller composes it itself. */
  qualifier?: string | null;
  displayImage?: ImageUrlSummary | null;
  emoji?: string | null;
  /** The mark shown when the record has no emoji or image. */
  fallback?: ReactNode;
  bare?: boolean;
  className?: string;
  /** Short visible label when the record name is already printed beside the link. */
  shortLabel?: string;
};

/**
 * Blank text, the record's own code, and a synthesized "<Type> <code>" label
 * are placeholders, not display names: resolve the record's real title instead.
 */
function isPlaceholderRecordName(
  entity: Entity,
  id: string,
  name: string,
): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  const lowerId = id.trim().toLowerCase();
  if (!lowerId) return false;
  const lower = trimmed.toLowerCase();
  return (
    lower === lowerId ||
    lower === `${entityRoster[entity].singular.toLowerCase()} ${lowerId}`
  );
}

/** Image-or-mark pill by default. `bare` keeps only the linked name. */
export function EntityRefLink(props: InlineRefLinkProps): React.ReactElement;
export function EntityRefLink(props: RecordLinkProps): React.ReactElement;
export function EntityRefLink(props: InlineRefLinkProps | RecordLinkProps) {
  if ("data" in props) return <InlineRefLink {...props} />;
  const { record, ...link } = props;
  const qualifier =
    props.qualifier ?? (record ? recordQualifier(props.entity, record) : null);
  const fact = record ? recordFact(props.entity, record) : null;
  const resolvedName =
    props.name && !isPlaceholderRecordName(props.entity, props.id, props.name)
      ? props.name
      : null;
  if (isBrowserRoutedEntity(props.entity) && resolvedName)
    return (
      <ChipRefLink
        {...link}
        entity={props.entity}
        name={resolvedName}
        record={record}
        qualifier={qualifier}
        fact={fact}
      />
    );
  if (resolvedName) {
    if (props.bare)
      return <span className={props.className}>{resolvedName}</span>;
    const pill = (
      <EntityPill
        entity={props.entity}
        id={props.id}
        name={resolvedName}
        record={record}
        parent={props.parent}
        qualifier={qualifier}
        fact={fact}
        displayImage={props.displayImage}
        emoji={props.emoji}
        fallback={props.fallback}
      />
    );
    return props.className ? (
      <span className={props.className}>{pill}</span>
    ) : (
      pill
    );
  }
  return (
    <ByIdRefLink
      entityKind={props.entity}
      entityId={props.id}
      parent={props.parent}
      qualifier={qualifier}
      fact={fact}
      displayImage={props.displayImage}
      emoji={props.emoji}
      fallback={props.fallback}
      bare={props.bare}
      className={props.className}
    />
  );
}
