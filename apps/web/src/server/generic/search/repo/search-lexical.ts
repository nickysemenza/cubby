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

/** Postgres owns the stopword list: English drops the term and simple keeps it. */
const isStopwordSql = (term: string): SQL =>
  sql`(length(to_tsvector('english', ${term}::text)) = 0 AND length(to_tsvector('simple', ${term}::text)) > 0)`;

/**
 * A stopword with a term after it can be part of a name ("the loom"), and
 * English full text would drop it and match the rest alone. A trailing one
 * ("kiehl's", a half-typed "blue an") binds nothing and changes nothing.
 */
function stopwordShape(terms: readonly string[]) {
  const leading = terms.slice(0, -1);
  const bound =
    leading.length === 0
      ? sql`false`
      : sql`(${sql.join(leading.map(isStopwordSql), sql` OR `)})`;
  const contentCount = sql.join(
    terms.map((term) => sql`(NOT ${isStopwordSql(term)})::int`),
    sql` + `,
  );
  return {
    bound,
    /** One content word plus its stopwords: that word alone is not the name. */
    loneWord: sql`(${bound} AND (${contentCount}) < 2)`,
  };
}

/**
 * A content word after a bound stopword, plus its stem: English full text is
 * ruled out there, so "t shirts" would otherwise miss "T-shirt". The y/ies
 * forms undo the stemmer's "berri".
 */
function boundWordSql(term: string, weights: "" | "AB"): SQL {
  const stem = sql`(tsvector_to_array(to_tsvector('english', ${term}::text)))[1]`;
  const exact = weights && `:${weights}`;
  return sql`'(' || ${term}::text || ${`:*${weights}`}::text
    || CASE WHEN ${stem} <> ${term}::text THEN ' | ' || ${stem} || ${exact}::text ELSE '' END
    || CASE WHEN ${stem} LIKE '%i' AND ${term}::text ~ '(y|ies)$'
         THEN ' | ' || left(${stem}, -1) || ${`y${exact}`}::text || ' | ' || ${stem} || ${`es${exact}`}::text
         ELSE '' END
    || ')'`;
}

/**
 * The `simple` prefix query, with every stopword adjacent to the term after it,
 * and the looser form one name field may satisfy with its words apart, so
 * "down jacket" still finds "Down puffer jacket".
 */
function boundPrefixTsQuerySql(terms: readonly string[]) {
  const query = (weights: "" | "AB", afterStopword: string) =>
    sql`to_tsquery('simple', ${sql.join(
      terms.map((term, index) => {
        const stopword = isStopwordSql(term);
        const word = boundWordSql(term, weights);
        return index === terms.length - 1
          ? sql`CASE WHEN ${stopword} THEN ${term}::text || ${`:*${weights}`}::text ELSE ${word} END`
          : sql`CASE WHEN ${stopword} THEN ${term}::text || ${afterStopword}::text ELSE ${word} || ' & ' END`;
      }),
      sql` || `,
    )})`;
  return { phrase: query("", " <-> "), names: query("AB", ":AB & ") };
}

/**
 * One row of query columns for the `q` that the fragments below read. `query`
 * admits from the GIN index: every term as a prefix, or the English stems, which
 * drop a bound stopword and so count only with two content words. `phrase` is
 * NULL unless a stopword is bound. All immutable, so the planner folds them.
 */
export function lexicalQuerySql(query: string): SQL {
  const terms = searchTerms(query);
  // Punctuation alone has no terms to build a query from, and matches no text.
  if (terms.length === 0)
    return sql`SELECT ''::tsquery AS query, ''::tsquery AS prefix,
      NULL::tsquery AS phrase, ''::tsquery AS names, ''::tsquery AS english`;
  const prefix = sql`to_tsquery('simple', ${buildPrefixTsQuery(query)})`;
  const { bound, loneWord } = stopwordShape(terms);
  const { phrase, names } = boundPrefixTsQuerySql(terms);
  const english = sql`CASE WHEN ${loneWord} THEN ''::tsquery
    ELSE plainto_tsquery('english', ${normalizeSearchText(query)}) END`;
  return sql`SELECT
    CASE WHEN ${bound} THEN ${phrase} || ${names} ELSE ${prefix} END || ${english} AS query,
    ${prefix} AS prefix,
    CASE WHEN ${bound} THEN ${phrase} END AS phrase,
    ${names} AS names,
    ${english} AS english`;
}

const SEARCH_VECTOR_PART_CHARS = 24_000;
const TYPO_WORD_SIMILARITY = 0.4;

function dualSearchVector(value: SQL): SQL {
  const part = sql`left(${value}, ${SEARCH_VECTOR_PART_CHARS})`;
  return sql`(to_tsvector('simple', ${part}) || to_tsvector('english', ${part}))`;
}

/** Title is weight A, other names B, body C and photo captions D. */
export const weightedSearchVector = (
  value: SQL,
  weight: "A" | "B" | "C" | "D",
): SQL => sql`setweight(${dualSearchVector(value)}, ${weight}::"char")`;

const cappedSql = (value: SQL): SQL =>
  sql`left(${value}, ${SEARCH_VECTOR_PART_CHARS})`;
/** The elements of a `text[]`, under the cap they share in the stored vector. */
const cappedElementsSql = (values: SQL): SQL =>
  sql`string_to_array(${cappedSql(sql`array_to_string(${values}, chr(31))`)}, chr(31))`;

/**
 * The body lists values as `label: a, b` lines, so a list comma and a new label
 * also end a phrase. A wrapped line of prose does not.
 */
