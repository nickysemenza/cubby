import type { Entity } from "./entity-core";
import { declaredLinkEdges } from "./entity-definitions/link-edges";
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

interface EntityLinkKindDeclaration {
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

type LinkCatalogFromEdges<
  Edges extends readonly (typeof declaredLinkEdges)[number][],
> = {
  readonly [
    E in Edges[number] as E["storage"]["linkKind"]
  ]: EntityLinkKindDeclaration & {
    readonly from: E["from"];
    readonly to: E["to"];
  };
};

// SAFETY: `Object.fromEntries` widens keys to `string`; each entry comes directly
// from `declaredLinkEdges` with exact literal `linkKind`, `from`, and `to`.
export const ENTITY_LINK_KINDS = Object.fromEntries(
  declaredLinkEdges.map((edge) => [
    edge.storage.linkKind,
    {
      from: edge.from,
      to: edge.to,
      quantity: edge.storage.quantity,
      forbidSelfLink: edge.storage.forbidSelfLink,
      acyclic: edge.storage.acyclic,
      fromEnd: {
        ...edge.fromEnd,
        onMergeCollision: edge.storage.onMergeCollision.from,
      },
      toEnd: {
        ...edge.toEnd,
        onMergeCollision: edge.storage.onMergeCollision.to,
      },
    },
  ]),
) as unknown as LinkCatalogFromEdges<typeof declaredLinkEdges>;

export type EntityLinkKind = keyof typeof ENTITY_LINK_KINDS & string;

// SAFETY: `Object.keys` on `ENTITY_LINK_KINDS` yields exactly its declared keys.
export const entityLinkKinds = Object.keys(
  ENTITY_LINK_KINDS,
) as readonly EntityLinkKind[];

/** The stable edge key naming one end of a link kind, e.g. `EntityLink[productComponent].from`. */
export const entityLinkEdgeKey = (
  kind: EntityLinkKind,
  end: EntityLinkEnd,
): `EntityLink[${EntityLinkKind}].${EntityLinkEnd}` =>
  `EntityLink[${kind}].${end}`;
