import type { Entity, EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphBranch,
  EntityGraphEdge,
  EntityGraphNode,
} from "@cubby/schemas/entity-graph";
import type { ReactNode } from "react";

export type GraphLayoutMode = "layered" | "radial" | "cluster";

export type GraphLensMode = "domain" | "spend" | "health" | "recency";

export type GraphToolMode = "select" | "pan";

export type GraphZoomTier = "macro" | "standard" | "detail";

export type GraphGroupingMode = "none" | "entityKind" | "container";

export interface GraphPrecomputedFact {
  label: string;
  value: ReactNode;
}

export interface GraphNodeViewModel {
  key: string;
  record: EntityGraphNode;
  depth: number;
  isRoot: boolean;
  isPinned: boolean;
  isExpanded: boolean;
  isBusy: boolean;
  /** Known unexpanded/total connection count shown on the node's +N badge. */
  hiddenConnections: number;
  totalConnections: number;
  /** Pre-resolved from entity metadata once per entityKind (never Suspense per node). */
  chip?: ReactNode;
  facts: GraphPrecomputedFact[];
  /** Extracted numeric spend (in dollars/major units) when applicable, for Spend lens & rollups. */
  spendAmount?: number;
  /** Health signal for Health lens. */
  healthStatus?: "ok" | "warning" | "critical";
  healthLabel?: string;
  /** Epoch ms timestamp for Recency lens. */
  recencyMs?: number;
  /** Optional container group id (e.g. location/project/cookbook or entity kind). */
  groupId?: string;
  /** Branch pills directly owned by this node that are collapsed/expandable. */
  expandableBranchCount: number;
  /** Detail route href when the entity has a browser detail page. */
  href?: string;
}

export interface GraphBranchNodeViewModel {
  key: string;
  ownerKey: string;
  owner: EntityGraphNode;
  branch: EntityGraphBranch;
  visibleCount: number;
  isBusy: boolean;
}

export interface GraphGroupNodeViewModel {
  id: string;
  label: string;
  subtitle?: string;
  entityKind?: Entity;
  memberCount: number;
  spendTotal?: number;
  collapsed: boolean;
}

export interface GraphEdgeViewModel {
  id: string;
  edge: EntityGraphEdge;
  source: string;
  target: string;
  /** Parallel edge curve offset index (0 = center, -1/1, -2/2, etc.). */
  parallelIndex: number;
  parallelCount: number;
  /** 1-based step number when this edge belongs to the active path search. */
  pathStep?: number;
  /** Direct FK / physical edge vs derived/inferred witness. */
  isDerived: boolean;
  /** Cycle or warning state (used by dependency graphs and health lens). */
  isWarning?: boolean;
  isStem?: boolean;
}

export interface GraphSubgraphRollup {
  nodeCount: number;
  edgeCount: number;
  spendTotal: number;
  spendNodeCount: number;
  warningCount: number;
  byEntityKind: Array<{ entityKind: Entity; count: number }>;
}

export interface GraphCanvasActions {
  onSelectNode: (key: string, center?: boolean) => void;
  onSelectEdge: (edgeId: string | undefined) => void;
  onHoverNode: (key: string | undefined) => void;
  onHoverEdge: (edgeId: string | undefined) => void;
  onExpandNode: (ref: EntityRef) => void;
  onIsolateNode: (key: string | undefined) => void;
  onStartPathFrom: (key: string) => void;
  onTogglePinNode: (key: string) => void;
  onToggleBranch: (branch: EntityGraphBranch) => void;
  onMoreBranch: (branch: EntityGraphBranch) => void;
  onToggleGroupCollapse: (groupId: string) => void;
  onReRoot: (ref: EntityRef) => void;
}
