import type { Entity } from "./entity-core";
import type { EdgeLiveness, EdgeRole } from "./entity-integrity";

/**
 * What a merge does when repointing the loser's links collides with a live
 * link the survivor already has for the same (kind, other end).
 *
 * - `dropLoser`: soft-delete the loser's duplicate link.
 * - `dedupeEqualQuantityElseRefuse`: drop it when both quantities match,
 *   otherwise refuse the merge rather than invent or destroy units.
 * - `sumQuantity`: add the loser's quantity onto the survivor's link.
 */
type LinkMergeCollision =
  | "dropLoser"
  | "dedupeEqualQuantityElseRefuse"
  | "sumQuantity";

interface LinkEndSemantics {
  /** The meaning of this link as an incoming edge of the entity at this end. */
  readonly role: EdgeRole;
  readonly label: string;
  readonly description: string;
  readonly liveness: EdgeLiveness;
  /** How a merge of the entity AT THIS END resolves a collision. */
  readonly onMergeCollision: LinkMergeCollision;
}

export interface EntityLinkKindDeclaration {
  readonly from: Entity;
  readonly to: Entity;
  /** A positive integer quantity is required on every link of this kind. */
  readonly quantity: boolean;
  /** `from = to` on one row is refused (and dropped when a merge would create it). */
  readonly forbidSelfLink: boolean;
  /** The write path refuses a link that would close a cycle of this kind. */
  readonly acyclic: boolean;
  readonly fromEnd: LinkEndSemantics;
  readonly toEnd: LinkEndSemantics;
}

export type EntityLinkEnd = "from" | "to";

export type EntityLinkKindOf<Catalog> = keyof Catalog & string;

/** The stable edge key naming one end of a link kind, e.g. `EntityLink[productComponent].from`. */
export type EntityLinkEdgeKeyOf<Kind extends string> =
  `EntityLink[${Kind}].${EntityLinkEnd}`;

export function linkKindKeys<const Catalog extends Record<string, unknown>>(
  catalog: Catalog,
): readonly (keyof Catalog & string)[] {
  // SAFETY: Object.keys of a const catalog returns exactly its declared keys.
  return Object.keys(catalog) as (keyof Catalog & string)[];
}

export function buildEntityLinkEdgeKey<
  const Catalog extends Record<string, unknown>,
>(
  _catalog: Catalog,
): (
  kind: keyof Catalog & string,
  end: EntityLinkEnd,
) => EntityLinkEdgeKeyOf<keyof Catalog & string> {
  return (kind, end) => `EntityLink[${kind}].${end}`;
}
