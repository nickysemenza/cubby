import { sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import {
  basisText,
  MAX_BASIS_VALUE_LENGTH,
  normalizeBasisValue,
} from "~/server/ai/policy/field-basis-text";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product, vendor } from "~/server/db/schema";
import { VENDOR_NAMED_SIMILARITY } from "~/server/domains/vendor/repo/vendor";
import { defineReadIndex } from "~/server/kernel/declare";

const aliasList = z.array(z.string());
const SURROGATE_HALF_LIMIT = Math.floor(MAX_BASIS_VALUE_LENGTH / 2);

const sqlNormalizedBasisField = (column: SQLWrapper) =>
  sql`nullif(left(regexp_replace(coalesce(${column}, ''), E'^\\s+|\\s+$', '', 'g'), ${MAX_BASIS_VALUE_LENGTH}), '')`;

const sqlMaySplitSurrogate = (column: SQLWrapper) =>
  sql`(char_length(coalesce(${column}, '')) > ${SURROGATE_HALF_LIMIT} AND ${column} ~ E'[\\U00010000-\\U0010FFFF]')`;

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
        if (!before || !after || before.deletedAt || after.deletedAt) return [];
        const previous = aliasList.safeParse(before.aliases);
        const next = aliasList.safeParse(after.aliases);
        if (!previous.success || !next.success) return [];
        const removed = previous.data.filter(
          (name) => !next.data.includes(name),
        );
        const added = next.data.filter((name) => !previous.data.includes(name));
        return removed.length || added.length
          ? [{ id, aliases: [...removed, ...added] }]
          : [];
      });
      if (!edits.length) return [];

      // Pre-filter candidate Products in SQL so alias edits do not stream the
      // full Product table across the wire, then verify candidates with exact
      // JS trimming and UTF-16 slicing (including non-BMP surrogate edge cases).
      const allAliases = [
        ...new Set(
          edits.flatMap(({ aliases }) => aliases.map((a) => a.toLowerCase())),
        ),
      ];
      const q = repositoryQueries(db);
      const { rows } = await q.execute<{
        id: string;
        name: string;
        model: string | null;
        notes: string | null;
      }>(sql`
        SELECT ${product.id}, ${product.name}, ${product.model}, ${product.notes}
        FROM ${product}
        WHERE ${notDeleted(product)}
          AND (
            EXISTS (
              SELECT 1 FROM unnest(${textArrayParam(allAliases)}) AS alias
              WHERE word_similarity(
                alias,
                lower(concat_ws(E'\n',
                  ${sqlNormalizedBasisField(product.name)},
                  ${sqlNormalizedBasisField(product.model)},
                  ${sqlNormalizedBasisField(product.notes)}
                ))
              ) >= ${VENDOR_NAMED_SIMILARITY}
            )
            OR ${sqlMaySplitSurrogate(product.name)}
            OR ${sqlMaySplitSurrogate(product.model)}
            OR ${sqlMaySplitSurrogate(product.notes)}
          )`);
      if (!rows.length) return [];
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
          AS edit(id uuid, aliases jsonb)
        CROSS JOIN jsonb_to_recordset(${JSON.stringify(subjects)}::jsonb)
          AS subject(id uuid, text text)
        WHERE EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(edit.aliases) AS alias
          WHERE word_similarity(lower(alias), subject.text) >= ${VENDOR_NAMED_SIMILARITY}
        )
        GROUP BY edit.id`);
      return result.rows.map((row) => ({ ...row, matches: true }));
    },
  },
});
