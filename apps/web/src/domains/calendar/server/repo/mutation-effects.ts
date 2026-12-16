import { mailResolveInput } from "@cubby/schemas/mailbox-research";

import type { OperationIdOfKind } from "~/lib/generated/operation-registry.gen";

// Lease/assignment and push-registration state are not calendar projection inputs.
// Google Calendar imports are read-only inputs that the outbound ICS/CalDAV
// feeds never publish, so their writes never republish a feed.
// Pull and completion still invalidate: they can retire or publish image work.
const transportOnlyMutations: ReadonlySet<string> = new Set([
  "imageProcessing.renew",
  "imageProcessing.release",
  "device.register",
  "device.setAllPaused",
  "devicePush.end",
  "calendar.discoverGoogleCalendars",
  "calendar.updateGoogleCalendar",
  "calendar.syncGoogle",
  "calendar.refreshStale",
] satisfies OperationIdOfKind<"mutation">[]);

/** Unknown and entity-kernel writes conservatively refresh the projection. */
export function mutationAffectsCalendarProjection(
  operation: string,
  input: unknown,
): boolean {
  if (transportOnlyMutations.has(operation)) return false;
  if (operation !== "purchaseImport.mailResolve") return true;
  const parsed = mailResolveInput.safeParse(input);
  if (!parsed.success) return true;
  const { disposition, dryRun } = parsed.data;
  // These resolutions settle Email state and receipts. A purchase-link
  // question can also retract an existing link, so it keeps invalidation.
  return !(
    dryRun ||
    disposition.kind === "unrelated" ||
    (disposition.kind === "unresolved" &&
      disposition.question !== "purchase_link")
  );
}
