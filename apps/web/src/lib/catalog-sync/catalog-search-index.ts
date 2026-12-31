import type {
  SearchHit,
  SearchMatchField,
  SearchMatchKind,
  SearchResultGroup,
  SearchableEntity,
} from "@cubby/schemas/search";
import type { CatalogSyncEntity } from "@cubby/schemas/sync";

import { normalizeSearchText } from "~/lib/search-normalization";

import {
  isCatalogSyncEntity,
  resolveCatalogCoverUrl,
  type CatalogRecord,
} from "./catalog-types";

/**
 * PostgreSQL English stopwords mirrored from `search-tags.ts` so client query
 * parsing follows the same `parseLexicalQuery` rules as server lexical search.
 */
const CATALOG_SEARCH_STOPWORDS: ReadonlySet<string> = new Set(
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

const MAX_PREFIX_INDEX_LEN = 4;
const DEFAULT_SEARCH_LIMIT = 12;
const SNIPPET_MAX_CHARS = 120;

const isShortcodeCandidate = (normalized: string): boolean =>
  /^[a-z]{2,5}-[a-z0-9]{3,}$/iu.test(normalized);

/** Splits a normalized query/field into alphanumeric word tokens matching server `searchTerms`. */
function splitCatalogSearchTerms(text: string): string[] {
  const normalized = normalizeSearchText(text);
  if (!normalized) return [];
  return normalized.split(/[^\p{Alphabetic}0-9]+/u).filter(Boolean);
}

interface ParsedCatalogQuery {
  readonly normalized: string;
  readonly terms: readonly string[];
  readonly words: readonly string[];
  readonly oneName: boolean;
  readonly shortcodeCandidate: boolean;
}

function parseCatalogSearchQuery(
  query: string,
): ParsedCatalogQuery | undefined {
  const normalized = normalizeSearchText(query);
  if (!normalized) return undefined;
  const terms = normalized.split(/[^\p{Alphabetic}0-9]+/u).filter(Boolean);
  if (terms.length === 0) return undefined;
  const content: string[] = [];
  const seenContent = new Set<string>();
  for (const term of terms) {
    if (!CATALOG_SEARCH_STOPWORDS.has(term) && !seenContent.has(term)) {
      seenContent.add(term);
      content.push(term);
    }
  }
  const bound = terms
    .slice(0, -1)
    .some((term) => CATALOG_SEARCH_STOPWORDS.has(term));
  const oneName = content.length === 0 || (content.length === 1 && bound);
  const words = oneName ? terms : content;
  return {
    normalized,
    terms,
    words,
    oneName,
    shortcodeCandidate: isShortcodeCandidate(normalized),
  };
}

interface IndexedCatalogEntry {
  readonly record: CatalogRecord;
  readonly idLower: string;
  readonly titleLower: string;
  readonly aliasesLower: readonly string[];
  readonly keywordsLower: readonly string[];
  readonly titleWords: readonly string[];
  readonly titleWordSet: ReadonlySet<string>;
  readonly aliasWords: readonly string[];
  readonly aliasWordSet: ReadonlySet<string>;
  readonly keywordWords: readonly string[];
  readonly keywordWordSet: ReadonlySet<string>;
  readonly nameWords: readonly string[];
  readonly nameWordSet: ReadonlySet<string>;
  readonly bodyWords: readonly string[];
  readonly bodyWordSet: ReadonlySet<string>;
  readonly bodyText: string;
  readonly bodyTextLower: string;
  readonly indexedAllPrefixes: readonly string[];
}

function uniqueWordsFrom(values: readonly (string | null | undefined)[]): {
  words: string[];
  wordSet: Set<string>;
} {
  const wordSet = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    for (const word of splitCatalogSearchTerms(value)) {
      wordSet.add(word);
    }
  }
  return { words: [...wordSet], wordSet };
}

function collectPrefixes(
  words: readonly string[],
  maxLen: number,
  target: Set<string>,
): void {
  for (const word of words) {
    const limit = Math.min(word.length, maxLen);
    for (let len = 1; len <= limit; len += 1) {
      target.add(word.slice(0, len));
    }
  }
}

