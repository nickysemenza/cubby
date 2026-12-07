import type { Kernel } from "./kernel";

/**
 * Single lazy seam into the production kernel (`kernel.ts` -> `modules.ts`).
 * Core kernel, db, and repository modules call this loader instead of
 * importing `kernel.ts` directly so they stay off the full domain-module graph.
 */
export async function loadProductionKernel(): Promise<Kernel> {
  return (await import("./kernel")).productionKernel();
}
