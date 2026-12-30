import type { ProductId } from "@cubby/schemas/identifiers";

/** Reject a merge or kit attachment when the projected component graph contains a direct or transitive cycle. */
export const findMergeComponentCycle = (args: {
  edges: readonly {
    parentProductId: ProductId;
    componentProductId: ProductId;
  }[];
  keepId: ProductId;
  loserIds: readonly ProductId[];
}): ProductId[] | null => {
  const merged = new Set<ProductId>(args.loserIds);
  const project = (id: ProductId): ProductId =>
    merged.has(id) ? args.keepId : id;

  const children = new Map<ProductId, ProductId[]>();
  for (const edge of args.edges) {
    const parent = project(edge.parentProductId);
    const child = project(edge.componentProductId);
    const bucket = children.get(parent);
    if (bucket) bucket.push(child);
    else children.set(parent, [child]);
  }

  const cameFrom = new Map<ProductId, ProductId>();
  const seen = new Set<ProductId>([args.keepId]);
  const stack: ProductId[] = [args.keepId];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    for (const child of children.get(node) ?? []) {
      if (child === args.keepId) {
        const path: ProductId[] = [];
        let at: ProductId | undefined = node;
        while (at !== undefined && at !== args.keepId) {
          path.push(at);
          at = cameFrom.get(at);
        }
        path.push(args.keepId);
        path.reverse();
        return [...path, args.keepId];
      }
      if (seen.has(child)) continue;
      seen.add(child);
      cameFrom.set(child, node);
      stack.push(child);
    }
  }
  return null;
};