function buildIndexedEntry(record: CatalogRecord): IndexedCatalogEntry {
  const idLower = normalizeSearchText(record.id);
  const titleLower = normalizeSearchText(record.title);
  const aliasesLower = record.aliases
    .map((alias) => normalizeSearchText(alias))
    .filter(Boolean);
  const keywordsLower = record.keywords
    .map((keyword) => normalizeSearchText(keyword))
    .filter(Boolean);

  const title = uniqueWordsFrom([record.title]);
  const alias = uniqueWordsFrom(record.aliases);
  const keyword = uniqueWordsFrom(record.keywords);

  const nameWordSet = new Set<string>(title.wordSet);
  for (const w of alias.wordSet) nameWordSet.add(w);
  for (const w of keyword.wordSet) nameWordSet.add(w);
  const nameWords = [...nameWordSet];

  const bodyParts: string[] = [];
  if (record.subtitle) bodyParts.push(record.subtitle);
  if (record.typeHint) bodyParts.push(record.typeHint);
  for (const fact of record.facts) {
    if (fact) bodyParts.push(fact);
  }
  if (record.notesPreview) bodyParts.push(record.notesPreview);
  const bodyText = bodyParts.join(" · ");
  const bodyTextLower = normalizeSearchText(bodyText);
  const body = uniqueWordsFrom(bodyParts);

  const allPrefixes = new Set<string>();
  collectPrefixes(nameWords, MAX_PREFIX_INDEX_LEN, allPrefixes);
  collectPrefixes(body.words, MAX_PREFIX_INDEX_LEN, allPrefixes);

  return {
    record,
    idLower,
    titleLower,
    aliasesLower,
    keywordsLower,
    titleWords: title.words,
    titleWordSet: title.wordSet,
    aliasWords: alias.words,
    aliasWordSet: alias.wordSet,
    keywordWords: keyword.words,
    keywordWordSet: keyword.wordSet,
    nameWords,
    nameWordSet,
    bodyWords: body.words,
    bodyWordSet: body.wordSet,
    bodyText,
    bodyTextLower,
    indexedAllPrefixes: [...allPrefixes],
  };
}

function hasWordPrefix(
  words: readonly string[],
  wordSet: ReadonlySet<string>,
  prefix: string,
): boolean {
  if (wordSet.has(prefix)) return true;
  for (let i = 0; i < words.length; i += 1) {
    if (words[i]!.startsWith(prefix)) return true;
  }
  return false;
}

function allWordsMatchPrefix(
  words: readonly string[],
  wordSet: ReadonlySet<string>,
  queryWords: readonly string[],
): boolean {
  for (let i = 0; i < queryWords.length; i += 1) {
    if (!hasWordPrefix(words, wordSet, queryWords[i]!)) return false;
  }
  return true;
}

function allWordsMatchWhole(
  wordSet: ReadonlySet<string>,
  queryWords: readonly string[],
): boolean {
  for (let i = 0; i < queryWords.length; i += 1) {
    if (!wordSet.has(queryWords[i]!)) return false;
  }
  return true;
}

function allWordsMatchNameOrBody(
  entry: IndexedCatalogEntry,
  queryWords: readonly string[],
): boolean {
  for (let i = 0; i < queryWords.length; i += 1) {
    const word = queryWords[i]!;
    if (
      !hasWordPrefix(entry.nameWords, entry.nameWordSet, word) &&
      !hasWordPrefix(entry.bodyWords, entry.bodyWordSet, word)
    ) {
      return false;
    }
  }
  return true;
}

function extractBodySnippet(
  bodyText: string,
  bodyTextLower: string,
  queryWords: readonly string[],
): string | null {
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  if (trimmed.length <= SNIPPET_MAX_CHARS) return trimmed;
  let earliest = -1;
  for (const word of queryWords) {
    const idx = bodyTextLower.indexOf(word);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) {
      earliest = idx;
    }
  }
  if (earliest <= 24) {
    return `${trimmed.slice(0, SNIPPET_MAX_CHARS - 1).trimEnd()}…`;
  }
  const start = Math.max(0, earliest - 28);
  const end = Math.min(trimmed.length, start + SNIPPET_MAX_CHARS - 2);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < trimmed.length ? "…" : "";
  return `${prefix}${trimmed.slice(start, end).trim()}${suffix}`;
}

interface ScoredMatch {
  readonly entry: IndexedCatalogEntry;
  readonly tier: number;
  readonly textRank: number;
  readonly matchKind: SearchMatchKind;
  readonly matchField: SearchMatchField;
  readonly matchReason: string;
  readonly matchSnippet: string | null;
}

