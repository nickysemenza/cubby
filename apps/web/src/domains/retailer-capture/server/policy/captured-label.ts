import type {
  BrowserCommandObservation,
  PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";

import { capturedLabel } from "~/lib/listing-label";
type Page = Pick<
  BrowserCommandObservation,
  | "labelEvidenceComplete"
  | "kind"
  | "incomplete"
  | "challenge"
  | "jsonLdSummary"
  | "finalUrl"
>;
// Treat repeated observations of identical evidence as one. Conflicting
// listings need the package itself. Never stage from investigation-only Runs.
export function repairLabel(
  input: PurchaseRepairRunInput,
  pages: readonly Page[],
  allowed: (url: string) => boolean,
) {
  if (
    input.targetKind !== "product" ||
    input.kind !== "purchase_repair" ||
    input.mode !== "repair" ||
    input.publicResearch
  )
    return;
  let found;
  for (const page of pages) {
    if (page.kind !== "product" || !allowed(page.finalUrl)) continue;
    if (
      !page.labelEvidenceComplete ||
      page.incomplete ||
      page.challenge.detected
    )
      return;
    if (!page.jsonLdSummary) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(page.jsonLdSummary);
    } catch {
      // SILENT: A clipped summary cannot prove a complete variant.
      return;
    }
    const candidate = capturedLabel([raw]);
    if (!candidate) return;
    if (found && JSON.stringify(found) !== JSON.stringify(candidate)) return;
    found = candidate;
  }
  return found
    ? { shortcode: input.productShortcode, label: found }
    : undefined;
}
