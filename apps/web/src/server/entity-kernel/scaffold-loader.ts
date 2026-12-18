import type { Entity } from "@cubby/schemas/entity";

import type { EntityListScaffold } from "~/server/generic/list/repo/list";

type ScaffoldsModule = typeof import("./scaffolds");
let pending: Promise<ScaffoldsModule> | null = null;

/**
 * Lazy seam into the generated entity scaffold registry. Domain and generic
 * repositories import this loader instead of `scaffolds.ts` directly so they
 * stay off `entity-kernel-runtime.gen.ts`'s cross-repository import graph.
 */
export async function loadKernelScaffoldLookup(): Promise<
  (entity: Entity) => EntityListScaffold | undefined
> {
  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- keeps repositories off the kernel runtime's cross-repository graph.
  pending ??= import("./scaffolds").catch((error) => {
    pending = null;
    throw error;
  });
  return (await pending).kernelScaffold;
}