function computeTextRank(queryLen: number, fieldLen: number): number {
  const denom = Math.max(fieldLen, queryLen, 1);
  return Math.min(1, queryLen / denom);
}

/**
 * Rank a candidate entry against `parsed`, mirroring Cubby's server ranking tiers:
 *   0   Exact shortcode match (`PRD-4K7M`)
 *   1   Exact title match
 *   2   Exact alias or keyword match
 *   3   Title starts-with match
 *   3.5 Alias or keyword starts-with match
 *   4   Title word-start / whole-word match (multi-token prefix AND)
 *   4.1 Name (title + alias + keyword) word-start / whole-word match
 *   4.2 Subtitle / typeHint / facts / `notesPreview` match
 */
function scoreEntry(
  entry: IndexedCatalogEntry,
  parsed: ParsedCatalogQuery,
): ScoredMatch | null {
  const { normalized, words, shortcodeCandidate } = parsed;

  if (shortcodeCandidate && entry.idLower === normalized) {
    return {
      entry,
      tier: 0,
      textRank: 1,
      matchKind: "exact",
      matchField: "shortcode",
      matchReason: "Exact shortcode match",
      matchSnippet: null,
    };
  }

  if (entry.titleLower === normalized) {
    return {
      entry,
      tier: 1,
      textRank: 1,
      matchKind: "exact",
      matchField: "title",
      matchReason: "Exact title match",
      matchSnippet: null,
    };
  }

  for (let i = 0; i < entry.aliasesLower.length; i += 1) {
    if (entry.aliasesLower[i] === normalized) {
      return {
        entry,
        tier: 2,
        textRank: 1,
        matchKind: "exact",
        matchField: "alias",
        matchReason: "Exact alias match",
        matchSnippet: null,
      };
    }
  }
  for (let i = 0; i < entry.keywordsLower.length; i += 1) {
    if (entry.keywordsLower[i] === normalized) {
      return {
        entry,
        tier: 2,
        textRank: 1,
        matchKind: "exact",
        matchField: "keyword",
        matchReason: "Exact identifier match",
        matchSnippet: null,
      };
    }
  }

  if (entry.titleLower.startsWith(normalized)) {
    return {
      entry,
      tier: 3,
      textRank: computeTextRank(normalized.length, entry.titleLower.length),
      matchKind: "prefix",
      matchField: "title",
      matchReason: "Title prefix match",
      matchSnippet: null,
    };
  }

  for (let i = 0; i < entry.aliasesLower.length; i += 1) {
    const alias = entry.aliasesLower[i]!;
    if (alias.startsWith(normalized)) {
      return {
        entry,
        tier: 3.5,
        textRank: computeTextRank(normalized.length, alias.length),
        matchKind: "prefix",
        matchField: "alias",
        matchReason: "Alias prefix match",
        matchSnippet: null,
      };
    }
  }
  for (let i = 0; i < entry.keywordsLower.length; i += 1) {
    const keyword = entry.keywordsLower[i]!;
    if (keyword.startsWith(normalized)) {
      return {
        entry,
        tier: 3.5,
        textRank: computeTextRank(normalized.length, keyword.length),
        matchKind: "prefix",
        matchField: "keyword",
        matchReason: "Identifier prefix match",
        matchSnippet: null,
      };
    }
  }

  if (allWordsMatchPrefix(entry.titleWords, entry.titleWordSet, words)) {
    const whole = allWordsMatchWhole(entry.titleWordSet, words);
    return {
      entry,
      tier: whole ? 4.0 : 4.05,
      textRank: computeTextRank(normalized.length, entry.titleLower.length),
      matchKind: "text",
      matchField: "title",
      matchReason: "Title text match",
      matchSnippet: null,
    };
  }

  if (allWordsMatchPrefix(entry.nameWords, entry.nameWordSet, words)) {
    const whole = allWordsMatchWhole(entry.nameWordSet, words);
    const inAlias = entry.aliasWords.some((aliasWord) =>
      words.some((w) => aliasWord.startsWith(w)),
    );
    const matchField: SearchMatchField = inAlias ? "alias" : "keyword";
    return {
      entry,
      tier: whole ? 4.1 : 4.15,
      textRank: computeTextRank(normalized.length, entry.titleLower.length),
      matchKind: "text",
      matchField,
      matchReason:
        matchField === "alias" ? "Alias text match" : "Identifier text match",
      matchSnippet: null,
    };
  }

  if (allWordsMatchNameOrBody(entry, words)) {
    return {
      entry,
      tier: 4.2,
      textRank: computeTextRank(normalized.length, entry.bodyTextLower.length),
      matchKind: "text",
      matchField: "body",
      matchReason: "Body text match",
      matchSnippet: extractBodySnippet(
        entry.bodyText,
        entry.bodyTextLower,
        words,
      ),
    };
  }

  return null;
}

