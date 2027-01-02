import CubbyAPI
import CubbyAPISupport
import Foundation

extension CatalogSyncEntity {
    /// Corresponding manifest entity key, if known to this client.
    public var entityKey: EntityKey? {
        // The catalog sync schema uses manifest entity keys for its replicated subset.
        if case .unrecognized = self { return nil }
        return EntityKey(rawValue: rawValue)
    }
}

extension EntityKey {
    /// Corresponding catalog sync entity kind when this kind is replicated on-device,
    /// or `nil` for server-only kinds (purchases, expenses, emails, images, etc.).
    public var catalogSyncEntity: CatalogSyncEntity? {
        let kind = CatalogSyncEntity(rawValue: rawValue)
        if case .unrecognized = kind { return nil }
        return kind
    }
}

/// One compact catalog record replicated from `sync.catalogDelta` and stored locally.
public struct LocalCatalogItem: Hashable, Sendable {
    public let entityId: String
    public let entityKind: CatalogSyncEntity
    public let shortcode: String
    public let title: String
    public let subtitle: String?
    public let typeHint: String?
    public let aliases: [String]
    public let keywords: [String]
    public let notesPreview: String
    public let emoji: String?
    public let coverImageKey: String?
    public let facts: [String]
    public let revision: Int64

    public init(
        entityId: String,
        entityKind: CatalogSyncEntity,
        shortcode: String,
        title: String,
        subtitle: String? = nil,
        typeHint: String? = nil,
        aliases: [String] = [],
        keywords: [String] = [],
        notesPreview: String = "",
        emoji: String? = nil,
        coverImageKey: String? = nil,
        facts: [String] = [],
        revision: Int64 = 0
    ) {
        self.entityId = entityId
        self.entityKind = entityKind
        self.shortcode = shortcode
        self.title = title
        self.subtitle = subtitle
        self.typeHint = typeHint
        self.aliases = aliases
        self.keywords = keywords
        self.notesPreview = notesPreview
        self.emoji = emoji
        self.coverImageKey = coverImageKey
        self.facts = facts
        self.revision = revision
    }

    public init(_ upsert: CatalogDeltaUpsertItem) {
        self.entityId = upsert.entityId
        self.entityKind = upsert.entityKind
        self.shortcode = upsert.id
        self.title = upsert.title
        self.subtitle = upsert.subtitle
        self.typeHint = upsert.typeHint
        self.aliases = upsert.aliases
        self.keywords = upsert.keywords
        self.notesPreview = upsert.notesPreview
        self.emoji = upsert.emoji
        self.coverImageKey = upsert.coverImageKey
        self.facts = upsert.facts
        self.revision = Int64(upsert.revision) ?? 0
    }
}

/// Ranked local search result ready to map into SearchModel or Command Palette.
public struct LocalCatalogSearchHit: Hashable, Sendable {
    public let entityId: String
    public let entityKind: CatalogSyncEntity
    public let tier: Double
    public let bm25: Double
    public let hit: SearchHit

    public init(
        entityId: String,
        entityKind: CatalogSyncEntity,
        tier: Double,
        bm25: Double,
        hit: SearchHit
    ) {
        self.entityId = entityId
        self.entityKind = entityKind
        self.tier = tier
        self.bm25 = bm25
        self.hit = hit
    }
}

/// Query normalization, safe FTS5 query construction, and tiered ranking matching Cubby server's
/// `search-lexical.ts` tiers (`shortcode > exact title > exact alias/keyword > title starts-with >
/// title word-start > subtitle/typeHint/facts/notes`).
public enum LocalCatalogRanking {
    /// Maximum number of distinct tokens sent to FTS5 so pathological pastes stay fast.
    public static let maxTokens = 12

    /// Ranking tiers matching `search-lexical.ts` (lower is better).
    public enum Tier {
        public static let exactShortcode: Double = 0.0
        public static let exactTitle: Double = 1.0
        public static let exactAlias: Double = 2.0
        public static let exactKeyword: Double = 2.1
        public static let titleStartsWith: Double = 3.0
        public static let aliasOrKeywordStartsWith: Double = 3.1
        public static let titleWholeWords: Double = 4.0
        public static let titleWordStart: Double = 4.1
        public static let nameWordStart: Double = 4.2
        public static let subtitleOrTypeHint: Double = 5.0
        public static let facts: Double = 5.1
        public static let notes: Double = 5.2
    }

