import {
  fuzzyExcludedEntityKinds,
  searchableEntitySchema,
  searchMatchFieldSchema,
  searchMatchKindSchema,
  type SearchableEntity,
  type SearchMatchField,
  type SearchMatchKind,
} from "@cubby/schemas/search";
import { type AnyColumn, sql, type SQL } from "drizzle-orm";

import { normalizeSearchText } from "~/lib/search-normalization";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { textArrayMatchSql } from "~/server/lib/name-alias-match";

export const searchMatchKindSql = (kind: SearchMatchKind) =>
  sqlEnumConstant(searchMatchKindSchema, kind);
export const searchMatchFieldSql = (field: SearchMatchField) =>
  sqlEnumConstant(searchMatchFieldSchema, field);

export const fuzzyEntityKindSql = (entityKind: SQL | AnyColumn): SQL =>
  sql`${entityKind} NOT IN (${sqlEnumList(searchableEntitySchema, fuzzyExcludedEntityKinds)})`;

const isShortcodeCandidate = (normalized: string): boolean =>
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

/** The query's terms as the `text[]` every hit carries for highlighting. */
export const searchTermsSql = (query: string): SQL => {
  const terms = searchTerms(query);
  return terms.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(
        terms.map((term) => sql`${term}`),
        sql`, `,
      )}]::text[]`;
};

export const buildPrefixTsQuery = (query: string): string =>
  searchTerms(query)
    .map((term) => `${term.replace(/[':&|!()]/g, "")} :*`.replace(" ", ""))
    .join(" & ");

export function buildLexicalTsQuerySql(query: string): SQL {
  const prefix = sql`to_tsquery('simple', ${buildPrefixTsQuery(query)})`;
  const english = sql`plainto_tsquery('english', ${normalizeSearchText(query)})`;
  return sql`CASE WHEN numnode(${english}) = 0 THEN ${prefix} ELSE ${prefix} || ${english} END`;
}

const SEARCH_VECTOR_PART_CHARS = 24_000;

export function dualSearchVector(value: SQL): SQL {
  const part = sql`left(${value}, ${SEARCH_VECTOR_PART_CHARS})`;
  return sql`(to_tsvector('simple', ${part}) || to_tsvector('english', ${part}))`;
}

const photoCaptionOnlySql = sql`(sd."imageText" <> ''
  AND ts_filter(sd."searchVector", '{D}') @@ q.query
  AND NOT (ts_filter(sd."searchVector", '{A,B,C}') @@ q.query))`;

/** Title arm of the candidate scan; LIKE wildcards keep the equality branch. */
export const titlePrefixMatch = (normalized: string): SQL =>
  /[%_\\]/u.test(normalized)
    ? sql`(lower(sd.title) = ${normalized} OR lower(sd.title) LIKE ${`${normalized}%`})`
    : sql`lower(sd.title) LIKE ${`${normalized}%`}`;

const nameMatch = (
  values: SQL,
  normalized: string,
  match: "exact" | "prefix" | "exact-or-prefix",
) => textArrayMatchSql({ values, query: normalized, match });
const allNames = sql`sd.aliases || sd.keywords`;

/*
 * Match tiers: 0 shortcode, 1 title, 2 alias or keyword, 3 prefix, 4 full text,
 * 5 fuzzy. The arm tiers below score rows that arm already admitted;
 * `lexicalTierSql` scores any row.
 */
export const titleTierSql = (normalized: string): SQL =>
  sql`CASE WHEN lower(sd.title) = ${normalized} THEN 1 ELSE 3 END`;
export const nameTierSql = (normalized: string): SQL =>
  sql`CASE WHEN ${nameMatch(allNames, normalized, "exact")} THEN 2 ELSE 3 END`;
// Within text hits prefer entity content, then literal prefixes.
export const textTierSql = sql`(4 + CASE WHEN ${photoCaptionOnlySql} THEN 0.2 ELSE 0 END
      + CASE WHEN sd."searchVector" @@ q.prefix THEN 0 ELSE 0.1 END)`;

export const lexicalTierSql = (normalized: string): SQL => sql`CASE
  WHEN ${exactCodeMatch(normalized)} THEN 0
  WHEN lower(sd.title) = ${normalized} THEN 1
  WHEN ${nameMatch(allNames, normalized, "exact")} THEN 2
  WHEN lower(sd.title) LIKE ${`${normalized}%`}
    OR ${nameMatch(allNames, normalized, "prefix")} THEN 3
  WHEN sd."searchVector" @@ q.query THEN ${textTierSql}
  ELSE 5 END`;

/**
 * How a ranked row (`r.tier`) matched: its kind, field and reason columns.
 * Flat and grouped search both select these, so a hit reads the same in each.
 */
export const matchClassificationSql = (normalized: string): SQL => {
  const aliases = sql`sd.aliases`;
  const keywords = sql`sd.keywords`;
  const titleText = sql`${dualSearchVector(sql`sd.title`)} @@ q.query`;
  const aliasText = sql`${dualSearchVector(sql`array_to_string(sd.aliases, ' ')`)} @@ q.query`;
  const keywordText = sql`${dualSearchVector(sql`array_to_string(sd.keywords, ' ')`)} @@ q.query`;
  return sql`CASE
      WHEN r.tier <= 2 THEN ${searchMatchKindSql("exact")}
      WHEN r.tier = 3 THEN ${searchMatchKindSql("prefix")}
      WHEN r.tier < 5 THEN ${searchMatchKindSql("text")}
      ELSE ${searchMatchKindSql("fuzzy")}
    END AS "matchKind",
    CASE
      WHEN r.tier = 0 THEN ${searchMatchFieldSql("shortcode")}
      WHEN lower(sd.title) = ${normalized} OR lower(sd.title) LIKE ${`${normalized}%`} THEN ${searchMatchFieldSql("title")}
      WHEN ${nameMatch(aliases, normalized, "exact-or-prefix")} THEN ${searchMatchFieldSql("alias")}
      WHEN ${nameMatch(keywords, normalized, "exact-or-prefix")} THEN ${searchMatchFieldSql("keyword")}
      WHEN ${titleText} THEN ${searchMatchFieldSql("title")}
      WHEN ${aliasText} THEN ${searchMatchFieldSql("alias")}
      WHEN ${keywordText} THEN ${searchMatchFieldSql("keyword")}
      WHEN ${photoCaptionOnlySql} THEN ${searchMatchFieldSql("imageCaption")}
      WHEN sd."searchVector" @@ q.query THEN ${searchMatchFieldSql("body")}
      ELSE ${searchMatchFieldSql("title")}
    END AS "matchField",
    CASE
      WHEN r.tier = 0 THEN 'Exact shortcode match'
      WHEN r.tier = 1 THEN 'Exact title match'
      WHEN ${nameMatch(aliases, normalized, "exact")} THEN 'Exact alias match'
      WHEN ${nameMatch(keywords, normalized, "exact")} THEN 'Exact identifier match'
      WHEN lower(sd.title) LIKE ${`${normalized}%`} THEN 'Title prefix match'
      WHEN ${nameMatch(aliases, normalized, "prefix")} THEN 'Alias prefix match'
      WHEN ${nameMatch(keywords, normalized, "prefix")} THEN 'Identifier prefix match'
      WHEN ${titleText} THEN 'Title text match'
      WHEN ${aliasText} THEN 'Alias text match'
      WHEN ${keywordText} THEN 'Identifier text match'
      WHEN ${photoCaptionOnlySql} THEN 'Photo caption match'
      WHEN sd."searchVector" @@ q.query THEN 'Body text match'
      ELSE 'Title typo match'
    END AS "matchReason"`;
};

export function cleanSnippet(raw: string | null | undefined): string | null {
  return (
    raw
      ?.replace(/\s+/gu, " ")
      .trim()
      .replace(/^(?:(?:category|brand|notes):\s*)+/iu, "") || null
  );
}

export const matchSnippetSql = sql`CASE WHEN c."matchField" IN (${searchMatchFieldSql("body")}, ${searchMatchFieldSql("imageCaption")}) THEN
  ts_headline(CASE WHEN to_tsvector('simple', snippet.text) @@ q.prefix THEN 'simple'::regconfig ELSE 'english'::regconfig END,
    snippet.text, q.query, 'MaxWords=16, MinWords=6, MaxFragments=1, StartSel=<<, StopSel=>>')
  ELSE NULL END`;

export const snippetTextSql = sql`CROSS JOIN LATERAL (SELECT left(
  CASE WHEN c."matchField" = ${searchMatchFieldSql("imageCaption")} THEN c."imageText" ELSE c.body END,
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
export function indexedSearchArrayMatch(
  values: SQL,
  prefixVector: SQL,
  normalized: string,
): SQL {
  const match = textArrayMatchSql({
    values,
    query: normalized,
    match: "exact-or-prefix",
  });
  // Preserve LIKE's existing wildcard/escape behavior and uncapped internal calls.
  if (normalized.length > 200 || /[%_\\]/u.test(normalized)) return match;
  const query = `'${normalized.replaceAll("'", "''")}':*`;
  return sql`((${prefixVector} @@ ${query}::tsquery OR ${prefixVector} IS NULL) AND ${match})`;
}

/**
 * Trigram typo matching, for names only. A lone token holding a digit is a
 * code (tracking number, order or reference), where a near-match is a
 * different record, so it matches only exactly, by prefix or by full text.
 */
export const typoMatch = (normalized: string): SQL =>
  Array.from(normalized).length >= 3 &&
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
