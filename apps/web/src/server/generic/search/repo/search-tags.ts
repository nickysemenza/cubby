import { type SQL, sql } from "drizzle-orm";

/*
 * Lexical tags: the words of a search document as `tsvector` lexemes that carry
 * the entity kind, so one index per column serves every kind.
 *
 *   z<kind>x<hash>    a whole name, so an exact match is one index lookup
 *   z<kind>z<prefix>  a word-start of a name word, up to TAG_PREFIX_CHARS
 *   z<kind>s<stem>    a whole name word, English-stemmed
 *   z<kind>n<stem>    a whole word of the notes or photo captions
 *
 * Lexemes are written directly instead of through `to_tsvector`, whose parser
 * splits hyphens, hosts and version numbers differently from a typed query.
 * Positions are required by `lakebase_bm25`; in names they also keep the words
 * of one name together. Weights name the source field: A title, B alias,
 * C keyword or body, D photo caption.
 */
export const TAG_PREFIX_CHARS = 12;
/** Ranked twins of the tag indexes, built after deploy where `lakebase_text` exists. */
export const NAME_TAGS_RANK_INDEX = "SearchDocument_name_tags_bm25_idx";
export const NOTE_TAGS_RANK_INDEX = "SearchDocument_note_tags_bm25_idx";
/** The most rows one ranked scan returns, whatever its SQL LIMIT. */
export const RANK_INDEX_LIMIT = 200;
const TAG_WORD_CHARS = 64;
const TAG_SOURCE_CHARS = 24_000;
/**
 * A `tsvector` over 1 MB fails the save, so later name words go untagged. A word
 * of 64 four-byte letters takes about 1,000 bytes across its lexemes.
 */
const TAG_NAME_WORDS = 800;
/**
 * Each name owns a block of positions and leaves its end empty, so a phrase
 * never spans two names. Names past the last block share one position, where no
 * phrase matches.
 */
const NAME_POSITIONS = 64;
const NAME_LAST_POSITION = 59;
const POSITIONED_NAMES = 255;
const MAX_POSITION = 16_383;

/** Every lexeme starts with this, whatever the family. */
export const tagKindSql = (kind: SQL): SQL => sql`('z' || lower(${kind}))`;

const lowerSql = (value: SQL): SQL => sql`lower(${value} COLLATE "pg_c_utf8")`;
/** The `x` lexeme of a name, or of the query it should equal. */
export const exactNameTagSql = (name: SQL): SQL =>
  sql`('x' || left(md5(${lowerSql(name)}), 16))`;

/**
 * Words are runs of letters and digits. `searchTerms` splits a query the same
 * way; the pinned collation keeps that true whatever the database's locale.
 */
const wordsSql = (value: SQL): SQL =>
  sql`regexp_split_to_table(${lowerSql(sql`left(${value}, ${TAG_SOURCE_CHARS})`)}, '[^[:alnum:]]+')`;

/** NULL for an English stopword. */
export const englishStemSql = (word: SQL): SQL =>
  sql`(ts_lexize('english_stem', ${word}))[1]`;

/** PostgreSQL's English stopwords; `search-lexical` needs them to plan a query. */
export const SEARCH_STOPWORDS: ReadonlySet<string> = new Set(
  `i me my myself we our ours ourselves you your yours yourself yourselves he
  him his himself she her hers herself it its itself they them their theirs
  themselves what which who whom this that these those am is are was were be been
  being have has had having do does did doing a an the and but if or because as
  until while of at by for with about against between into through during before
  after above below to from up down in out on off over under again further then
  once here there when where why how all any both each few more most other some
  such no nor not only own same so than too very s t can will just don should
  now`.split(/\s+/u),
);

const taggedSql = (lexemes: SQL, source: SQL): SQL =>
  sql`(SELECT coalesce(string_agg(${lexemes}, ' '), '')::tsvector ${source})`;

