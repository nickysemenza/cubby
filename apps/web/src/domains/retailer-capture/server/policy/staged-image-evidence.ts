import { browserEvidenceRef } from "@cubby/schemas/browser-repair";

// A staging reservation belongs to one observed page. Never pick between
// competing pages by database order or publish a member's private page URL.
export async function stagedImageEvidence(
  rows: readonly {
    id: string;
    observation: {
      images: readonly { stagedMediaKey?: string | null }[];
    } | null;
  }[],
) {
  const refs = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const { id, observation } of rows) {
    if (!observation?.images.length) continue;
    const ref = await browserEvidenceRef(id);
    for (const { stagedMediaKey: key } of observation.images) {
      if (!key || conflicts.has(key)) continue;
      if (refs.has(key) && refs.get(key) !== ref) {
        conflicts.add(key);
        refs.delete(key);
      } else refs.set(key, ref);
    }
  }
  return refs;
}
