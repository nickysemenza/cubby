import { jsonSnapshot } from "~/server/lib/canonical-json";

/** Column edits carry exact minor units as strings while explicit clears stay null. */
export function financialFieldAssignments(
  subject: string,
  values: Readonly<Record<string, unknown>>,
  accepts: (field: string) => boolean = () => true,
) {
  return Object.entries(values)
    .filter(([field, value]) => value !== undefined && accepts(field))
    .map(
      ([field, value]) =>
        ({
          channel: "assignment",
          kind: value === null ? "none" : "set",
          subject,
          field,
          value: jsonSnapshot.parse(
            typeof value === "bigint" ? value.toString() : value,
          ),
        }) as const,
    );
}