function compareScoredMatches(a: ScoredMatch, b: ScoredMatch): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.textRank !== b.textRank) return b.textRank - a.textRank;
  if (a.entry.titleLower !== b.entry.titleLower) {
    return a.entry.titleLower < b.entry.titleLower ? -1 : 1;
  }
  return a.entry.record.id < b.entry.record.id
    ? -1
    : a.entry.record.id > b.entry.record.id
      ? 1
      : 0;
}

export interface CatalogLocalSearchOptions {
  readonly entityKind?: SearchableEntity;
  readonly limit?: number;
}

export interface CatalogLocalSearchResult {
  readonly groups: SearchResultGroup[];
  readonly countsByKind: Partial<Record<CatalogSyncEntity, number>>;
  readonly totalMatchCount: number;
  readonly durationMs: number;
}

function addPosting(
  index: Map<string, Set<string>>,
  key: string,
  entityId: string,
): void {
  let set = index.get(key);
  if (!set) {
    set = new Set<string>();
    index.set(key, set);
  }
  set.add(entityId);
}

function removePosting(
  index: Map<string, Set<string>>,
  key: string,
  entityId: string,
): void {
  const set = index.get(key);
  if (!set) return;
  set.delete(entityId);
  if (set.size === 0) {
    index.delete(key);
  }
}

/**
 * Incremental in-memory tiered prefix/word-start search index for the 13
 * replicated household catalog entity kinds.
 *
 * Updates incrementally on every upsert/delete/clear (`O(tokens_in_item)`) so
 * keystroke search over 5,000+ items stays well under 5 ms with zero full
 * rebuilds.
 */
export class CatalogSearchIndex {
  private readonly entries = new Map<string, IndexedCatalogEntry>();
  private readonly byShortcodeLower = new Map<string, string>();
  private readonly allPrefixPostings = new Map<string, Set<string>>();

  get size(): number {
    return this.entries.size;
  }

  has(entityId: string): boolean {
    return this.entries.has(entityId);
  }

  get(entityId: string): CatalogRecord | undefined {
    return this.entries.get(entityId)?.record;
  }

  /** Incrementally insert or update one record in place (handles shortcode changes). */
  upsert(record: CatalogRecord): void {
    const existing = this.entries.get(record.entityId);
    if (existing) {
      this.removeEntryPostings(existing);
    }
    const next = buildIndexedEntry(record);
    this.entries.set(record.entityId, next);
    this.byShortcodeLower.set(next.idLower, record.entityId);
    for (let i = 0; i < next.indexedAllPrefixes.length; i += 1) {
      addPosting(
        this.allPrefixPostings,
        next.indexedAllPrefixes[i]!,
        record.entityId,
      );
    }
  }

  /** Incrementally remove one record by internal `entityId`. */
  delete(entityId: string): boolean {
    const existing = this.entries.get(entityId);
    if (!existing) return false;
    this.removeEntryPostings(existing);
    this.entries.delete(entityId);
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.byShortcodeLower.clear();
    this.allPrefixPostings.clear();
  }

  private removeEntryPostings(entry: IndexedCatalogEntry): void {
    const { entityId } = entry.record;
    if (this.byShortcodeLower.get(entry.idLower) === entityId) {
      this.byShortcodeLower.delete(entry.idLower);
    }
    for (let i = 0; i < entry.indexedAllPrefixes.length; i += 1) {
      removePosting(
        this.allPrefixPostings,
        entry.indexedAllPrefixes[i]!,
        entityId,
      );
    }
  }