    public struct Score: Equatable, Sendable {
        public let tier: Double
        public let matchKind: SearchMatchKind
        public let matchField: SearchMatchField
        public let matchReason: String
    }

    /// Lowercases, folds diacritics (matching FTS5 `unicode61 remove_diacritics 2`), and collapses
    /// whitespace runs into single spaces.
    public static func normalize(_ text: String) -> String {
        guard !text.isEmpty else { return "" }
        // Fast pure-ASCII path avoids Foundation/ICU bridging in the ⌘K hot path.
        if text.utf8.allSatisfy({ $0 < 0x80 }) {
            var bytes: [UInt8] = []
            bytes.reserveCapacity(text.utf8.count)
            var inWhitespace = true
            for byte in text.utf8 {
                if byte == 0x20 || byte == 0x09 || byte == 0x0A || byte == 0x0D || byte == 0x0B
                    || byte == 0x0C
                {
                    if !inWhitespace {
                        bytes.append(0x20)
                        inWhitespace = true
                    }
                } else if byte >= 0x41 && byte <= 0x5A {
                    bytes.append(byte &+ 0x20)
                    inWhitespace = false
                } else {
                    bytes.append(byte)
                    inWhitespace = false
                }
            }
            if bytes.last == 0x20 {
                bytes.removeLast()
            }
            return String(decoding: bytes, as: UTF8.self)
        }

        let folded = text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
            .lowercased()
        var output = ""
        output.reserveCapacity(folded.count)
        var inWhitespace = true
        for scalar in folded.unicodeScalars {
            if scalar.properties.isWhitespace {
                if !inWhitespace {
                    output.append(" ")
                    inWhitespace = true
                }
            } else {
                output.unicodeScalars.append(scalar)
                inWhitespace = false
            }
        }
        if output.last == " " {
            output.removeLast()
        }
        return output
    }

    /// Splits normalized text into alphanumeric tokens matching `unicode61` / PostgreSQL `[:alnum:]`.
    public static func tokens(in text: String) -> [String] {
        let normalized = normalize(text)
        return tokensFromNormalized(normalized)
    }

    static func tokensFromNormalized(_ normalized: String) -> [String] {
        guard !normalized.isEmpty else { return [] }
        if normalized.utf8.allSatisfy({ $0 < 0x80 }) {
            var result: [String] = []
            var tokenBytes: [UInt8] = []
            tokenBytes.reserveCapacity(16)
            for byte in normalized.utf8 {
                let isAlnum =
                    (byte >= 0x61 && byte <= 0x7A)
                    || (byte >= 0x30 && byte <= 0x39)
                    || (byte >= 0x41 && byte <= 0x5A)
                if isAlnum {
                    tokenBytes.append(byte >= 0x41 && byte <= 0x5A ? byte &+ 0x20 : byte)
                } else if !tokenBytes.isEmpty {
                    result.append(String(decoding: tokenBytes, as: UTF8.self))
                    tokenBytes.removeAll(keepingCapacity: true)
                }
            }
            if !tokenBytes.isEmpty {
                result.append(String(decoding: tokenBytes, as: UTF8.self))
            }
            return result
        }

        var result: [String] = []
        var current = ""
        for scalar in normalized.unicodeScalars {
            if scalar.properties.isAlphabetic || scalar.properties.numericType != nil {
                current.unicodeScalars.append(scalar)
            } else if !current.isEmpty {
                result.append(current)
                current.removeAll(keepingCapacity: true)
            }
        }
        if !current.isEmpty {
            result.append(current)
        }
        return result
    }

    /// Drops PostgreSQL English stopwords (`SharedConstants.searchStopwords`) from multi-term
    /// queries unless the query is all stopwords or a single content word bound by a leading or
    /// interstitial stopword (e.g. `"the office"`, `"OR"`), matching `parseCatalogSearchQuery` on
    /// web and `search-lexical.ts` on the server.
    public static func filterQueryTokens(_ terms: [String]) -> [String] {
        guard !terms.isEmpty else { return [] }
        var content: [String] = []
        var seenContent: Set<String> = []
        for term in terms {
            if !SharedConstants.searchStopwords.contains(term), seenContent.insert(term).inserted {
                content.append(term)
            }
        }
        let bound = terms.dropLast().contains { SharedConstants.searchStopwords.contains($0) }
        let oneName = content.isEmpty || (content.count == 1 && bound)
        return oneName ? terms : content
    }

    /// Normalizes and splits a user search query into its effective content tokens.
    public static func queryTokens(for rawQuery: String) -> [String] {
        filterQueryTokens(tokens(in: rawQuery))
    }

