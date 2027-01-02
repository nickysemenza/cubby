import CryptoKit
import CubbyAPI
import Foundation
import GRDB
import Synchronization

/// Isolation identity for one on-device catalog SQLite database.
///
/// Switching server host, switching accounts, or bumping the catalog schema version changes the
/// scope, ensuring rows from one host or member can never be read by another.
public struct LocalCatalogScope: Hashable, Sendable {
    public let hostKey: String
    public let memberKey: String
    public let schemaVersion: Int

    public init(
        hostKey: String,
        memberKey: String,
        schemaVersion: Int = LocalCatalogStore.currentSchemaVersion
    ) {
        self.hostKey = hostKey
        self.memberKey = memberKey
        self.schemaVersion = schemaVersion
    }

    /// Short deterministic hex digest safe for file names.
    public var filenameComponent: String {
        Self.fingerprint("\(hostKey)\u{001F}\(memberKey)\u{001F}\(schemaVersion)")
    }

    /// True when this scope uses the temporary pre-account-resolution credential fallback key.
    public var isCredentialScoped: Bool {
        memberKey.hasPrefix("cred:")
    }

    /// Deterministic 16-hex-char SHA-256 fingerprint for keying without leaking raw secrets/IDs.
    public static func fingerprint(_ value: String) -> String {
        let digest = SHA256.hash(data: Data(value.utf8))
        return digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    }
}

/// Snapshot of `catalog_meta` persisted inside a `LocalCatalogStore`.
public struct LocalCatalogMetadata: Equatable, Sendable {
    public let cursor: String?
    public let serverRevision: String?
    public let schemaVersion: Int
    public let hostKey: String
    public let memberKey: String
    public let bootstrappedAt: Date?
    public let lastSyncedAt: Date?

    public var isBootstrapped: Bool { bootstrappedAt != nil }
}

/// Result of applying one `CatalogDeltaOutput` page atomically.
public enum LocalCatalogDeltaResult: Equatable, Sendable {
    case resetRequired
    case applied(upserted: Int, deleted: Int, hasMore: Bool, nextCursor: String?)
}

/// Diagnostic snapshot of on-disk footprint and row count for a `LocalCatalogStore`.
public struct LocalCatalogStorageStats: Equatable, Sendable {
    public let url: URL?
    public let bytesOnDisk: Int64
    public let itemCount: Int
    public let isBootstrapped: Bool
    public let cursor: String?
    public let serverRevision: String?
}

