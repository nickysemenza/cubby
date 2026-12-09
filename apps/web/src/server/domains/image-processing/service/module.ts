/**
 * Image work runs directly on `ImageProcessingJob` leases (ADR 0036): no
 * Ask, evidence or pass is declared here. This kernel-free registration keeps
 * `image` and `imageJob` known to the kernel registry until Commit 7 deletes
 * `server/kernel/` and this file with it.
 */
export const imageKernelModule = {
  type: "module",
  name: "image",
  entities: [],
  edges: [],
  evidence: [],
  asks: [],
  reconcilers: [],
  passes: [],
  machinery: [
    { entity: "image", owning: null, fields: false, quality: false },
    { entity: "imageJob", owning: null, fields: false, quality: false },
  ],
  needsYouOffers: [],
} as const;
