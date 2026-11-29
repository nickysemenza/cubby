import type { OperationIdOfKind } from "~/lib/generated/operation-registry.gen";

// Lease/assignment and push-registration state are not calendar projection inputs.
// Pull and completion still invalidate: they can retire or publish image work.
const transportOnlyMutations: ReadonlySet<string> = new Set([
  "imageProcessing.renew",
  "imageProcessing.release",
  "devicePush.end",
] satisfies OperationIdOfKind<"mutation">[]);

/** Unknown and entity-kernel writes conservatively refresh the projection. */
export const mutationAffectsCalendarProjection = (operation: string): boolean =>
  !transportOnlyMutations.has(operation);