/// Actor-isolated GRDB WAL + SQLite FTS5 catalog index backing sub-5 ms on-device ⌘K search.
///
/// Mutations (`applyDelta`, `clear`, `reset`) are serialized on the actor and execute in single
/// atomic SQLite transactions. Read-only search queries (`search`, `searchGrouped`) are
/// `nonisolated` and read concurrently through GRDB's `DatabasePool` WAL reader connections so
/// typing in ⌘K never waits behind background delta ingestion.
public actor LocalCatalogStore {
    public static let currentSchemaVersion = 1

    public enum Failure: Error, Equatable, Sendable {
        case closed
    }

    private enum MetaKey {
        static let cursor = "cursor"
        static let serverRevision = "server_revision"
        static let schemaVersion = "schema_version"
        static let memberKey = "member_key"
        static let hostKey = "host_key"
        static let bootstrappedAt = "bootstrapped_at"
        static let lastSyncedAt = "last_synced_at"
    }

    public nonisolated let scope: LocalCatalogScope
    public nonisolated let fileURL: URL?

    private nonisolated let dbWriter: any DatabaseWriter
    private nonisolated let readyFlag: Mutex<Bool>
    private nonisolated let closedFlag = Mutex(false)

    private init(
        scope: LocalCatalogScope,
        fileURL: URL?,
        dbWriter: any DatabaseWriter,
        isReady: Bool
    ) {
        self.scope = scope
        self.fileURL = fileURL
        self.dbWriter = dbWriter
        self.readyFlag = Mutex(isReady)
    }

    /// True once initial bootstrap has completed (`bootstrapped_at` recorded) for this scope.
    public nonisolated var isReady: Bool {
        readyFlag.withLock { $0 }
    }

    /// True after `clear(removeFiles: true)` has closed the underlying database writer.
    public nonisolated var isClosed: Bool {
        closedFlag.withLock { $0 }
    }

    /// Opens (or creates) the persisted WAL database for `scope` under Application Support,
    /// excluded from iCloud backup. Pass `inMemory: true` for isolated tests or fallback mode.
    public static func make(
        scope: LocalCatalogScope,
        inMemory: Bool = false
    ) throws -> LocalCatalogStore {
        let url = inMemory ? nil : try databaseURL(for: scope)
        return try make(scope: scope, fileURL: url)
    }

    /// Opens a store at an explicit file path (or in-memory when `fileURL == nil`).
    public static func make(
        scope: LocalCatalogScope,
        fileURL: URL?
    ) throws -> LocalCatalogStore {
        let writer: any DatabaseWriter
        if let fileURL {
            let directory = fileURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            Self.excludeFromBackup(directory)
            var config = Configuration()
            config.maximumReaderCount = 4
            config.prepareDatabase { db in
                try db.execute(sql: "PRAGMA synchronous = NORMAL")
                try db.execute(sql: "PRAGMA temp_store = MEMORY")
                try db.execute(sql: "PRAGMA cache_size = -16000")
                try db.execute(sql: "PRAGMA mmap_size = 67108864")
            }
            writer = try DatabasePool(path: fileURL.path(percentEncoded: false), configuration: config)
            Self.excludeFromBackup(fileURL)
        } else {
            var config = Configuration()
            config.prepareDatabase { db in
                try db.execute(sql: "PRAGMA temp_store = MEMORY")
            }
            writer = try DatabaseQueue(configuration: config)
        }

        try migrator.migrate(writer)
        let isBootstrapped = try enforceScopeGuard(in: writer, scope: scope)
        return LocalCatalogStore(
            scope: scope,
            fileURL: fileURL,
            dbWriter: writer,
            isReady: isBootstrapped
        )
    }

    /// Computes the per-scope database path under Application Support (excluded from iCloud backup).
    public static func databaseURL(for scope: LocalCatalogScope) throws -> URL {
        let support = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let directory =
            support
            .appendingPathComponent(AppleAppIdentity.current.productName, isDirectory: true)
            .appendingPathComponent("CatalogIndex", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        excludeFromBackup(directory)
        return directory.appendingPathComponent(
            "catalog-v\(scope.schemaVersion)-\(scope.filenameComponent).sqlite"
        )
    }

    /// Removes the SQLite database file and WAL/SHM/journal sidecars for `scope` if present.
    public static func removeDatabaseFiles(for scope: LocalCatalogScope) {
        guard let url = try? databaseURL(for: scope) else { return }
        removeDatabaseFiles(at: url)
    }

    /// Removes a SQLite database file and its `-wal`, `-shm`, and `-journal` sidecars if present.
    public static func removeDatabaseFiles(at fileURL: URL) {
        let fm = FileManager.default
        let basePath = fileURL.path(percentEncoded: false)
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let path = basePath + suffix
            if fm.fileExists(atPath: path) {
                try? fm.removeItem(atPath: path)
            }
        }
    }

    /// Applies one `sync.catalogDelta` response page atomically in a single write transaction.
    ///
    /// - When `output.resetRequired == true`, wipes `catalog_item`, `catalog_fts`, and
    ///   `catalog_meta` (preserving only the scope identity keys) and marks the store unready so
    ///   the coordinator can re-bootstrap from `cursor: nil`.
    /// - Otherwise applies all upserts and deletes, keeps `catalog_fts` synchronized by matching
    ///   `rowid`, updates cursor/revision metadata, and marks `bootstrapped_at` when
    ///   `output.hasMore == false`.
    @discardableResult
    public func applyDelta(_ output: CatalogDeltaOutput) throws -> LocalCatalogDeltaResult {
        guard !isClosed else { throw Failure.closed }
        let nowEpoch = Date.now.timeIntervalSince1970
        let scope = self.scope

        if output.resetRequired {
            try dbWriter.write { db in
                try Self.wipeContents(in: db, scope: scope)
            }
            readyFlag.withLock { $0 = false }
            return .resetRequired
        }

        let counts = try dbWriter.write { db -> (upserted: Int, deleted: Int, bootstrapped: Bool) in
            let existingMeta = try Self.readMetaDictionary(in: db)
            if !Self.matchesScope(existingMeta, scope: scope) {
                try Self.wipeContents(in: db, scope: scope)
            }

            let findRowID = try db.cachedStatement(
                sql: "SELECT rowid FROM catalog_item WHERE entity_id = ?")
            let insertItem = try db.cachedStatement(
                sql: """
                    INSERT INTO catalog_item (
                      entity_id, entity_kind, shortcode, title, normalized_title, subtitle, type_hint,
                      aliases_json, keywords_json, notes_preview, emoji, cover_image_key,
                      facts_json, revision
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """)
            let updateItem = try db.cachedStatement(
                sql: """
                    UPDATE catalog_item SET
                      entity_kind = ?, shortcode = ?, title = ?, normalized_title = ?, subtitle = ?,
                      type_hint = ?, aliases_json = ?, keywords_json = ?, notes_preview = ?,
                      emoji = ?, cover_image_key = ?, facts_json = ?, revision = ?
                    WHERE rowid = ?
                    """)
            let deleteItemByRowID = try db.cachedStatement(
                sql: "DELETE FROM catalog_item WHERE rowid = ?")
            let insertFTS = try db.cachedStatement(
                sql: """
                    INSERT INTO catalog_fts (
                      rowid, title, aliases_text, keywords_text, subtitle,
                      type_hint, facts_text, notes_preview
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """)
            let deleteFTSByRowID = try db.cachedStatement(
                sql: "DELETE FROM catalog_fts WHERE rowid = ?")
            let deleteExactAliasesByEntityID = try db.cachedStatement(
                sql: "DELETE FROM catalog_exact_alias WHERE entity_id = ?")
            let insertExactAlias = try db.cachedStatement(
                sql: """
                    INSERT OR IGNORE INTO catalog_exact_alias (normalized_term, entity_id)
                    VALUES (?, ?)
                    """)

            let encoder = JSONEncoder()
            var upserted = 0
            var deleted = 0

            for item in output.items {
                switch item {
                case .upsert(let upsert):
                    let record = LocalCatalogItem(upsert)
                    let normalizedTitle = LocalCatalogRanking.normalize(record.title)
                    let exactTerms = Self.normalizedExactTerms(
                        aliases: record.aliases,
                        keywords: record.keywords
                    )
                    let aliasesJSON = try Self.encodeStringArray(record.aliases, encoder: encoder)
                    let keywordsJSON = try Self.encodeStringArray(record.keywords, encoder: encoder)
                    let factsJSON = try Self.encodeStringArray(record.facts, encoder: encoder)
                    let aliasesText = record.aliases.joined(separator: " ")
                    let keywordsText = record.keywords.joined(separator: " ")
                    let factsText = record.facts.joined(separator: " ")

                    if let existingRowID = try Int64.fetchOne(findRowID, arguments: [record.entityId]) {
                        try updateItem.execute(arguments: [
                            record.entityKind.rawValue,
                            record.shortcode,
                            record.title,
                            normalizedTitle,
                            record.subtitle,
                            record.typeHint,
                            aliasesJSON,
                            keywordsJSON,
                            record.notesPreview,
                            record.emoji,
                            record.coverImageKey,
                            factsJSON,
                            record.revision,
                            existingRowID,
                        ])
                        try deleteFTSByRowID.execute(arguments: [existingRowID])
                        try insertFTS.execute(arguments: [
                            existingRowID,
                            record.title,
                            aliasesText,
                            keywordsText,
                            record.subtitle ?? "",
                            record.typeHint ?? "",
                            factsText,
                            record.notesPreview,
                        ])
                        try deleteExactAliasesByEntityID.execute(arguments: [record.entityId])
                        for term in exactTerms {
                            try insertExactAlias.execute(arguments: [term, record.entityId])
                        }
                    } else {
                        try insertItem.execute(arguments: [
                            record.entityId,
                            record.entityKind.rawValue,
                            record.shortcode,
                            record.title,
                            normalizedTitle,
                            record.subtitle,
                            record.typeHint,
                            aliasesJSON,
                            keywordsJSON,
                            record.notesPreview,
                            record.emoji,
                            record.coverImageKey,
                            factsJSON,
                            record.revision,
                        ])
                        let newRowID = db.lastInsertedRowID
                        try insertFTS.execute(arguments: [
                            newRowID,
                            record.title,
                            aliasesText,
                            keywordsText,
                            record.subtitle ?? "",
                            record.typeHint ?? "",
                            factsText,
                            record.notesPreview,
                        ])
                        for term in exactTerms {
                            try insertExactAlias.execute(arguments: [term, record.entityId])
                        }
                    }
                    upserted += 1

                case .delete(let delete):
                    if let existingRowID = try Int64.fetchOne(findRowID, arguments: [delete.entityId]) {
                        try deleteExactAliasesByEntityID.execute(arguments: [delete.entityId])
                        try deleteFTSByRowID.execute(arguments: [existingRowID])
                        try deleteItemByRowID.execute(arguments: [existingRowID])
                        deleted += 1
                    }

                case .unrecognized:
                    continue
                }
            }

            try Self.setMeta(MetaKey.hostKey, value: scope.hostKey, in: db)
            try Self.setMeta(MetaKey.memberKey, value: scope.memberKey, in: db)
            try Self.setMeta(MetaKey.schemaVersion, value: String(scope.schemaVersion), in: db)
            try Self.setMeta(MetaKey.serverRevision, value: output.serverRevision, in: db)
            try Self.setMeta(MetaKey.lastSyncedAt, value: String(nowEpoch), in: db)

            if let nextCursor = output.nextCursor {
                try Self.setMeta(MetaKey.cursor, value: nextCursor, in: db)
            } else {
                try Self.deleteMeta(MetaKey.cursor, in: db)
            }

            var bootstrapped = existingMeta[MetaKey.bootstrappedAt] != nil
            if !output.hasMore && !bootstrapped {
                try Self.setMeta(MetaKey.bootstrappedAt, value: String(nowEpoch), in: db)
                bootstrapped = true
            }
            return (upserted, deleted, bootstrapped)
        }

        if counts.bootstrapped {
            readyFlag.withLock { $0 = true }
        }
        return .applied(
            upserted: counts.upserted,
            deleted: counts.deleted,
            hasMore: output.hasMore,
            nextCursor: output.nextCursor
        )
    }

    /// Wipes every catalog row, FTS5 index entry, and sync cursor atomically (used on sign-out,
    /// credential-to-account scope transition, or explicit reset). When `removeFiles` is `true`,
    /// also closes the underlying database pool and removes the SQLite file and WAL/SHM sidecars.
    public func clear(removeFiles: Bool = false) throws {
        guard !isClosed else { return }
        let scope = self.scope
        try dbWriter.write { db in
            try Self.wipeContents(in: db, scope: scope)
        }
        readyFlag.withLock { $0 = false }
        if removeFiles, let fileURL {
            closedFlag.withLock { $0 = true }
            try? dbWriter.close()
            Self.removeDatabaseFiles(at: fileURL)
        }
    }

    /// Runs a WAL checkpoint to flush pending frames back into the main SQLite file (useful for
    /// deterministic disk-size measurements and clean teardown).
    public func checkpoint() throws {
        guard !isClosed else { throw Failure.closed }
        _ = try dbWriter.writeWithoutTransaction { db in
            try db.checkpoint(.truncate)
        }
    }

    /// Returns the persisted `catalog_meta` snapshot.
    public func metadata() throws -> LocalCatalogMetadata {
        guard !isClosed else { throw Failure.closed }
        let scope = self.scope
        return try dbWriter.read { db in
            let meta = try Self.readMetaDictionary(in: db)
            return LocalCatalogMetadata(
                cursor: meta[MetaKey.cursor],
                serverRevision: meta[MetaKey.serverRevision],
                schemaVersion: meta[MetaKey.schemaVersion].flatMap(Int.init) ?? scope.schemaVersion,
                hostKey: meta[MetaKey.hostKey] ?? scope.hostKey,
                memberKey: meta[MetaKey.memberKey] ?? scope.memberKey,
                bootstrappedAt: meta[MetaKey.bootstrappedAt].flatMap(Double.init)
                    .map(Date.init(timeIntervalSince1970:)),
                lastSyncedAt: meta[MetaKey.lastSyncedAt].flatMap(Double.init)
                    .map(Date.init(timeIntervalSince1970:))
            )
        }
    }

    /// Current row count in `catalog_item`.
    public func itemCount() throws -> Int {
        guard !isClosed else { throw Failure.closed }
        return try dbWriter.read { db in
            try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM catalog_item") ?? 0
        }
    }

    /// Fetches a single item by `entity_id` (primarily for tests and diagnostics).
    public func item(entityId: String) throws -> LocalCatalogItem? {
        guard !isClosed else { throw Failure.closed }
        return try dbWriter.read { db in
            guard
                let row = try Row.fetchOne(
                    db,
                    sql: Self.itemSelectColumns + " FROM catalog_item WHERE entity_id = ?",
                    arguments: [entityId]
                )
            else { return nil }
            return Self.decodeItem(from: row)
        }
    }

    /// Returns on-disk storage footprint (main file + WAL/SHM sidecars) and row count.
    public func storageStats() throws -> LocalCatalogStorageStats {
        guard !isClosed else { throw Failure.closed }
        let bytes = Self.bytesOnDisk(for: fileURL)
        return try dbWriter.read { db in
            let count = try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM catalog_item") ?? 0
            let meta = try Self.readMetaDictionary(in: db)
            return LocalCatalogStorageStats(
                url: fileURL,
                bytesOnDisk: bytes,
                itemCount: count,
                isBootstrapped: meta[MetaKey.bootstrappedAt] != nil,
                cursor: meta[MetaKey.cursor],
                serverRevision: meta[MetaKey.serverRevision]
            )
        }
    }

    // MARK: - Sub-5 ms Concurrent WAL Search

    /// Queries the local FTS5 index synchronously using GRDB's concurrent WAL reader pool.
    ///
    /// Safe for arbitrary user input (sanitizes FTS5 operators/punctuation) and ranks results
    /// using `LocalCatalogRanking` (`shortcode > exact title > exact alias/keyword > title
    /// starts-with > title word-start > subtitle/typeHint/facts/notes`).
    public nonisolated func search(
        _ rawQuery: String,
        scope entityScope: CatalogSyncEntity? = nil,
        limit: Int = 40
    ) throws -> [LocalCatalogSearchHit] {
        guard !isClosed else { throw Failure.closed }
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, limit > 0 else { return [] }

        let capped = String(trimmed.prefix(SearchHit.maxQueryLength))
        let normalizedQuery = LocalCatalogRanking.normalize(capped)
        let queryTokens = LocalCatalogRanking.tokensFromNormalized(normalizedQuery)
        let ftsQuery = LocalCatalogRanking.fts5MatchQuery(for: capped)
        let candidateLimit = min(max(limit * 3, 60), 100)
        let exactCandidateLimit = max(limit, 40)

        let candidates: [(item: LocalCatalogItem, bm25: Double)] = try dbWriter.read { db in
            var results: [(item: LocalCatalogItem, bm25: Double)] = []
            var seenEntityIDs: Set<String> = []

            // 1. Exact shortcode fast path (O(log N) via `idx_catalog_item_shortcode_nocase`).
            if LocalCatalogRanking.isShortcodeCandidate(normalizedQuery) {
                let upperCode = normalizedQuery.uppercased()
                let statement: Statement
                let args: StatementArguments
                if let entityScope {
                    statement = try db.cachedStatement(
                        sql: Self.itemSelectColumns
                            + " FROM catalog_item WHERE shortcode = ? COLLATE NOCASE AND entity_kind = ? LIMIT 8"
                    )
                    args = [upperCode, entityScope.rawValue]
                } else {
                    statement = try db.cachedStatement(
                        sql: Self.itemSelectColumns
                            + " FROM catalog_item WHERE shortcode = ? COLLATE NOCASE LIMIT 8"
                    )
                    args = [upperCode]
                }
                let rows = try Row.fetchCursor(statement, arguments: args)
                while let row = try rows.next() {
                    let item = Self.decodeItem(from: row)
                    if seenEntityIDs.insert(item.entityId).inserted {
                        results.append((item, -1_000.0))
                    }
                }
            }

            // 2. Exact normalized title fast path (O(log N) B-tree lookup) so exact title matches
            //    with long notes are never excluded by FTS5 BM25 top-100 length normalization.
            if !normalizedQuery.isEmpty {
                let statement: Statement
                let args: StatementArguments
                if let entityScope {
                    statement = try db.cachedStatement(
                        sql: Self.itemSelectColumns
                            + " FROM catalog_item WHERE entity_kind = ? AND normalized_title = ? LIMIT ?"
                    )
                    args = [entityScope.rawValue, normalizedQuery, exactCandidateLimit]
                } else {
                    statement = try db.cachedStatement(
                        sql: Self.itemSelectColumns
                            + " FROM catalog_item WHERE normalized_title = ? LIMIT ?"
                    )
                    args = [normalizedQuery, exactCandidateLimit]
                }
                let rows = try Row.fetchCursor(statement, arguments: args)
                while let row = try rows.next() {
                    let item = Self.decodeItem(from: row)
                    if seenEntityIDs.insert(item.entityId).inserted {
                        results.append((item, -500.0))
                    }
                }
            }

            // 3. Exact normalized alias/keyword fast path (O(log N) via `catalog_exact_alias` PK).
            if !normalizedQuery.isEmpty {
                let statement: Statement
                let args: StatementArguments
                if let entityScope {
                    statement = try db.cachedStatement(sql: Self.exactAliasScopedSearchSQL)
                    args = [normalizedQuery, entityScope.rawValue, exactCandidateLimit]
                } else {
                    statement = try db.cachedStatement(sql: Self.exactAliasUnscopedSearchSQL)
                    args = [normalizedQuery, exactCandidateLimit]
                }
                let rows = try Row.fetchCursor(statement, arguments: args)
                while let row = try rows.next() {
                    let item = Self.decodeItem(from: row)
                    if seenEntityIDs.insert(item.entityId).inserted {
                        results.append((item, -250.0))
                    }
                }
            }

            // 4. Indexed FTS5 prefix scan ordered by weighted BM25 (title=10, aliases=6,
            //    keywords=5, subtitle=3, type_hint=2, facts=2, notes_preview=1).
            if let ftsQuery {
                let statement: Statement
                let args: StatementArguments
                if let entityScope {
                    statement = try db.cachedStatement(sql: Self.ftsScopedSearchSQL)
                    args = [ftsQuery, entityScope.rawValue, candidateLimit]
                } else {
                    statement = try db.cachedStatement(sql: Self.ftsUnscopedSearchSQL)
                    args = [ftsQuery, candidateLimit]
                }
                let rows = try Row.fetchCursor(statement, arguments: args)
                while let row = try rows.next() {
                    let item = Self.decodeItem(from: row)
                    guard seenEntityIDs.insert(item.entityId).inserted else { continue }
                    let bm25Score: Double = row[13]
                    results.append((item, bm25Score))
                }
            } else if results.isEmpty {
                // 5. Pure-emoji query fallback (`unicode61` strips emoji as non-token chars).
                let hasEmoji = capped.unicodeScalars.contains {
                    $0.properties.isEmojiPresentation || $0.properties.isEmoji
                }
                if hasEmoji {
                    let statement: Statement
                    let args: StatementArguments
                    if let entityScope {
                        statement = try db.cachedStatement(
                            sql: Self.itemSelectColumns
                                + " FROM catalog_item WHERE emoji = ? AND entity_kind = ? LIMIT ?"
                        )
                        args = [capped, entityScope.rawValue, limit]
                    } else {
                        statement = try db.cachedStatement(
                            sql: Self.itemSelectColumns + " FROM catalog_item WHERE emoji = ? LIMIT ?"
                        )
                        args = [capped, limit]
                    }
                    let rows = try Row.fetchCursor(statement, arguments: args)
                    while let row = try rows.next() {
                        let item = Self.decodeItem(from: row)
                        if seenEntityIDs.insert(item.entityId).inserted {
                            results.append((item, -1.0))
                        }
                    }
                }
            }

            return results
        }

        var scored: [LocalCatalogSearchHit] = []
        scored.reserveCapacity(candidates.count)
        for (item, bm25) in candidates {
            let score = LocalCatalogRanking.score(
                item: item,
                normalizedQuery: normalizedQuery,
                queryTokens: queryTokens
            )
            let hit = LocalCatalogRanking.makeSearchHit(
                item: item,
                score: score,
                queryTokens: queryTokens
            )
            scored.append(
                LocalCatalogSearchHit(
                    entityId: item.entityId,
                    entityKind: item.entityKind,
                    tier: score.tier,
                    bm25: bm25,
                    hit: hit
                )
            )
        }

        scored.sort { lhs, rhs in
            if lhs.tier != rhs.tier { return lhs.tier < rhs.tier }
            if lhs.bm25 != rhs.bm25 { return lhs.bm25 < rhs.bm25 }
            if lhs.hit.title.count != rhs.hit.title.count {
                return lhs.hit.title.count < rhs.hit.title.count
            }
            let titleOrder = lhs.hit.title.localizedCaseInsensitiveCompare(rhs.hit.title)
            if titleOrder != .orderedSame { return titleOrder == .orderedAscending }
            return lhs.hit.id < rhs.hit.id
        }

        if scored.count > limit {
            scored.removeSubrange(limit...)
        }
        return scored
    }

    /// Queries the local catalog and groups hits by `EntityKey` in canonical
    /// `EntityCatalog.intentExposed` order, ready for `SearchModel` and Command Palette.
    public nonisolated func searchGrouped(
        _ rawQuery: String,
        scope entityScope: EntityKey? = nil,
        limitPerKind: Int = 8,
        maxTotal: Int = 60
    ) throws -> [(key: EntityKey, hits: [SearchHit])] {
        let syncScope: CatalogSyncEntity?
        if let entityScope {
            guard let mapped = entityScope.catalogSyncEntity else { return [] }
            syncScope = mapped
        } else {
            syncScope = nil
        }

        let effectiveLimit = entityScope == nil ? maxTotal : max(limitPerKind, 30)
        let matches = try search(rawQuery, scope: syncScope, limit: effectiveLimit)
        guard !matches.isEmpty else { return [] }

        var hitsByKey: [EntityKey: [SearchHit]] = [:]
        var seenByKey: [EntityKey: Set<String>] = [:]
        let perKindCap = entityScope == nil ? limitPerKind : effectiveLimit

        for match in matches {
            guard let key = match.entityKind.entityKey else { continue }
            guard (hitsByKey[key]?.count ?? 0) < perKindCap else { continue }
            guard seenByKey[key, default: []].insert(match.hit.id).inserted else { continue }
            hitsByKey[key, default: []].append(match.hit)
        }

        return EntityCatalog.intentExposed.compactMap { descriptor in
            hitsByKey[descriptor.key].map { (key: descriptor.key, hits: $0) }
        }
    }

    // MARK: - SQL & Schema

    private nonisolated static let itemSelectColumns = """
        SELECT entity_id, entity_kind, shortcode, title, subtitle, type_hint,
               aliases_json, keywords_json, notes_preview, emoji, cover_image_key,
               facts_json, revision
        """

    private nonisolated static let exactAliasUnscopedSearchSQL = """
        SELECT i.entity_id, i.entity_kind, i.shortcode, i.title, i.subtitle,
               i.type_hint, i.aliases_json, i.keywords_json, i.notes_preview,
               i.emoji, i.cover_image_key, i.facts_json, i.revision
        FROM catalog_exact_alias a
        JOIN catalog_item i ON i.entity_id = a.entity_id
        WHERE a.normalized_term = ?
        LIMIT ?
        """

    private nonisolated static let exactAliasScopedSearchSQL = """
        SELECT i.entity_id, i.entity_kind, i.shortcode, i.title, i.subtitle,
               i.type_hint, i.aliases_json, i.keywords_json, i.notes_preview,
               i.emoji, i.cover_image_key, i.facts_json, i.revision
        FROM catalog_exact_alias a
        JOIN catalog_item i ON i.entity_id = a.entity_id
        WHERE a.normalized_term = ? AND i.entity_kind = ?
        LIMIT ?
        """

    private nonisolated static let ftsUnscopedSearchSQL = """
        SELECT i.entity_id, i.entity_kind, i.shortcode, i.title, i.subtitle,
               i.type_hint, i.aliases_json, i.keywords_json, i.notes_preview,
               i.emoji, i.cover_image_key, i.facts_json, i.revision,
               bm25(catalog_fts, 10.0, 6.0, 5.0, 3.0, 2.0, 2.0, 1.0) AS rank
        FROM catalog_fts
        JOIN catalog_item i ON i.rowid = catalog_fts.rowid
        WHERE catalog_fts MATCH ?
        ORDER BY rank
        LIMIT ?
        """

    private nonisolated static let ftsScopedSearchSQL = """
        SELECT i.entity_id, i.entity_kind, i.shortcode, i.title, i.subtitle,
               i.type_hint, i.aliases_json, i.keywords_json, i.notes_preview,
               i.emoji, i.cover_image_key, i.facts_json, i.revision,
               bm25(catalog_fts, 10.0, 6.0, 5.0, 3.0, 2.0, 2.0, 1.0) AS rank
        FROM catalog_fts
        JOIN catalog_item i ON i.rowid = catalog_fts.rowid
        WHERE catalog_fts MATCH ? AND i.entity_kind = ?
        ORDER BY rank
        LIMIT ?
        """

    private static var migrator: DatabaseMigrator {
        var migrator = DatabaseMigrator()
        migrator.registerMigration("v1_catalog_index") { db in
            try db.create(table: "catalog_meta") { table in
                table.column("key", .text).primaryKey()
                table.column("value", .text).notNull()
            }
            try db.create(table: "catalog_item") { table in
                table.column("entity_id", .text).primaryKey()
                table.column("entity_kind", .text).notNull()
                table.column("shortcode", .text).notNull()
                table.column("title", .text).notNull()
                table.column("subtitle", .text)
                table.column("type_hint", .text)
                table.column("aliases_json", .text).notNull()
                table.column("keywords_json", .text).notNull()
                table.column("notes_preview", .text).notNull()
                table.column("emoji", .text)
                table.column("cover_image_key", .text)
                table.column("facts_json", .text).notNull()
                table.column("revision", .integer).notNull()
            }
            try db.create(index: "catalog_item_kind", on: "catalog_item", columns: ["entity_kind"])
            try db.create(index: "catalog_item_shortcode", on: "catalog_item", columns: ["shortcode"])
            try db.execute(
                sql: """
                    CREATE VIRTUAL TABLE catalog_fts USING fts5(
                        title,
                        aliases_text,
                        keywords_text,
                        subtitle,
                        type_hint,
                        facts_text,
                        notes_preview,
                        tokenize = 'unicode61 remove_diacritics 2',
                        prefix = '1 2 3'
                    )
                    """
            )
        }
        migrator.registerMigration("v2_catalog_exact_lookup") { db in
            try db.alter(table: "catalog_item") { table in
                table.add(column: "normalized_title", .text).notNull().defaults(to: "")
            }
            try db.create(table: "catalog_exact_alias") { table in
                table.column("normalized_term", .text).notNull()
                table.column("entity_id", .text).notNull()
                table.primaryKey(["normalized_term", "entity_id"])
            }
            try db.create(
                index: "idx_catalog_exact_alias_entity_id",
                on: "catalog_exact_alias",
                columns: ["entity_id"]
            )

            // Backfill any pre-existing v1 rows so upgraded on-device caches stay accurate.
            let updateNormalizedTitle = try db.cachedStatement(
                sql: "UPDATE catalog_item SET normalized_title = ? WHERE rowid = ?"
            )
            let insertExactAlias = try db.cachedStatement(
                sql: """
                    INSERT OR IGNORE INTO catalog_exact_alias (normalized_term, entity_id)
                    VALUES (?, ?)
                    """
            )
            let rows = try Row.fetchAll(
                db,
                sql: "SELECT rowid, entity_id, title, aliases_json, keywords_json FROM catalog_item"
            )
            for row in rows {
                let rowID: Int64 = row[0]
                let entityID: String = row[1]
                let title: String = row[2]
                let aliasesJSON: String = row[3]
                let keywordsJSON: String = row[4]
                let normalizedTitle = LocalCatalogRanking.normalize(title)
                try updateNormalizedTitle.execute(arguments: [normalizedTitle, rowID])
                for term in Self.normalizedExactTerms(
                    aliases: Self.decodeStringArray(aliasesJSON),
                    keywords: Self.decodeStringArray(keywordsJSON)
                ) {
                    try insertExactAlias.execute(arguments: [term, entityID])
                }
            }

            try db.execute(
                sql: """
                    CREATE INDEX IF NOT EXISTS idx_catalog_item_normalized_title
                    ON catalog_item(normalized_title)
                    """
            )
            try db.execute(
                sql: """
                    CREATE INDEX IF NOT EXISTS idx_catalog_item_kind_normalized_title
                    ON catalog_item(entity_kind, normalized_title)
                    """
            )
            try db.execute(
                sql: """
                    CREATE INDEX IF NOT EXISTS idx_catalog_item_shortcode_nocase
                    ON catalog_item(shortcode COLLATE NOCASE)
                    """
            )
        }
        return migrator
    }

    private static func enforceScopeGuard(
        in writer: any DatabaseWriter,
        scope: LocalCatalogScope
    ) throws -> Bool {
        try writer.write { db in
            let meta = try readMetaDictionary(in: db)
            if meta.isEmpty {
                try writeScopeMeta(scope, in: db)
                return false
            }
            if !matchesScope(meta, scope: scope) {
                try wipeContents(in: db, scope: scope)
                return false
            }
            return meta[MetaKey.bootstrappedAt] != nil
        }
    }

    private static func matchesScope(_ meta: [String: String], scope: LocalCatalogScope) -> Bool {
        meta[MetaKey.hostKey] == scope.hostKey
            && meta[MetaKey.memberKey] == scope.memberKey
            && meta[MetaKey.schemaVersion] == String(scope.schemaVersion)
    }

    private static func wipeContents(in db: Database, scope: LocalCatalogScope) throws {
        try db.execute(sql: "DELETE FROM catalog_exact_alias")
        try db.execute(sql: "DELETE FROM catalog_fts")
        try db.execute(sql: "DELETE FROM catalog_item")
        try db.execute(sql: "DELETE FROM catalog_meta")
        try writeScopeMeta(scope, in: db)
    }

    private nonisolated static func normalizedExactTerms(
        aliases: [String],
        keywords: [String]
    ) -> Set<String> {
        guard !aliases.isEmpty || !keywords.isEmpty else { return [] }
        var terms: Set<String> = []
        terms.reserveCapacity(aliases.count + keywords.count)
        for alias in aliases {
            let normalized = LocalCatalogRanking.normalize(alias)
            if !normalized.isEmpty {
                terms.insert(normalized)
            }
        }
        for keyword in keywords {
            let normalized = LocalCatalogRanking.normalize(keyword)
            if !normalized.isEmpty {
                terms.insert(normalized)
            }
        }
        return terms
    }

    private static func writeScopeMeta(_ scope: LocalCatalogScope, in db: Database) throws {
        try setMeta(MetaKey.hostKey, value: scope.hostKey, in: db)
        try setMeta(MetaKey.memberKey, value: scope.memberKey, in: db)
        try setMeta(MetaKey.schemaVersion, value: String(scope.schemaVersion), in: db)
    }

    private static func readMetaDictionary(in db: Database) throws -> [String: String] {
        var meta: [String: String] = [:]
        let rows = try Row.fetchCursor(db, sql: "SELECT key, value FROM catalog_meta")
        while let row = try rows.next() {
            let key: String = row["key"]
            let value: String = row["value"]
            meta[key] = value
        }
        return meta
    }

    private static func setMeta(_ key: String, value: String, in db: Database) throws {
        try db.execute(
            sql: """
                INSERT INTO catalog_meta (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
            arguments: [key, value]
        )
    }

    private static func deleteMeta(_ key: String, in db: Database) throws {
        try db.execute(sql: "DELETE FROM catalog_meta WHERE key = ?", arguments: [key])
    }

    private static func encodeStringArray(_ values: [String], encoder: JSONEncoder) throws -> String {
        guard !values.isEmpty else { return "[]" }
        let data = try encoder.encode(values)
        return String(decoding: data, as: UTF8.self)
    }

    /// Fast-path decoder for flat JSON string arrays (`["a","b"]`) that avoids `JSONDecoder`
    /// allocation when strings contain no backslash escapes, falling back to `JSONDecoder`
    /// whenever an escape sequence is present.
    private nonisolated static func decodeStringArray(_ json: String) -> [String] {
        guard json != "[]", !json.isEmpty else { return [] }
        let utf8 = json.utf8
        if !utf8.contains(0x5C) {  // no backslash escape
            var items: [String] = []
            var index = utf8.startIndex
            let end = utf8.endIndex
            while index < end {
                if utf8[index] == 0x22 {  // opening '"'
                    utf8.formIndex(after: &index)
                    let start = index
                    while index < end && utf8[index] != 0x22 {
                        utf8.formIndex(after: &index)
                    }
                    if index < end {
                        items.append(String(decoding: utf8[start..<index], as: UTF8.self))
                        utf8.formIndex(after: &index)
                        continue
                    }
                }
                utf8.formIndex(after: &index)
            }
            return items
        }
        return (try? JSONDecoder().decode([String].self, from: Data(json.utf8))) ?? []
    }

    private nonisolated static func decodeItem(from row: Row) -> LocalCatalogItem {
        let kindRaw: String = row[1]
        let entityKind = CatalogSyncEntity(rawValue: kindRaw)
        return LocalCatalogItem(
            entityId: row[0],
            entityKind: entityKind,
            shortcode: row[2],
            title: row[3],
            subtitle: row[4],
            typeHint: row[5],
            aliases: decodeStringArray(row[6]),
            keywords: decodeStringArray(row[7]),
            notesPreview: row[8],
            emoji: row[9],
            coverImageKey: row[10],
            facts: decodeStringArray(row[11]),
            revision: row[12]
        )
    }

    private static func excludeFromBackup(_ url: URL) {
        var mutable = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutable.setResourceValues(values)
    }

    private static func bytesOnDisk(for fileURL: URL?) -> Int64 {
        guard let fileURL else { return 0 }
        let suffixes = ["", "-wal", "-shm", "-journal"]
        return suffixes.reduce(into: Int64(0)) { total, suffix in
            let path = fileURL.path(percentEncoded: false) + suffix
            guard
                let size = try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int64
            else { return }
            total += size
        }
    }
}