    /// Builds a guaranteed-safe FTS5 `MATCH` expression from arbitrary user input.
    ///
    /// Extracts only alphanumeric token sequences, applies `SharedConstants.searchStopwords`
    /// filtering, and wraps each token in double quotes with a trailing `*` prefix operator
    /// (`"tok1"* "tok2"*`). FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`), quotes, punctuation, and
    /// wildcards in user input can never produce a syntax error. Returns `nil` when the query
    /// contains no alphanumeric tokens.
    public static func fts5MatchQuery(for rawQuery: String) -> String? {
        let rawTokens = queryTokens(for: rawQuery)
        guard !rawTokens.isEmpty else { return nil }
        var seen: Set<String> = []
        var unique: [String] = []
        unique.reserveCapacity(min(rawTokens.count, maxTokens))
        for token in rawTokens where seen.insert(token).inserted {
            unique.append(token)
            if unique.count >= maxTokens { break }
        }
        return unique.map { "\"\($0)\"*" }.joined(separator: " ")
    }

    /// Matches Cubby's shortcode candidate check (`^[a-z]{2,5}-[a-z0-9]{3,}$`).
    public static func isShortcodeCandidate(_ normalized: String) -> Bool {
        guard let dash = normalized.firstIndex(of: "-") else { return false }
        let prefix = normalized[..<dash]
        let suffix = normalized[normalized.index(after: dash)...]
        guard (2...5).contains(prefix.count), suffix.count >= 3 else { return false }
        return prefix.unicodeScalars.allSatisfy { ($0 >= "a" && $0 <= "z") }
            && suffix.unicodeScalars.allSatisfy {
                ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9")
            }
    }

    /// Scores one candidate item against a normalized query and its tokens.
    public static func score(
        item: LocalCatalogItem,
        normalizedQuery: String,
        queryTokens: [String]
    ) -> Score {
        let normalizedShortcode = normalize(item.shortcode)
        if !normalizedQuery.isEmpty, normalizedShortcode == normalizedQuery {
            return Score(
                tier: Tier.exactShortcode,
                matchKind: .exact,
                matchField: .shortcode,
                matchReason: "Exact shortcode match"
            )
        }

        let normalizedTitle = normalize(item.title)
        if !normalizedQuery.isEmpty, normalizedTitle == normalizedQuery {
            return Score(
                tier: Tier.exactTitle,
                matchKind: .exact,
                matchField: .title,
                matchReason: "Exact title match"
            )
        }

        let normalizedAliases = item.aliases.isEmpty ? [] : item.aliases.map(normalize)
        if !normalizedQuery.isEmpty, normalizedAliases.contains(normalizedQuery) {
            return Score(
                tier: Tier.exactAlias,
                matchKind: .exact,
                matchField: .alias,
                matchReason: "Exact alias match"
            )
        }

        let normalizedKeywords = item.keywords.isEmpty ? [] : item.keywords.map(normalize)
        if !normalizedQuery.isEmpty, normalizedKeywords.contains(normalizedQuery) {
            return Score(
                tier: Tier.exactKeyword,
                matchKind: .exact,
                matchField: .keyword,
                matchReason: "Exact identifier match"
            )
        }

        if !normalizedQuery.isEmpty, normalizedTitle.hasPrefix(normalizedQuery) {
            return Score(
                tier: Tier.titleStartsWith,
                matchKind: .prefix,
                matchField: .title,
                matchReason: "Title prefix match"
            )
        }

        if !normalizedQuery.isEmpty, normalizedAliases.contains(where: { $0.hasPrefix(normalizedQuery) }) {
            return Score(
                tier: Tier.aliasOrKeywordStartsWith,
                matchKind: .prefix,
                matchField: .alias,
                matchReason: "Alias prefix match"
            )
        }

        if !normalizedQuery.isEmpty, normalizedKeywords.contains(where: { $0.hasPrefix(normalizedQuery) }) {
            return Score(
                tier: Tier.aliasOrKeywordStartsWith,
                matchKind: .prefix,
                matchField: .keyword,
                matchReason: "Identifier prefix match"
            )
        }

        let effectiveTokens = filterQueryTokens(queryTokens)
        guard !effectiveTokens.isEmpty else {
            return Score(
                tier: Tier.titleWordStart,
                matchKind: .text,
                matchField: .title,
                matchReason: "Title match"
            )
        }

        let titleTokens = tokensFromNormalized(normalizedTitle)
        if allTokensMatchWholeWords(effectiveTokens, in: titleTokens) {
            return Score(
                tier: Tier.titleWholeWords,
                matchKind: .text,
                matchField: .title,
                matchReason: "Title text match"
            )
        }

        if allTokensMatchWordStarts(effectiveTokens, in: titleTokens) {
            return Score(
                tier: Tier.titleWordStart,
                matchKind: .text,
                matchField: .title,
                matchReason: "Title text match"
            )
        }

        let aliasTokens = normalizedAliases.isEmpty ? [] : normalizedAliases.flatMap(tokensFromNormalized)
        let keywordTokens =
            normalizedKeywords.isEmpty ? [] : normalizedKeywords.flatMap(tokensFromNormalized)
        let allNameTokens = titleTokens + aliasTokens + keywordTokens
        if allTokensMatchWordStarts(effectiveTokens, in: allNameTokens) {
            let field: SearchMatchField
            let reason: String
            if !aliasTokens.isEmpty, allTokensMatchWordStarts(effectiveTokens, in: aliasTokens) {
                field = .alias
                reason = "Alias text match"
            } else if !keywordTokens.isEmpty, allTokensMatchWordStarts(effectiveTokens, in: keywordTokens) {
                field = .keyword
                reason = "Identifier text match"
            } else {
                field = .title
                reason = "Title text match"
            }
            return Score(
                tier: Tier.nameWordStart,
                matchKind: .text,
                matchField: field,
                matchReason: reason
            )
        }

        let subtitleAndHintTokens: [String] =
            (item.subtitle.map(tokens(in:)) ?? []) + (item.typeHint.map(tokens(in:)) ?? [])
        if !subtitleAndHintTokens.isEmpty,
            allTokensMatchWordStarts(effectiveTokens, in: allNameTokens + subtitleAndHintTokens)
        {
            return Score(
                tier: Tier.subtitleOrTypeHint,
                matchKind: .text,
                matchField: .body,
                matchReason: "Body text match"
            )
        }

        if !item.facts.isEmpty {
            let factTokens = item.facts.flatMap { tokens(in: $0) }
            if allTokensMatchWordStarts(
                effectiveTokens, in: allNameTokens + subtitleAndHintTokens + factTokens)
            {
                return Score(
                    tier: Tier.facts,
                    matchKind: .text,
                    matchField: .body,
                    matchReason: "Body text match"
                )
            }
        }

        return Score(
            tier: Tier.notes,
            matchKind: .text,
            matchField: .body,
            matchReason: "Body text match"
        )
    }

