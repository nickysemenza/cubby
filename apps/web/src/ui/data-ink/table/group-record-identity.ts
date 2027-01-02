import { rowIdentity } from "./row-activity";

/** Entity-tree row keys may be namespaced; memberships retain canonical IDs. */
export function groupRecordIdentity(row: {
  id: string;
  original: unknown;
}): string {
  return rowIdentity(row.original)?.id ?? row.id;
}
