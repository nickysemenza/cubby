/**
 * What the native app can do with an entity: the entity kernel actions its
 * generic client sends, the RPC operation ids it calls whose domain is
 * this entity, and the slots and fields it hands off to web.
 */
export interface NativeCoverage {
  httpActions: readonly (
    | "list"
    | "timeline"
    | "get"
    | "create"
    | "update"
    | "bulkUpdate"
    | "delete"
    | "merge"
  )[];
  rpcIds: readonly string[];
  handoffs: readonly string[];
}