const nameTagsSql = (doc: {
  kind: SQL;
  title: SQL;
  aliases: SQL;
  keywords: SQL;
}) =>
  taggedSql(
    sql`${tagKindSql(doc.kind)} || tag.lexeme || ':' || name_word.position || name_word.weight`,
    sql`FROM (
      SELECT left(split.word, ${TAG_WORD_CHARS}) AS word,
        CASE WHEN name.n = 1 THEN 'A' WHEN name.n <= 1 + cardinality(${doc.aliases}) THEN 'B' ELSE 'C' END AS weight,
        CASE WHEN name.n > ${POSITIONED_NAMES} THEN ${MAX_POSITION}
          ELSE (name.n - 1) * ${NAME_POSITIONS} + least(split.i, ${NAME_LAST_POSITION}) END AS position,
        CASE WHEN row_number() OVER (PARTITION BY name.n ORDER BY split.i) = 1
          THEN ${exactNameTagSql(sql`name.value`)} END AS exact
      FROM unnest(ARRAY[${doc.title}] || ${doc.aliases} || ${doc.keywords}) WITH ORDINALITY AS name(value, n)
      CROSS JOIN LATERAL ${wordsSql(sql`name.value`)} WITH ORDINALITY AS split(word, i)
      WHERE split.word <> ''
      ORDER BY name.n, split.i
      LIMIT ${TAG_NAME_WORDS}
    ) name_word
    CROSS JOIN LATERAL (
      SELECT 'z' || left(name_word.word, size) AS lexeme
      FROM generate_series(1, least(length(name_word.word), ${TAG_PREFIX_CHARS})) AS size
      UNION ALL
      SELECT 's' || coalesce(${englishStemSql(sql`name_word.word`)}, name_word.word)
      UNION ALL
      SELECT name_word.exact WHERE name_word.exact IS NOT NULL
    ) tag`,
  );

/**
 * One position per word: how often a note repeats a word says little. Words the
 * names already carry are deleted in one pass, since testing each note word
 * against the name tags takes many seconds on the longest documents.
 */
const noteTagsSql = (doc: {
  kind: SQL;
  nameTags: SQL;
  subtitle: SQL;
  body: SQL;
  imageText: SQL;
}) => {
  const nameWord = sql`${tagKindSql(doc.kind)} || 's'`;
  const noteWord = sql`${tagKindSql(doc.kind)} || 'n'`;
  return sql`ts_delete(${taggedSql(
    sql`${noteWord} || note_word.stem || ':1' || note_word.weight`,
    sql`FROM (
      SELECT ${englishStemSql(sql`left(split.word, ${TAG_WORD_CHARS})`)} AS stem, min(note.weight) AS weight
      FROM (VALUES (concat_ws(' ', ${doc.subtitle}, ${doc.body}), 'C'), (${doc.imageText}, 'D')) AS note(value, weight)
      CROSS JOIN LATERAL ${wordsSql(sql`note.value`)} AS split(word)
      WHERE split.word <> ''
      GROUP BY 1
    ) note_word
    WHERE note_word.stem IS NOT NULL`,
  )}, ARRAY(
    SELECT ${noteWord} || substr(name_tag.lexeme, length(${nameWord}) + 1)
    FROM unnest(tsvector_to_array(${doc.nameTags})) AS name_tag(lexeme)
    WHERE starts_with(name_tag.lexeme, ${nameWord})
  ))`;
};

/**
 * `name_tags."nameTags"` and `note_tags."noteTags"` for the document row
 * `alias`. The writer and the backfill share it.
 */
export function searchTagsLateralSql(alias: string): SQL {
  const column = (name: string) =>
    sql`${sql.identifier(alias)}.${sql.identifier(name)}`;
  const kind = column("entityKind");
  return sql`
    CROSS JOIN LATERAL (SELECT ${nameTagsSql({
      kind,
      title: column("title"),
      aliases: column("aliases"),
      keywords: column("keywords"),
    })} AS "nameTags" OFFSET 0) name_tags
    CROSS JOIN LATERAL (SELECT ${noteTagsSql({
      kind,
      nameTags: sql`name_tags."nameTags"`,
      subtitle: column("subtitle"),
      body: column("body"),
      imageText: column("imageText"),
    })} AS "noteTags") note_tags`;
}
