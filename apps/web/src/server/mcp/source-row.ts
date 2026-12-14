import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

export const sourceRowFingerprint = (value: unknown) =>
  sha256CanonicalJson(jsonSnapshot.parse(value));

export const sourcePreviewToken = (operation: string, state: unknown) =>
  sourceRowFingerprint(["source-preview-v1", operation, state]);

/** A receipt is durable even when its target has since been changed or deleted. */
export function sourceRetryStatus(
  receipt: { sourceHash: string; entryHash: string },
  sourceHash: string,
  entryHash: string | null,
) {
  if (entryHash === null) return "deleted_entry";
  if (entryHash !== receipt.entryHash) return "changed_entry";
  return receipt.sourceHash === sourceHash
    ? "already_applied"
    : "changed_source";
}