  /**
   * Synchronously search the indexed catalog with Cubby's tiered lexical
   * ranking and return `SearchResultGroup[]` ready for Command-K rendering.
   */
  search(
    query: string,
    options: CatalogLocalSearchOptions = {},
  ): CatalogLocalSearchResult {
    const start = performance.now();
    const { entityKind, limit = DEFAULT_SEARCH_LIMIT } = options;

    if (entityKind && !isCatalogSyncEntity(entityKind)) {
      return {
        groups: [],
        countsByKind: {},
        totalMatchCount: 0,
        durationMs: Math.max(0, performance.now() - start),
      };
    }

    const parsed = parseCatalogSearchQuery(query);
    if (!parsed || this.entries.size === 0 || limit <= 0) {
      return {
        groups: [],
        countsByKind: {},
        totalMatchCount: 0,
        durationMs: Math.max(0, performance.now() - start),
      };
    }

    const candidates = this.collectCandidates(parsed);
    if (candidates.length === 0) {
      return {
        groups: [],
        countsByKind: {},
        totalMatchCount: 0,
        durationMs: Math.max(0, performance.now() - start),
      };
    }

    const scored: ScoredMatch[] = [];
    const countsByKind: Partial<Record<CatalogSyncEntity, number>> = {};

    for (let i = 0; i < candidates.length; i += 1) {
      const entry = candidates[i]!;
      if (entityKind && entry.record.entityKind !== entityKind) continue;
      const match = scoreEntry(entry, parsed);
      if (!match) continue;
      scored.push(match);
      const kind = entry.record.entityKind;
      countsByKind[kind] = (countsByKind[kind] ?? 0) + 1;
    }

    if (scored.length === 0) {
      return {
        groups: [],
        countsByKind,
        totalMatchCount: 0,
        durationMs: Math.max(0, performance.now() - start),
      };
    }

    scored.sort(compareScoredMatches);
    const slice = scored.length > limit ? scored.slice(0, limit) : scored;
    const matchTerms = [...parsed.terms];
    const groups: SearchResultGroup[] = slice.map((match) => {
      const { record } = match.entry;
      const hit: SearchHit = {
        id: record.id,
        entityKind: record.entityKind,
        title: record.title,
        subtitle: record.subtitle,
        emoji: record.emoji,
        typeHint: record.typeHint,
        imageUrl: resolveCatalogCoverUrl(record.coverImageKey),
        facts: record.facts.slice(0, 3),
        scores: {
          tier: match.tier,
          textRank: match.textRank,
        },
        matchKind: match.matchKind,
        matchField: match.matchField,
        matchReason: match.matchReason,
        matchTerms,
        matchSnippet: match.matchSnippet,
      };
      return {
        kind: "entity",
        key: `${record.entityKind}:${record.id}`,
        primary: hit,
        linkedProduct: null,
      };
    });

    return {
      groups,
      countsByKind,
      totalMatchCount: scored.length,
      durationMs: Math.max(0, performance.now() - start),
    };
  }

  private collectCandidates(parsed: ParsedCatalogQuery): IndexedCatalogEntry[] {
    const postingLists: Set<string>[] = [];
    let allWordsHavePostings = true;

    for (let i = 0; i < parsed.words.length; i += 1) {
      const word = parsed.words[i]!;
      const prefixKey =
        word.length <= MAX_PREFIX_INDEX_LEN
          ? word
          : word.slice(0, MAX_PREFIX_INDEX_LEN);
      const list = this.allPrefixPostings.get(prefixKey);
      if (!list || list.size === 0) {
        allWordsHavePostings = false;
        break;
      }
      postingLists.push(list);
    }

    const shortcodeEntityId = parsed.shortcodeCandidate
      ? this.byShortcodeLower.get(parsed.normalized)
      : undefined;

    if (!allWordsHavePostings) {
      if (!shortcodeEntityId) return [];
      const entry = this.entries.get(shortcodeEntityId);
      return entry ? [entry] : [];
    }

    postingLists.sort((a, b) => a.size - b.size);
    const smallest = postingLists[0]!;
    const out: IndexedCatalogEntry[] = [];
    let includedShortcode = false;

    for (const entityId of smallest) {
      let presentInAll = true;
      for (let i = 1; i < postingLists.length; i += 1) {
        if (!postingLists[i]!.has(entityId)) {
          presentInAll = false;
          break;
        }
      }
      if (!presentInAll) continue;
      const entry = this.entries.get(entityId);
      if (entry) {
        if (entityId === shortcodeEntityId) includedShortcode = true;
        out.push(entry);
      }
    }

    if (shortcodeEntityId && !includedShortcode) {
      const entry = this.entries.get(shortcodeEntityId);
      if (entry) out.push(entry);
    }

    return out;
  }
}