const bodySegmentsSql = sql`to_jsonb(regexp_split_to_array(${cappedSql(sql`sd.body`)}, ${", |\\n(?=[A-Za-z][A-Za-z ]*: )"}))`;

const titleNames = sql`ARRAY[${cappedSql(sql`sd.title`)}]`;
const documentNames = sql`(${titleNames} || ${cappedElementsSql(sql`array_prepend(sd.subtitle, sd.aliases || sd.keywords)`)})`;

/**
 * Whether these fields match `q`. `vector` only admits: it joins each field's
 * `simple` and `english` halves, then the fields, so it puts words next to each
 * other that never were. A bound stopword is rechecked against the text, where
 * a `jsonb` array leaves a position gap between elements.
 */
const fieldsMatchSql = (fields: {
  vector: SQL;
  names: SQL;
  texts?: readonly SQL[];
}): SQL =>
  sql`(${fields.vector} @@ q.query AND CASE WHEN q.phrase IS NULL THEN true ELSE
    ${fields.vector} @@ q.english
    OR EXISTS (SELECT 1 FROM unnest(${fields.names}) AS name(value)
      WHERE setweight(to_tsvector('simple', name.value), 'A') @@ q.names)
    OR to_tsvector('simple', jsonb_build_array(${sql.join(
      [sql`to_jsonb(${fields.names})`, ...(fields.texts ?? [])],
      sql`, `,
    )})) @@ q.phrase
  END)`;

export const documentMatchSql = fieldsMatchSql({
  vector: sql`sd."searchVector"`,
  names: documentNames,
  texts: [bodySegmentsSql, cappedSql(sql`sd."imageText"`)],
});

const photoCaptionOnlySql = sql`(sd."imageText" <> ''
  AND ${fieldsMatchSql({
    vector: sql`ts_filter(sd."searchVector", '{D}')`,
    names: sql`ARRAY[]::text[]`,
    texts: [cappedSql(sql`sd."imageText"`)],
  })}
  AND NOT ${fieldsMatchSql({
    vector: sql`ts_filter(sd."searchVector", '{A,B,C}')`,
    names: documentNames,
    texts: [bodySegmentsSql],
  })})`;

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
  WHEN ${documentMatchSql} THEN ${textTierSql}
  ELSE 5 END`;

/**
 * How a ranked row (`r.tier`) matched: its kind, field and reason columns.
 * Flat and grouped search both select these, so a hit reads the same in each.
 */
export const matchClassificationSql = (normalized: string): SQL => {
  const aliases = sql`sd.aliases`;
  const keywords = sql`sd.keywords`;
  const titleText = fieldsMatchSql({
    vector: weightedSearchVector(sql`sd.title`, "A"),
    names: titleNames,
  });
  const aliasText = fieldsMatchSql({
    vector: weightedSearchVector(sql`array_to_string(sd.aliases, ' ')`, "B"),
    names: cappedElementsSql(aliases),
  });
  const keywordText = fieldsMatchSql({
    vector: weightedSearchVector(sql`array_to_string(sd.keywords, ' ')`, "B"),
    names: cappedElementsSql(keywords),
  });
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
      WHEN ${documentMatchSql} THEN ${searchMatchFieldSql("body")}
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
      WHEN ${documentMatchSql} THEN 'Body text match'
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
    ? sql`(sd."normalizedText" % ${normalized} AND ${loneWordTypoGuard(searchTerms(normalized))})`
    : sql`false`;

/**
 * "the loom" is trigram-close to a title that is just "loom". For a lone content
 * word the title must also hold the stopwords and something like that word.
 */
function loneWordTypoGuard(terms: readonly string[]): SQL {
  if (terms.length < 2) return sql`true`;
  const stopwords = sql.join(
    terms.map(
      (term) =>
        sql`CASE WHEN ${isStopwordSql(term)} THEN to_tsquery('simple', ${term}::text) ELSE ''::tsquery END`,
    ),
    sql` && `,
  );
  const content = sql.join(
    terms.map(
      (term) =>
        sql`CASE WHEN ${isStopwordSql(term)} THEN '' ELSE ${term}::text || ' ' END`,
    ),
    sql` || `,
  );
  return sql`CASE WHEN ${stopwordShape(terms).loneWord}
    THEN to_tsvector('simple', sd."normalizedText") @@ (${stopwords})
      AND ((${content}) = '' OR word_similarity(${content}, sd."normalizedText") >= ${TYPO_WORD_SIMILARITY})
    ELSE true END`;
}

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
    CROSS JOIN (${lexicalQuerySql(normalized)}) q
    WHERE ${notDeleted("sd")}
      AND sd."entityKind" = ${entity}
      AND sd."entityId" = ${entityId}
      AND (
        ${exactCodeMatch(normalized)}
        OR lower(sd.title) = ${normalized}
        OR ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "exact" })}
        OR lower(sd.title) LIKE ${`${normalized}%`}
        OR ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "prefix" })}
        OR ${documentMatchSql}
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
  return sql`(
    SELECT
      ${lexicalTierSql(normalized)} * 1000000
      - ts_rank_cd(sd."searchVector", q.query) * 1000
      - similarity(sd."normalizedText", ${normalized})
    FROM "SearchDocument" sd
    CROSS JOIN (${lexicalQuerySql(normalized)}) q
    WHERE ${notDeleted("sd")}
      AND sd."entityKind" = ${entity}
      AND sd."entityId" = ${entityId}
    LIMIT 1
  )`;
};
