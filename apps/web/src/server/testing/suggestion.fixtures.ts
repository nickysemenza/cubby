import {
  suggestionProjectionTargets,
  suggestionPublication,
} from "@cubby/schemas/suggestion";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { suggestionTable } from "~/server/db/schema";
import type { SuggestionPublication } from "~/server/generic/suggestions/repo/suggestion";

/** A retained Suggestion row; nothing in production publishes new ones. */
export async function insertSuggestionFixture(
  db: Database,
  raw: SuggestionPublication["input"],
  projection: SuggestionPublication["projection"] = {},
) {
  const input = suggestionPublication.parse(raw);
  const { entity, recordId } = input.subject;
  const suggestedValue =
    projection.suggestedValue === undefined
      ? input.judgment
      : projection.suggestedValue;
  const [row] = await getDb(db)
    .insert(suggestionTable)
    .values({
      ...input,
      ...(recordId === null
        ? { entity, recordId }
        : suggestionProjectionTargets[input.family].parse({
            entity,
            recordId,
            ...projection,
          })),
      field: input.subject.kind === "field" ? input.subject.field : "",
      ...projection,
      judgment: input.judgment === null ? sql`'null'::jsonb` : input.judgment,
      suggestedValue:
        suggestedValue === null ? sql`'null'::jsonb` : suggestedValue,
    })
    .returning();
  if (!row) throw new Error("Suggestion fixture returned no row");
  return row;
}
