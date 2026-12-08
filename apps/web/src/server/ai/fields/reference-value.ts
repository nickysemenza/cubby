import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";

import type { FieldValue } from "~/server/ai/policy/field-rules";

/**
 * A reference field's value as it can be written now. A decision, precedent or
 * answer may name a record that was later merged away: its survivor is the
 * value. A record that no longer exists cannot be written, so the value is
 * `undefined`, as is a list that names one. The undecided placeholder and
 * blank values pass through.
 */
export function liveReferenceValue(
  value: FieldValue,
  entity: ShortcodeEntity,
  resolve: (entity: ShortcodeEntity, ref: string) => string | null,
  undecided: string | null,
): FieldValue | undefined {
  if (value === null || value === undecided) return value;
  if (typeof value === "string") return resolve(entity, value) ?? undefined;
  if (!Array.isArray(value)) return value;
  const ids: string[] = [];
  for (const ref of value) {
    const id = resolve(entity, ref);
    if (!id) return undefined;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}