    /// Resolves a stored R2 object key or absolute URL into a public image URL string.
    public static func resolveCoverImageURL(_ coverImageKey: String?) -> String? {
        guard let raw = coverImageKey?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty
        else { return nil }
        let lower = raw.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            return raw
        }
        let key = raw.hasPrefix("/") ? String(raw.dropFirst()) : raw
        guard !key.isEmpty else { return nil }
        return "\(SharedConstants.mediaOrigin)/\(key)"
    }

    /// Builds a `SearchHit` matching the shape returned by server `search.grouped`.
    public static func makeSearchHit(
        item: LocalCatalogItem,
        score: Score,
        queryTokens: [String]
    ) -> SearchHit {
        SearchHit(
            id: item.shortcode,
            entityKind: item.entityKind.rawValue,
            title: item.title,
            subtitle: item.subtitle,
            emoji: item.emoji.map { .value($0) } ?? .absent,
            typeHint: item.typeHint,
            imageUrl: resolveCoverImageURL(item.coverImageKey),
            facts: item.facts,
            fieldFacts: nil,
            scores: nil,
            matchKind: score.matchKind,
            matchField: score.matchField,
            matchReason: score.matchReason,
            matchTerms: queryTokens
        )
    }

    private static func allTokensMatchWholeWords(
        _ queryTokens: [String],
        in candidateTokens: [String]
    ) -> Bool {
        guard !candidateTokens.isEmpty else { return false }
        let set = Set(candidateTokens)
        return queryTokens.allSatisfy { set.contains($0) }
    }

    private static func allTokensMatchWordStarts(
        _ queryTokens: [String],
        in candidateTokens: [String]
    ) -> Bool {
        guard !candidateTokens.isEmpty else { return false }
        return queryTokens.allSatisfy { queryToken in
            candidateTokens.contains { $0.hasPrefix(queryToken) }
        }
    }
}
