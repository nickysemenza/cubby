import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

/** JSONB changes object-key order; review hashes must describe values, not serialization order. */
export function reconciliationFingerprint(value: unknown): Promise<string> {
  return sha256CanonicalJson(jsonSnapshot.parse(value));
}
