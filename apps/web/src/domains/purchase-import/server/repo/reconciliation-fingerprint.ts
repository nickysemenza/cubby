import { sha256Hex } from "@cubby/schemas/values/sha256";
import { z } from "zod";

import { jsonSnapshot } from "~/server/lib/canonical-json";

/** JSONB changes object-key order; review hashes must describe values, not serialization order. */
export function reconciliationFingerprint(value: unknown): Promise<string> {
  const objectSchema = z.record(z.string(), z.json());
  const canonical = (input: z.infer<typeof jsonSnapshot>): string => {
    if (Array.isArray(input)) return `[${input.map(canonical).join(",")}]`;
    const object = objectSchema.safeParse(input);
    if (!object.success) return JSON.stringify(input);
    return `{${Object.keys(object.data)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object.data[key]!)}`)
      .join(",")}}`;
  };
  return sha256Hex(canonical(jsonSnapshot.parse(value)));
}
