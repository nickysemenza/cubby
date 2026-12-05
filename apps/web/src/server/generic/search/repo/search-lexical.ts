import {
  searchMatchFieldSchema,
  type SearchableEntity,
} from "@cubby/schemas/search";
import { type AnyColumn, sql, type SQL } from "drizzle-orm";

import { normalizeSearchText } from "~/lib/search-normalization";
import { notDeleted } from "~/server/db/helpers/predicates";
export { fuzzyEntityKindSql } from "~/server/db/search-document-index";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { textArrayMatchSql } from "~/server/lib/name-alias-match";

export const isShortcodeCandidate = (normalized: string): boolean =>
  /^[a-z]{2,5}-[a-z0-9]{3,}$/iu.test(normalized);

export const exactCodeMatch = (normalized: string): SQL =>
  isShortcodeCandidate(normalized)
    ? sql`sd."entityId" = (SELECT e."id" FROM "Entity" e WHERE e."shortcode" = ${normalized.toUpperCase()})`
    : sql`false`;

/** Terms and prefix query are shared by command search and scoped list search. */
export const searchTerms = (query: string): string[] =>
  normalizeSearchText(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

export const buildPrefixTsQuery = (query: string): string =>
  searchTerms(query)
    .map((term) => `${term.replace(/[':&|!()]/g, "")} :*`.replace(" ", ""))
    .join(" & ");

export function buildLexicalTsQuerySql(query: string): SQL {
  const prefix = sql`to_tsquery('simple', ${buildPrefixTsQuery(query)})`;
  const english = sql`plainto_tsquery('english', ${normalizeSearchText(query)})`;
  return sql`CASE WHEN numnode(${english}) = 0 THEN ${prefix} ELSE ${prefix} || ${english} END`;
}

export const SEARCH_VECTOR_PART_CHARS = 24_000;

export function dualSearchVector(value: SQL): SQL {
  const part = sql`left(${value}, ${SEARCH_VECTOR_PART_CHARS})`;
  return sql`(to_tsvector('simple', ${part}) || to_tsvector('english', ${part}))`;
}

// Keep fuzzy at 5. Within text hits prefer entity content, then literal prefixes.
export const lexicalTierSql = (normalized: string): SQL => sql`CASE
  WHEN ${exactCodeMatch(normalized)} THEN 0
  WHEN lower(sd.title) = ${normalized} THEN 1
  WHEN ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "exact" })} THEN 2
  WHEN lower(sd.title) LIKE ${`${normalized}%`}
    OR ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "prefix" })} THEN 3
  WHEN sd."searchVector" @@ q.query THEN
    4 + CASE WHEN ${photoCaptionOnlySql} THEN 0.2 ELSE 0 END
      + CASE WHEN sd."searchVector" @@ q.prefix AND
          to_tsvector('simple', concat_ws(' ', left(sd.title, ${SEARCH_VECTOR_PART_CHARS}),
            left(concat_ws(' ', sd.subtitle, array_to_string(sd.aliases, ' '), array_to_string(sd.keywords, ' ')), ${SEARCH_VECTOR_PART_CHARS}),
            left(sd.body, ${SEARCH_VECTOR_PART_CHARS}), left(sd."imageText", ${SEARCH_VECTOR_PART_CHARS}))) @@ q.prefix
          THEN 0 ELSE 0.1 END
  ELSE 5 END`;

export const photoCaptionOnlySql = sql`(sd."imageText" <> ''
  AND ts_filter(sd."searchVector", '{D}') @@ q.query
  AND NOT (ts_filter(sd."searchVector", '{A,B,C}') @@ q.query))`;

export function cleanSnippet(raw: string | null | undefined): string | null {
  return (
    raw
      ?.replace(/\s+/gu, " ")
      .trim()
      .replace(/^(?:(?:category|brand|notes):\s*)+/iu, "") || null
  );
}

export const matchSnippetSql = sql`CASE WHEN c."matchField" = ${sqlEnumConstant(searchMatchFieldSchema, "body")} THEN
  ts_headline(CASE WHEN to_tsvector('simple', snippet.text) @@ q.prefix THEN 'simple'::regconfig ELSE 'english'::regconfig END,
    snippet.text, q.query, 'MaxWords=16, MinWords=6, MaxFragments=1, StartSel=<<, StopSel=>>')
  ELSE NULL END`;

export const snippetTextSql = sql`CROSS JOIN LATERAL (SELECT left(
  CASE WHEN c."matchReason" = 'Photo caption match' THEN c."imageText" ELSE c.body END,
  ${SEARCH_VECTOR_PART_CHARS}) AS text) snippet`;

/**
 * Any-token prefix query. `buildPrefixTsQuery` ANDs every token, so a longer
 * requested name ("Organic Example Fruit") never matches a shorter stored
 * one ("Example Fruit"); name resolution wants the ranked OR instead, where
 * `ts_rank_cd` puts the rows covering most tokens first.
 */
export const buildAnyPrefixTsQuery = (query: string): string =>
  searchTerms(query)
    .map((term) => `${term.replace(/[':&|!()]/g, "")}:*`)
    .join(" | ");

/** Indexed admission is a superset; the shared matcher still decides eligibility. */
export function indexedSearchArrayMatch(values: SQL, normalized: string): SQL {
  const match = textArrayMatchSql({
    values,
    query: normalized,
    match: "exact-or-prefix",
  });
  // Preserve LIKE's existing wildcard/escape behavior and uncapped internal calls.
  if (normalized.length > 200 || /[%_\\]/u.test(normalized)) return match;
  const prefix = sql`search_name_prefixes(${values})`;
  const query = `'${normalized.replaceAll("'", "''")}':*`;
  return sql`((${prefix} @@ ${query}::tsquery OR ${prefix} IS NULL) AND ${match})`;
}

/**
 * Trigram typo matching, for names only. A lone token holding a digit is a
 * code (tracking number, order or reference), where a near-match is a
 * different record, so it matches only exactly, by prefix or by full text.
 */
export const typoMatch = (normalized: string): SQL =>
  [...normalized].length >= 3 &&
  (normalized.includes(" ") || !/\p{N}/u.test(normalized))
    ? sql`sd."normalizedText" % ${normalized}`
    : sql`false`;

/**
 * The deliberately uncapped lexical eligibility used by an entity list.
 *
 * Global command search applies a small fuzzy-candidate cap after using this
 * same vocabulary; a scoped list must not, because an otherwise matching row
 * on page two is still part of that list's truthful count and pagination.
 */
export const lexicalEligibility = (
  entity: SearchableEntity,
  entityId: AnyColumn,
  query: string | undefined,
): SQL | undefined => {
  const normalized = query === undefined ? "" : normalizeSearchText(query);
  const tsQuery = query === undefined ? "" : buildPrefixTsQuery(query);
  if (!normalized || !tsQuery) return undefined;
  return sql`EXISTS (
    SELECT 1
    FROM "SearchDocument" sd
    WHERE ${notDeleted("sd")}
      AND sd."entityKind" = ${entity}
      AND sd."entityId" = ${entityId}
      AND (
        ${exactCodeMatch(normalized)}
        OR lower(sd.title) = ${normalized}
        OR ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "exact" })}
        OR lower(sd.title) LIKE ${`${normalized}%`}
        OR ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "prefix" })}
        OR sd."searchVector" @@ (${buildLexicalTsQuerySql(normalized)})
        OR ${typoMatch(normalized)}
      )
  )`;
};

/** One scalar relevance expression, ordered exactly like the command search. */
export const lexicalRelevance = (
  entity: SearchableEntity,
  entityId: AnyColumn,
  query: string,
): SQL => {
  const normalized = normalizeSearchText(query);
  const tsQuery = buildPrefixTsQuery(query);
  return sql`(
    SELECT
      ${lexicalTierSql(normalized)} * 1000000
      - ts_rank_cd(sd."searchVector", q.query) * 1000
      - similarity(sd."normalizedText", ${normalized})
    FROM "SearchDocument" sd
    CROSS JOIN (SELECT ${buildLexicalTsQuerySql(normalized)} AS query, to_tsquery('simple', ${tsQuery}) AS prefix) q
    WHERE ${notDeleted("sd")}
      AND sd."entityKind" = ${entity}
      AND sd."entityId" = ${entityId}
    LIMIT 1
  )`;
};
