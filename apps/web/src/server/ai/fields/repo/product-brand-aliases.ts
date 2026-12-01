import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  basisText,
  normalizeBasisValue,
} from "~/server/ai/policy/field-basis-text";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product, vendor } from "~/server/db/schema";
import { VENDOR_NAMED_SIMILARITY } from "~/server/domains/vendor/repo/vendor";
import { defineReadIndex } from "~/server/kernel/api";

const aliasList = z.array(z.string());

/** Product brand rosters match names and aliases against name, model and notes. */
export const productBrandAliases = defineReadIndex(product, {
  name: "product.brandAliases",
  values: (row) => [row.id],
  where: (ids) =>
    sql`${notDeleted(product)} AND ${product.id} = ANY(${uuidArrayParam(ids)})`,
  related: {
    tables: [vendor],
    async load(db, changes) {
      const edits = changes.flatMap(({ id, before, after }) => {
        // Vendor creation and liveness already raise the roster's shared keys.
        if (!before || !after) return [];
        const previous = aliasList.safeParse(before.aliases);
        const next = aliasList.safeParse(after.aliases);
        if (!previous.success || !next.success) return [];
        const removed = previous.data.filter(
          (name) => !next.data.includes(name),
        );
        const added = next.data.filter((name) => !previous.data.includes(name));
        return removed.length || added.length
          ? [
              {
                id,
                aliases: [...removed, ...added],
                system: before.systemKey != null || after.systemKey != null,
              },
            ]
          : [];
      });
      if (!edits.length) return [];

      // Use the same bounded text as the model, including JS trim and UTF-16
      // slicing. Read every live Product so a new dependency also fences a
      // first-time preparation that has yet to publish its ScopeDep.
      const q = repositoryQueries(db);
      const rows = await q
        .select({
          id: product.id,
          name: product.name,
          model: product.model,
          notes: product.notes,
        })
        .from(product)
        .where(notDeleted(product));
      const subjects = rows.map(({ id, name, model, notes }) => ({
        id,
        text: basisText({
          name: normalizeBasisValue(name),
          model: normalizeBasisValue(model),
          notes: normalizeBasisValue(notes),
        })
          .trim()
          .toLowerCase()
          // Match UTF-8 parameter encoding if a basis slice split a surrogate pair.
          .replace(/\p{Surrogate}/gu, "\uFFFD"),
      }));
      const result = await q.execute<{ id: string; values: string[] }>(sql`
        SELECT edit.id, jsonb_agg(subject.id) AS values
        FROM jsonb_to_recordset(${JSON.stringify(edits)}::jsonb)
          AS edit(id uuid, aliases jsonb, system boolean)
        CROSS JOIN jsonb_to_recordset(${JSON.stringify(subjects)}::jsonb)
          AS subject(id uuid, text text)
        WHERE edit.system OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(edit.aliases) AS alias
          WHERE word_similarity(lower(alias), subject.text) >= ${VENDOR_NAMED_SIMILARITY}
        )
        GROUP BY edit.id`);
      return result.rows.map((row) => ({ ...row, matches: true }));
    },
  },
});
