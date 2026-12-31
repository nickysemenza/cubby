import {
  fuzzyExcludedEntityKinds,
  searchableEntitySchema,
  searchMatchFieldSchema,
  searchMatchKindSchema,
  type SearchableEntity,
  type SearchHit,
  type SearchMatchField,
  type SearchMatchKind,
} from "@cubby/schemas/search";
import { type AnyColumn, sql, type SQL } from "drizzle-orm";

import { env } from "~/env";
import { normalizeSearchText } from "~/lib/search-normalization";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { textArrayMatchSql } from "~/server/lib/name-alias-match";

import {
  englishStemSql,
  exactNameTagSql,
  NAME_TAGS_RANK_INDEX,
  NOTE_TAGS_RANK_INDEX,
  RANK_INDEX_LIMIT,
  SEARCH_STOPWORDS,
  TAG_PREFIX_CHARS,
  tagKindSql,
} from "./search-tags";

/*
 * Lexical search over the tags of `search-tags.ts`. Command search and lists
 * share the words, the eligibility and the tiers below; they differ only in
 * how rows are reached. Command search reads the best rows of each kind, a
 * list reads every match of one kind.
 *
 * Fragments read two aliases: `sd`, the document, and `q`, that document
 * kind's row of `lexicalQueriesSql`.
 */

export const searchMatchKindSql = (kind: SearchMatchKind) =>
  sqlEnumConstant(searchMatchKindSchema, kind);
export const searchMatchFieldSql = (field: SearchMatchField) =>
  sqlEnumConstant(searchMatchFieldSchema, field);

export const fuzzyEntityKindSql = (entityKind: SQL | AnyColumn): SQL =>
  sql`${entityKind} NOT IN (${sqlEnumList(searchableEntitySchema, fuzzyExcludedEntityKinds)})`;

const isShortcodeCandidate = (normalized: string): boolean =>
  /^[a-z]{2,5}-[a-z0-9]{3,}$/iu.test(normalized);

const exactCodeMatch = (normalized: string): SQL =>
  isShortcodeCandidate(normalized)
    ? sql`sd."entityId" = (SELECT e."id" FROM "Entity" e WHERE e."shortcode" = ${normalized.toUpperCase()})`
    : sql`false`;

/** Splits like the stored tags do: PostgreSQL's `[:alnum:]` is letters plus 0-9. */
export const searchTerms = (query: string): string[] =>
  normalizeSearchText(query)
    .split(/[^\p{Alphabetic}0-9]+/u)
    .filter(Boolean);

const textArraySql = (values: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

/** The query's terms as the `text[]` every hit carries for highlighting. */
export const searchTermsSql = (query: string): SQL =>
  textArraySql(searchTerms(query));

const isStopword = (term: string) => SEARCH_STOPWORDS.has(term);

export interface LexicalQuery {
  normalized: string;
  /** The words a match must hold. */
  words: readonly string[];
  /**
   * Set when a stopword is all that keeps the query from being one common word
   * ("the loom"): the words must then sit close together in one name, or next
   * to each other in the notes or a caption.
   */
  oneName: boolean;
  /** The one word of a `oneName` query that notes are tagged with, if any. */
  noteWord: string | undefined;
}

/** Undefined when the query holds no word to look for. */
export function parseLexicalQuery(query: string): LexicalQuery | undefined {
  const terms = searchTerms(query);
  if (terms.length === 0) return undefined;
  const content = [...new Set(terms.filter((term) => !isStopword(term)))];
  // A trailing stopword ("kiehl's", a half-typed "blue an") binds nothing.
  const bound = terms.slice(0, -1).some(isStopword);
  const oneName = content.length === 0 || (content.length === 1 && bound);
  return {
    normalized: normalizeSearchText(query),
    words: oneName ? terms : content,
    oneName,
    noteWord: oneName ? content[0] : undefined,
  };
}

const NAME_WORD_GAP = 3;
/**
 * What may stand between two words of a phrase in the notes. The body lists
 * values as `label: a, b` lines, so a list comma or a new label ends a phrase;
 * a wrapped line of prose does not.
 */
const PHRASE_GAP = "(?!, |\\n[a-z][a-z ]*: )[^[:alnum:]]+";
const longWords = (words: readonly string[]) =>
  words.filter((word) => word.length > TAG_PREFIX_CHARS);

/**
 * One row of search conditions per kind. `@` in a template stands for the
 * kind's tag; stems need PostgreSQL's dictionary, so SQL assembles them. All of
 * it is immutable, so one kind folds to constants the planner can estimate.
 */
function lexicalQueriesSql(
  { normalized, words, oneName, noteWord }: LexicalQuery,
  kinds: readonly SearchableEntity[],
): SQL {
  const stem = (word: string) =>
    sql`coalesce(${englishStemSql(sql`${word}::text`)}, ${word}::text)`;
  const whole = (word: string) => sql`'@s' || ${stem(word)}`;
  const start = (word: string) =>
    sql`${`@z${Array.from(word).slice(0, TAG_PREFIX_CHARS).join("")}`}::text`;
  // Only the last word can be half typed when the words are bound in one name.
  const name = (word: string, index: number) =>
    oneName && index < words.length - 1 && isStopword(word)
      ? sql`'(' || ${whole(word)} || ')'`
      : sql`'(' || ${start(word)} || ' | ' || ${whole(word)} || ')'`;
  const note = (word: string) => sql`'@n' || ${stem(word)}`;
  const joined = (parts: readonly SQL[], separator: string) =>
    sql.join([...parts], sql` || ${separator}::text || `);
  const names = words.map(name);
  const allNames =
    oneName && names.length > 1
      ? joined(
          names.slice(1).map((next, index) => {
            const pair = Array.from(
              { length: NAME_WORD_GAP },
              (_, gap) =>
                sql`${names[index]!} || ${` <${gap + 1}> `}::text || ${next}`,
            );
            return sql`'(' || ${joined(pair, " | ")} || ')'`;
          }),
          " & ",
        )
      : joined(names, " & ");
  const tagged = (template: SQL) => sql`replace(${template}, '@', kind.tag)`;
  // Admitted rows hold the stem, so its spelling only has to start the word
  // here. "berries" stems to "berri", which "berry" does not start with.
  const phrase = words.map((word) =>
    isStopword(word)
      ? sql`${`\\m${word}\\M`}::text`
      : sql`'\\m' || regexp_replace(${stem(word)}, 'i$', '[iy]') || '[[:alnum:]]*'`,
  );
  const columns: ReadonlyArray<readonly [string, SQL]> = [
    [
      "exact",
      sql`(kind.tag || ${exactNameTagSql(sql`${normalized}::text`)})::tsquery`,
    ],
    ["names", sql`${tagged(allNames)}::tsquery`],
    ["whole", sql`${tagged(joined(words.map(whole), " & "))}::tsquery`],
    [
      "nameRank",
      sql`${tagged(
        joined(
          words.flatMap((word) => [start(word), whole(word)]),
          " ",
        ),
      )}::tsvector`,
    ],
    ["noteRank", sql`${tagged(joined(words.map(note), " "))}::tsvector`],
    ...(noteWord === undefined
      ? []
      : [
          [
            "noteWord",
            sql`${tagged(sql`${whole(noteWord)} || ' | ' || ${note(noteWord)}`)}::tsquery`,
          ] as const,
          ["phrase", joined(phrase, PHRASE_GAP)] as const,
        ]),
    ...(oneName
      ? []
      : words.flatMap((word, index) => [
          [`name${index}`, sql`${tagged(name(word, index))}::tsquery`] as const,
          [`note${index}`, sql`${tagged(note(word))}::tsquery`] as const,
          [
            `body${index}`,
            sql`${tagged(sql`${note(word)} || ':C'`)}::tsquery`,
          ] as const,
        ])),
    ...longWords(words).flatMap((word, index) => [
      [
        `long${index}`,
        sql`${tagged(sql`${whole(word)} || ' | ' || ${note(word)}`)}::tsquery`,
      ] as const,
    ]),
  ];
  return sql`SELECT kind.name AS kind, ${sql.join(
    columns.map(
      ([column, value]) => sql`${value} AS ${sql.identifier(column)}`,
    ),
    sql`, `,
  )}
    FROM (SELECT name, ${tagKindSql(sql`name`)} AS tag FROM (VALUES (${sqlEnumList(searchableEntitySchema, kinds, "), (")})) AS kinds(name)) kind`;
}

/** Whether the words follow each other in the notes or in the captions. */
const phraseSql = (field: "body" | "caption"): SQL => {
  const text =
    field === "body"
      ? sql`concat_ws(', ', sd.subtitle, sd.body)`
      : sql`sd."imageText"`;
  return sql`lower(left(${text}, ${SEARCH_VECTOR_PART_CHARS})) ~ q.phrase`;
};

/** `note` accepts the body and captions; `body` leaves captions out. */
const everyWordSql = (query: LexicalQuery, note: "note" | "body"): SQL => {
  if (query.oneName) {
    const named = sql`sd."nameTags" @@ q.names`;
    if (query.noteWord === undefined) return named;
    const fields =
      note === "body" ? (["body"] as const) : (["body", "caption"] as const);
    return sql`(${named} OR ((sd."nameTags" @@ q."noteWord" OR sd."noteTags" @@ q."noteWord")
      AND (${sql.join(fields.map(phraseSql), sql` OR `)})))`;
  }
  return sql`(${sql.join(
    query.words.map(
      (_, index) =>
        sql`(sd."nameTags" @@ q.${sql.identifier(`name${index}`)} OR sd."noteTags" @@ q.${sql.identifier(`${note}${index}`)})`,
    ),
    sql` AND `,
  )})`;
};

const namesTextSql = sql`lower(concat_ws(' ', sd.title, array_to_string(sd.aliases || sd.keywords, ' ')))`;

/** Every word is in the document. A word longer than its tag is read in full. */
function eligibleSql(query: LexicalQuery): SQL {
  const long = longWords(query.words).map(
    (word, index) =>
      sql` AND (strpos(${namesTextSql}, ${word}) > 0
        OR sd."nameTags" @@ q.${sql.identifier(`long${index}`)} OR sd."noteTags" @@ q.${sql.identifier(`long${index}`)})`,
  );
  return sql`(${everyWordSql(query, "note")}${sql.join(long, sql``)})`;
}

const TYPO_TIER = 5;
const allNamesSql = sql`sd.aliases || sd.keywords`;

/**
 * The match tier, NULL when a word is missing: 0 shortcode, 1 title, 2 alias or
 * keyword, 3 starts with the query, 4 whole name words, 4.1 word starts,
 * 4.2 notes, 4.3 photo captions. Typos (5) are never eligible here.
 */
const tierSql = (query: LexicalQuery): SQL => {
  const { normalized } = query;
  return sql`(CASE
    WHEN ${exactCodeMatch(normalized)} THEN 0
    WHEN lower(sd.title) = ${normalized} THEN 1
    WHEN ${textArrayMatchSql({ values: allNamesSql, query: normalized, match: "exact" })} THEN 2
    WHEN starts_with(lower(sd.title), ${normalized})
      OR ${textArrayMatchSql({ values: allNamesSql, query: normalized, match: "prefix" })} THEN 3
    WHEN NOT ${eligibleSql(query)} THEN NULL
    WHEN sd."nameTags" @@ q.names AND sd."nameTags" @@ q.whole THEN 4
    WHEN sd."nameTags" @@ q.names THEN 4.1
    WHEN ${everyWordSql(query, "body")} THEN 4.2
    ELSE 4.3 END)::double precision`;
};

/** Rows of one kind that a scan returns before ranking. */
const KIND_CANDIDATES = 100;
/** Fewer direct matches than this also admit typos. */
const FEW_MATCHES = 12;
/**
 * A ranked scan of several words can fill up with documents holding only one of
 * them. Fewer full matches than this in a filled scan read the kind in full.
 */
const THIN_MATCHES = 20;

const candidateColumns = [
  "id",
  "entityId",
  "entityKind",
  "groupProductId",
  "groupRole",
  "updatedAt",
].map((name) => sql.identifier(name));

const ranksWithLakebase = () => env.LEXICAL_SEARCH_INDEX === "lakebase";

/**
 * Candidates from `scan`, a lateral subquery for each kind in `from` that
 * returns documents and a negative `distance`. In production that is BM25's,
 * which PostgreSQL also computes for one row, so documents reached by a ranked
 * scan and by a tag lookup share a scale.
 */
const hitsSql = (query: LexicalQuery, from: string, scan: SQL): SQL => sql`(
  SELECT ${sql.join(
    candidateColumns.map((column) => sql`sd.${column}`),
    sql`, `,
  )}, ${tierSql(query)} AS tier,
    (sd.distance / (sd.distance - 1))::double precision AS text_rank
  FROM ${sql.identifier(from)} q CROSS JOIN LATERAL ${scan} sd
  WHERE sd.distance < 0
)`;

const bm25Sql = (tags: string, rank: string, index: string): SQL =>
  sql`sd.${sql.identifier(tags)} <@> to_bm25query(q.${sql.identifier(rank)}, ${sql.raw(`'"${index}"'`)}::regclass)`;
const nameDistanceSql = bm25Sql("nameTags", "nameRank", NAME_TAGS_RANK_INDEX);
const noteDistanceSql = bm25Sql("noteTags", "noteRank", NOTE_TAGS_RANK_INDEX);

/** Every match of the kinds in `from`, or the best `limit` of each. */
const fullMatchesSql = (
  query: LexicalQuery,
  from: string,
  limit: number | undefined,
): SQL =>
  hitsSql(
    query,
    from,
    sql`(
      SELECT sd.*, ${
        ranksWithLakebase()
          ? sql`least(${nameDistanceSql}, ${noteDistanceSql})`
          : sql`-1 - similarity(sd."normalizedText", ${query.normalized})`
      } AS distance
      FROM "SearchDocument" sd
      WHERE ${notDeleted("sd")} AND sd."entityKind" = q.kind AND ${eligibleSql(query)}
      ${limit === undefined ? sql`` : sql`ORDER BY distance LIMIT ${limit}`}
    )`,
  );

/**
 * CTEs ending in `matched`, the best documents of each kind, and `capped`, the
 * kinds that may have more than were read.
 *
 * Lakebase ranks the documents holding any of the words by BM25, names first,
 * then notes in the room they leave. A query of several words always reads
 * both, because each word may be in a different place. BM25 favours short
 * documents that hold many word starts, so a name equal to the query, or one
 * with all of its words whole, is looked up apart.
 *
 * Without the configuration, as in development and tests, the same tags are
 * matched with `@@` and title similarity ranks them. Unsetting it in production
 * is safe.
 */
function rankedMatchesSql(query: LexicalQuery, limit: number): SQL {
  const filled = (hits: SQL) =>
    sql`SELECT "entityKind" FROM ${hits} GROUP BY 1 HAVING count(*) >= ${limit}`;
  if (!ranksWithLakebase())
    return sql`matched AS MATERIALIZED ${fullMatchesSql(query, "q", limit)},
      capped AS (${filled(sql`matched`)})`;
  const bm25 = (distance: SQL, room: SQL) =>
    hitsSql(
      query,
      "q",
      sql`(
        SELECT sd.*, ${distance} AS distance FROM "SearchDocument" sd
        WHERE ${notDeleted("sd")}
        ORDER BY distance LIMIT ${room}
      )`,
    );
  const several = query.words.length > 1;
  const sameTitle = sql`lower(sd.title) = ${query.normalized} DESC`;
  const exact = hitsSql(
    query,
    "q",
    several
      ? sql`(
          SELECT sd.*, ${nameDistanceSql} AS distance FROM "SearchDocument" sd
          WHERE ${notDeleted("sd")} AND sd."nameTags" @@ (q.exact || q.whole)
          ORDER BY ${sameTitle}, sd."nameTags" @@ q.exact DESC, distance LIMIT ${limit}
        )`
      : // One common word can be thousands of exact names, too many to rank.
        sql`(
          SELECT sd.*, ${nameDistanceSql} AS distance FROM (
            SELECT * FROM "SearchDocument" sd
            WHERE ${notDeleted("sd")} AND sd."nameTags" @@ q.exact
            ORDER BY ${sameTitle}, sd."updatedAt" DESC LIMIT ${limit}
          ) sd
        )`,
  );
  const notes = !query.oneName || query.noteWord !== undefined;
  const room = several
    ? sql`${limit}`
    : sql`${limit} - (SELECT count(*) FROM name_hits WHERE name_hits."entityKind" = q.kind)`;
  const scans = notes
    ? sql`(SELECT * FROM name_hits UNION ALL SELECT * FROM note_hits)`
    : sql`(SELECT * FROM name_hits)`;
  return sql`name_hits AS MATERIALIZED ${bm25(nameDistanceSql, sql`${limit}`)},
    ${notes ? sql`note_hits AS MATERIALIZED ${bm25(noteDistanceSql, room)},` : sql``}
    exact_hits AS MATERIALIZED ${exact},
    filled AS MATERIALIZED (${
      several && notes
        ? sql`${filled(sql`name_hits`)} UNION ${filled(sql`note_hits`)}`
        : filled(sql`${scans} scans`)
    }),
    ${
      several
        ? sql`thin AS MATERIALIZED (
            SELECT * FROM q WHERE q.kind IN (SELECT "entityKind" FROM filled)
              AND (SELECT count(DISTINCT id) FROM ${scans} scans
                WHERE scans."entityKind" = q.kind AND scans.tier IS NOT NULL) < ${THIN_MATCHES}
          ),
          full_hits AS MATERIALIZED ${fullMatchesSql(query, "thin", limit)},`
        : sql``
    }
    matched AS (
      SELECT * FROM ${scans} scans
      UNION ALL SELECT * FROM exact_hits
      ${several ? sql`UNION ALL SELECT * FROM full_hits` : sql``}
    ),
    capped AS (${
      several
        ? sql`SELECT "entityKind" FROM filled WHERE "entityKind" NOT IN (SELECT kind FROM thin)
            UNION ${filled(sql`full_hits`)}`
        : sql`SELECT "entityKind" FROM filled`
    })`;
}

/**
 * Titles one misspelling away. Every word must be close to one of the title's
 * own, so "blue aple" reaches "Blue apple cider" and not "Blue cable". A lone
 * token holding a digit is a code, where a near match is a different record.
 */
const typoSql = ({ normalized, words }: LexicalQuery): SQL => {
  if (
    Array.from(normalized).length < 3 ||
    (words.length === 1 && /\p{N}/u.test(normalized))
  )
    return sql`false`;
  const close = words.map((word) => {
    const starts = sql`sd."normalizedText" ~ ${`\\m${word}`}`;
    return Array.from(word).length < 3 || /\p{N}/u.test(word)
      ? starts
      : sql`(${starts} OR strict_word_similarity(${word}, sd."normalizedText")
          >= current_setting('pg_trgm.strict_word_similarity_threshold')::real)`;
  });
  return sql`(sd."normalizedText" %>> ${normalized} AND ${sql.join(close, sql` AND `)})`;
};

/** Pages of one search must agree on its typos, however far they reach. */
const PAGED_TYPOS = 200;

/**
 * CTEs ending in `scored`: every candidate once, with its tier and the two
 * ranks that order rows inside a tier. `direct` holds the matches that need no
 * typo. With a `limit`, only each kind's best rows are read, and `capped` lists
 * the kinds that may have more. Without one every match is read, which paging
 * needs: ranked scans stop, so page two would lose rows.
 */
export function lexicalCandidatesSql(
  query: LexicalQuery,
  kinds: readonly SearchableEntity[],
  limit: number | undefined,
): SQL {
  const matched =
    limit === undefined
      ? sql`matched AS MATERIALIZED ${fullMatchesSql(query, "q", undefined)}`
      : rankedMatchesSql(
          query,
          Math.min(Math.max(limit, KIND_CANDIDATES), RANK_INDEX_LIMIT),
        );
  const columns = (alias: string) =>
    sql.join(
      candidateColumns.map((column) => sql`${sql.identifier(alias)}.${column}`),
      sql`, `,
    );
  const inKinds = sql`sd."entityKind" IN (SELECT kind FROM q)`;
  return sql`q AS MATERIALIZED (${lexicalQueriesSql(query, kinds)}),
    ${matched},
    direct AS MATERIALIZED (
      SELECT DISTINCT ON (found.id) found.* FROM (
        SELECT * FROM matched WHERE tier IS NOT NULL
        ${
          isShortcodeCandidate(query.normalized)
            ? sql`UNION ALL SELECT ${columns("sd")}, 0, 0 FROM "SearchDocument" sd
              WHERE ${notDeleted("sd")} AND ${inKinds} AND ${exactCodeMatch(query.normalized)}`
            : sql``
        }
      ) found
      ORDER BY found.id, found.tier, found.text_rank DESC
    ),
    typos AS MATERIALIZED (
      SELECT ${columns("sd")}, ${TYPO_TIER}::double precision AS tier,
        0::double precision AS text_rank,
        similarity(sd."normalizedText", ${query.normalized}) AS sim_rank
      FROM "SearchDocument" sd
      WHERE (SELECT count(*) FROM direct) < ${Math.min(limit ?? FEW_MATCHES, FEW_MATCHES)}
        AND ${notDeleted("sd")}
        AND ${inKinds}
        ${limit === undefined ? sql`` : sql`AND ${fuzzyEntityKindSql(sql`sd."entityKind"`)}`}
        AND ${typoSql(query)}
        AND NOT EXISTS (SELECT 1 FROM direct WHERE direct.id = sd.id)
      ORDER BY sd."normalizedText" <->>> ${query.normalized}, sd.id
      LIMIT ${limit === undefined ? PAGED_TYPOS : Math.min(Math.max(limit * 2, 24), 60)}
    ),
    scored AS (
      SELECT *, 0::real AS sim_rank FROM direct
      UNION ALL
      SELECT * FROM typos
    )`;
}

/** The field a ranked row (`r.tier`) matched in. */
export const matchFieldSql = ({ normalized }: LexicalQuery): SQL => {
  const named = (values: SQL) =>
    textArrayMatchSql({ values, query: normalized, match: "prefix" });
  const tagged = (weight: "a" | "b" | "c") =>
    sql`ts_filter(sd."nameTags", ${sql.raw(`'{${weight}}'`)}) @@ q.names`;
  return sql`CASE
    WHEN r.tier = 0 THEN ${searchMatchFieldSql("shortcode")}
    WHEN r.tier = ${TYPO_TIER} THEN ${searchMatchFieldSql("title")}
    WHEN r.tier > 4.25 THEN ${searchMatchFieldSql("imageCaption")}
    WHEN r.tier > 4.15 THEN ${searchMatchFieldSql("body")}
    WHEN starts_with(lower(sd.title), ${normalized}) THEN ${searchMatchFieldSql("title")}
    WHEN ${named(sql`sd.aliases`)} THEN ${searchMatchFieldSql("alias")}
    WHEN ${named(sql`sd.keywords`)} THEN ${searchMatchFieldSql("keyword")}
    WHEN ${tagged("a")} THEN ${searchMatchFieldSql("title")}
    WHEN ${tagged("b")} THEN ${searchMatchFieldSql("alias")}
    WHEN ${tagged("c")} THEN ${searchMatchFieldSql("keyword")}
    ELSE ${searchMatchFieldSql("title")} END`;
};

const FIELD_LABELS: Partial<Record<SearchMatchField, string>> = {
  title: "Title",
  alias: "Alias",
  keyword: "Identifier",
  body: "Body",
  imageCaption: "Photo caption",
  shortcode: "Shortcode",
};

/** How a hit of this tier reads to a person. */
export function describeLexicalMatch(
  tier: number,
  field: SearchMatchField,
): Pick<SearchHit, "matchKind" | "matchReason"> {
  const label = FIELD_LABELS[field] ?? "Text";
  if (tier <= 2)
    return {
      matchKind: "exact",
      matchReason: `Exact ${label.toLowerCase()} match`,
    };
  if (tier === 3)
    return { matchKind: "prefix", matchReason: `${label} prefix match` };
  if (tier === TYPO_TIER)
    return { matchKind: "fuzzy", matchReason: `${label} typo match` };
  return {
    matchKind: "text",
    matchReason:
      field === "imageCaption" ? `${label} match` : `${label} text match`,
  };
}

const SEARCH_VECTOR_PART_CHARS = 24_000;
const ANY_TOKEN_WORD_CHARS = 64;
const MAX_STEM_SUFFIX_CHARS = 16;

const STOPWORD_PREFIXES: ReadonlySet<string> = (() => {
  const prefixes = new Set<string>();
  for (const word of SEARCH_STOPWORDS) {
    for (let end = 1; end <= word.length; end++) {
      prefixes.add(word.slice(0, end));
    }
  }
  return prefixes;
})();

function dualSearchVectorSql(value: SQL): SQL {
  const part = sql`left(${value}, ${sql.raw(String(SEARCH_VECTOR_PART_CHARS))})`;
  return sql`(to_tsvector('simple', ${part}) || to_tsvector('english', ${part}))`;
}

/**
 * Exact weighted dual-dictionary search vector computed on a narrowed
 * `SearchDocument` candidate row without reading the deprecated `searchVector`
 * column. Matches legacy weights: A title, B subtitle/aliases/keywords,
 * C body, D photo captions.
 */
export const searchDocumentVectorSql = (alias: string): SQL => {
  const doc = sql.identifier(alias);
  const weighted = (value: SQL, weight: "A" | "B" | "C" | "D") =>
    sql`setweight(${dualSearchVectorSql(value)}, ${sql.raw(`'${weight}'::"char"`)})`;
  return sql`(
    ${weighted(sql`${doc}.title`, "A")} ||
    ${weighted(sql`concat_ws(' ', ${doc}.subtitle, array_to_string(${doc}.aliases, ' '), array_to_string(${doc}.keywords, ' '))`, "B")} ||
    ${weighted(sql`${doc}.body`, "C")} ||
    ${weighted(sql`${doc}."imageText"`, "D")}
  )`;
};

/** Simple-dictionary notes vector for stopword-prefix recall on notes/captions. */
export const searchDocumentNotesSimpleVectorSql = (alias: string): SQL => {
  const doc = sql.identifier(alias);
  const chars = sql.raw(String(SEARCH_VECTOR_PART_CHARS));
  return sql`(
    to_tsvector('simple', left(coalesce(${doc}.subtitle, ''), ${chars})) ||
    to_tsvector('simple', left(${doc}.body, ${chars})) ||
    to_tsvector('simple', left(${doc}."imageText", ${chars}))
  )`;
};

/**
 * Any-token prefix `tsquery` text (`t1:* | t2:* | ...`) over all normalized
 * query terms, including stopwords. Matches legacy `searchVector` semantics
 * without truncating long prefixes.
 */
export const buildAnyPrefixTsQuery = (query: string): string =>
  searchTerms(query)
    .map((term) => `${term}:*`)
    .join(" | ");

/**
 * Exact English stem candidates that a partial word prefix `word` could belong
 * to when `noteTags` (or `nameTags` `s`-lexemes) stores only the stemmed root
 * (e.g., `"runn"` -> `"run"` for `"running"`, `"baki"` -> `"bake"` for
 * `"baking"`, `"ski"` -> `"sky"` for `"skies"`, `"dy"` -> `"die"` for
 * `"dying"`, `"reducti"` -> `"reduct"` for `"reduction"`).
 */
function noteStemCandidates(word: string): string[] {
  const chars = Array.from(word);
  if (chars.length < 2) return [];
  const lastChar = chars.at(-1) ?? "";
  if (!/[a-z]/u.test(lastChar)) return [];
  const out = new Set<string>();
  if (word.startsWith("dy")) out.add("die");
  else if (word.startsWith("ly")) out.add("lie");
  else if (word.startsWith("ty")) out.add("tie");
  if (chars.length < 3) return [...out];
  let lastDigit = -1;
  for (let i = chars.length - 1; i >= 0; i--) {
    if (/[0-9]/u.test(chars[i]!)) {
      lastDigit = i;
      break;
    }
  }
  const minLen = Math.max(
    2,
    lastDigit + 1,
    chars.length - MAX_STEM_SUFFIX_CHARS,
  );
  for (let end = minLen; end <= chars.length; end++) {
    const prefix = chars.slice(0, end).join("");
    if (end < chars.length) {
      out.add(prefix);
      out.add(`${prefix}e`);
    }
    if (prefix.endsWith("i") && end >= 3) {
      out.add(`${prefix.slice(0, -1)}y`);
    } else if (prefix.endsWith("y") && end >= 3) {
      out.add(`${prefix.slice(0, -1)}i`);
    }
  }
  for (let i = Math.max(2, lastDigit + 1); i < chars.length - 1; i++) {
    if (chars[i] === "y") {
      out.add(`${chars.slice(0, i).join("")}i`);
    }
  }
  return [...out];
}

export interface AnyTokenTagSpec {
  anyPrefixTsQuery: string;
  stopwordTsQuery: string | null;
  words: string[];
  namePrefixes: string[];
  noteWords: string[];
  stemCandidates: string[];
}

/**
 * Pure-JS specification for indexed any-token recall over `nameTags`,
 * `noteTags`, and (only when a term prefixes an English stopword) simple-text
 * notes, paired with exact `searchDocumentVectorSql` verification and ranking.
 */
export function buildAnyTokenTagSpec(
  query: string,
): AnyTokenTagSpec | undefined {
  const terms = searchTerms(query);
  if (terms.length === 0) return undefined;
  const words = [
    ...new Set(
      terms.map((term) =>
        Array.from(term).slice(0, ANY_TOKEN_WORD_CHARS).join(""),
      ),
    ),
  ];
  const namePrefixes = [
    ...new Set(
      words.map((word) => Array.from(word).slice(0, TAG_PREFIX_CHARS).join("")),
    ),
  ];
  const noteWords = words.filter((word) => !isStopword(word));
  const stemCandidates = [
    ...new Set(noteWords.flatMap((word) => noteStemCandidates(word))),
  ];
  const stopwordTerms = words.filter((word) => STOPWORD_PREFIXES.has(word));
  return {
    anyPrefixTsQuery: buildAnyPrefixTsQuery(query),
    stopwordTsQuery:
      stopwordTerms.length > 0
        ? stopwordTerms.map((term) => `${term}:*`).join(" | ")
        : null,
    words,
    namePrefixes,
    noteWords,
    stemCandidates,
  };
}

/**
 * Kind-scoped `nameTags` `tsquery` built in SQL from bounded array expressions
 * (`O(1)` bind parameters). Includes all query words (with stopwords), their
 * 12-char prefixes, and stem candidates (to catch note stems deduplicated into
 * `nameTags` by `ts_delete`).
 */
export function anyTokenNameTsQuerySql(
  entityKind: SearchableEntity,
  arrays: {
    words: SQL;
    namePrefixes: SQL;
    stemCandidates: SQL;
  },
): SQL {
  const tag = `z${searchableEntitySchema.parse(entityKind).toLowerCase()}`;
  const tagZ = sql.raw(`'${tag}z'`);
  const tagS = sql.raw(`'${tag}s'`);
  return sql`(
    SELECT string_agg(part, ' | ')::tsquery
    FROM (
      SELECT ${tagZ} || p AS part
      FROM unnest(${arrays.namePrefixes}) AS p
      UNION
      SELECT ${tagS} || coalesce(${englishStemSql(sql`w`)}, w) AS part
      FROM unnest(${arrays.words}) AS w
      UNION
      SELECT ${tagS} || w || ':*' AS part
      FROM unnest(${arrays.words}) AS w
      UNION
      SELECT ${tagS} || c AS part
      FROM unnest(${arrays.stemCandidates}) AS c
    ) np
  )`;
}

/**
 * Kind-scoped `noteTags` `tsquery` built in SQL from bounded array expressions
 * (`O(1)` bind parameters). Expands unstemmed prefixes to candidate roots so
 * queries like `"runn"` recall notes containing `"running"` (stem `"run"`).
 */
export function anyTokenNoteTsQuerySql(
  entityKind: SearchableEntity,
  arrays: {
    noteWords: SQL;
    stemCandidates: SQL;
  },
): SQL {
  const tag = `z${searchableEntitySchema.parse(entityKind).toLowerCase()}`;
  const tagN = sql.raw(`'${tag}n'`);
  return sql`(
    SELECT string_agg(part, ' | ')::tsquery
    FROM (
      SELECT ${tagN} || w || ':*' AS part
      FROM unnest(${arrays.noteWords}) AS w
      UNION
      SELECT ${tagN} || s.stem AS part
      FROM unnest(${arrays.noteWords}) AS w
      CROSS JOIN LATERAL (SELECT ${englishStemSql(sql`w`)} AS stem) s
      WHERE s.stem IS NOT NULL AND s.stem <> w
      UNION
      SELECT ${tagN} || c AS part
      FROM unnest(${arrays.stemCandidates}) AS c
    ) nnp
  )`;
}

export function cleanSnippet(raw: string | null | undefined): string | null {
  return (
    raw
      ?.replace(/\s+/gu, " ")
      .trim()
      .replace(/^(?:(?:category|brand|notes):\s*)+/iu, "") || null
  );
}

/** Notes match by whole English words, so the English parser finds them again. */
export const matchSnippetSql = ({ words }: LexicalQuery): SQL => {
  const typed = sql`to_tsquery('english', ${words.join(" | ")})`;
  return sql`CASE WHEN c."matchField" IN (${searchMatchFieldSql("body")}, ${searchMatchFieldSql("imageCaption")}) THEN
    ts_headline('english',
      left(CASE
        WHEN c."matchField" = ${searchMatchFieldSql("imageCaption")} THEN c."imageText"
        WHEN to_tsvector('english', coalesce(c.subtitle, '')) @@ ${typed} THEN concat_ws(E'\\n', c.subtitle, c.body)
        ELSE c.body END, ${SEARCH_VECTOR_PART_CHARS}),
      ${typed},
      'MaxWords=16, MinWords=6, MaxFragments=1, StartSel=<<, StopSel=>>')
  END`;
};

/**
 * Boolean any-token match predicate against a `SearchDocument` alias using its
 * `nameTags` and `noteTags` GIN indexes (plus simple-text notes recall only
 * for stopword prefixes), verified against `searchDocumentVectorSql` on the
 * narrowed candidate row so >12-char shared prefixes and stem expansions never
 * leak false positives. Returns `undefined` when the query holds no searchable
 * tokens.
 */
export function anyTokenTagMatchSql(
  alias: string,
  entityKind: SearchableEntity,
  query: string,
): SQL | undefined {
  const spec = buildAnyTokenTagSpec(query);
  if (!spec) return undefined;
  const doc = sql.identifier(alias);
  const nameTsQuery = anyTokenNameTsQuerySql(entityKind, {
    words: textArrayParam(spec.words),
    namePrefixes: textArrayParam(spec.namePrefixes),
    stemCandidates: textArrayParam(spec.stemCandidates),
  });
  const recallBranches: SQL[] = [sql`${doc}."nameTags" @@ ${nameTsQuery}`];
  if (spec.noteWords.length > 0) {
    const noteTsQuery = anyTokenNoteTsQuerySql(entityKind, {
      noteWords: textArrayParam(spec.noteWords),
      stemCandidates: textArrayParam(spec.stemCandidates),
    });
    recallBranches.push(sql`${doc}."noteTags" @@ ${noteTsQuery}`);
  }
  if (spec.stopwordTsQuery !== null) {
    recallBranches.push(
      sql`${searchDocumentNotesSimpleVectorSql(alias)} @@ to_tsquery('simple', ${spec.stopwordTsQuery})`,
    );
  }
  // Match legacy `searchVector @@ to_tsquery('simple', buildAnyPrefixTsQuery(query))`:
  // `searchDocumentVectorSql` already indexes both simple and English lexemes, so
  // keeping the verification query in the `simple` dictionary prevents false
  // positives like `microprocessing` matching `microprocessed`.
  const exactTsQuery = sql`to_tsquery('simple', ${spec.anyPrefixTsQuery})`;
  return sql`((${sql.join(recallBranches, sql` OR `)}) AND ${searchDocumentVectorSql(alias)} @@ ${exactTsQuery})`;
}

/**
 * Whether a list row matches. Unlike command search this reads every match,
 * because a row on page two is still part of the list's count and order. A
 * query of punctuation alone matches nothing; a blank one does not filter.
 */
export const lexicalEligibility = (
  entity: SearchableEntity,
  entityId: AnyColumn,
  query: string | undefined,
): SQL | undefined => {
  if (!query?.trim()) return undefined;
  const parsed = parseLexicalQuery(query);
  if (!parsed) return sql`false`;
  const document = sql`${notDeleted("sd")} AND sd."entityKind" = ${entity}`;
  return sql`${entityId} IN (
    WITH direct AS (
      SELECT sd."entityId" FROM "SearchDocument" sd CROSS JOIN (${lexicalQueriesSql(parsed, [entity])}) q
      WHERE ${document} AND ${eligibleSql(parsed)}
      ${
        isShortcodeCandidate(parsed.normalized)
          ? sql`UNION SELECT sd."entityId" FROM "SearchDocument" sd WHERE ${document} AND ${exactCodeMatch(parsed.normalized)}`
          : sql``
      }
    )
    SELECT "entityId" FROM direct
    UNION ALL
    SELECT sd."entityId" FROM "SearchDocument" sd
    WHERE (SELECT count(*) FROM (SELECT 1 FROM direct LIMIT ${FEW_MATCHES}) few) < ${FEW_MATCHES}
      AND ${document} AND ${typoSql(parsed)}
  )`;
};

/** One scalar relevance expression, in command search's tier order. */
export const lexicalRelevance = (
  entity: SearchableEntity,
  entityId: AnyColumn,
  query: string,
): SQL => {
  const parsed = parseLexicalQuery(query);
  if (!parsed) return sql`NULL::integer`;
  return sql`(
    SELECT coalesce(${tierSql(parsed)}, ${TYPO_TIER}) * 100
      - similarity(sd."normalizedText", ${parsed.normalized})
    FROM "SearchDocument" sd
    CROSS JOIN (${lexicalQueriesSql(parsed, [entity])}) q
    WHERE ${notDeleted("sd")}
      AND sd."entityKind" = ${entity}
      AND sd."entityId" = ${entityId}
    LIMIT 1
  )`;
};
