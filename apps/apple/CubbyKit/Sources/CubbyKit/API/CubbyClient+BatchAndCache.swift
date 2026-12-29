import CubbyAPI
import Foundation

/// Per-client TTL cache and in-flight coalescer for `plot.catalog`.
///
/// Both Today's trend strip (`TodayTrendsModel`) and Health's sleep-stage chart
/// (`HealthSleepStagesModel`) consult `plot.catalog` before running `plot.query`. Sharing one
/// cache per `CubbyClient` (with 15-minute TTL and in-flight coalescing) stops overlapping launch
/// and focus refreshes from double-fetching `plot.catalog`, while `invalidate()` clears it on
/// auth or Health-access changes and host switches rebuild `CubbyClient` outright.
package actor PlotCatalogCache {
    package static let defaultTTL: Duration = .seconds(15 * 60)

    private struct Entry {
        let value: PlotCatalogOutput
        let storedAt: ContinuousClock.Instant
        let revision: Int
    }

    private let ttl: Duration
    private let now: @Sendable () -> ContinuousClock.Instant
    private var entries: [String?: Entry] = [:]
    private var inFlight: [String?: (revision: Int, task: Task<PlotCatalogOutput, any Error>)] = [:]
    private var revision = 0
    private var invalidatedAt = 0

    package init(
        ttl: Duration = defaultTTL,
        now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now }
    ) {
        self.ttl = ttl
        self.now = now
    }

    package func hasFresh(for member: String?) -> Bool {
        guard let entry = entries[member] else { return false }
        return now() - entry.storedAt < ttl
    }

    package func seed(_ output: PlotCatalogOutput, for member: String?, ifRevision expected: Int? = nil) {
        guard !Task.isCancelled else { return }
        let requestedAt = expected ?? beginRead()
        guard requestedAt > invalidatedAt, requestedAt >= (entries[member]?.revision ?? 0),
            requestedAt >= (inFlight[member]?.revision ?? 0)
        else { return }
        inFlight[member] = nil
        entries[member] = Entry(value: output, storedAt: now(), revision: requestedAt)
    }

    func beginRead() -> Int {
        revision += 1
        return revision
    }

    package func invalidate() {
        invalidatedAt = beginRead()
        entries.removeAll()
        inFlight.removeAll()
    }

    package func load(
        for member: String?,
        forceRefresh: Bool = false,
        fetch: @escaping @Sendable () async throws -> PlotCatalogOutput
    ) async throws -> PlotCatalogOutput {
        if !forceRefresh, let entry = entries[member], now() - entry.storedAt < ttl {
            return entry.value
        }
        if !forceRefresh, let active = inFlight[member] {
            return try await active.task.value
        }
        let requestedAt = beginRead()
        let task = Task { try await fetch() }
        inFlight[member] = (requestedAt, task)
        do {
            let output = try await task.value
            if inFlight[member]?.revision == requestedAt {
                seed(output, for: member, ifRevision: requestedAt)
                inFlight[member] = nil
            }
            return output
        } catch {
            if inFlight[member]?.revision == requestedAt { inFlight[member] = nil }
            throw error
        }
    }
}

extension CubbyClient {
    /// Reads `plot.catalog` through the client's shared 15-minute TTL cache with in-flight
    /// coalescing. Catalog spec requests bypass the cache. Pass `forceRefresh: true` only on
    /// an explicit user refresh.
    public func cachedPlotCatalog(
        _ input: PlotCatalogInput = .init(), forceRefresh: Bool = false
    ) async throws -> PlotCatalogOutput {
        if input.includeCatalogSpecs == true {
            return try await plotCatalog(input)
        }
        return try await plotCatalogCache.load(for: input.member, forceRefresh: forceRefresh) {
            try await self.plotCatalog(input)
        }
    }

    /// True when the shared `plot.catalog` cache holds an unexpired answer for `input`.
    public func hasFreshPlotCatalog(_ input: PlotCatalogInput = .init()) async -> Bool {
        guard input.includeCatalogSpecs != true else { return false }
        return await plotCatalogCache.hasFresh(for: input.member)
    }

    /// Seeds the shared `plot.catalog` cache from a batched read so follow-up `plot.query` callers
    /// avoid a redundant round trip.
    public func seedPlotCatalog(_ output: PlotCatalogOutput, for input: PlotCatalogInput = .init()) async {
        guard input.includeCatalogSpecs != true else { return }
        await plotCatalogCache.seed(output, for: input.member)
    }

    /// Reserves the batch read's place in the cache write order before it leaves the client.
    package nonisolated func plotCatalogRevision() async -> Int {
        await plotCatalogCache.beginRead()
    }

    package nonisolated func seedPlotCatalog(_ output: PlotCatalogOutput, ifRevision revision: Int) async {
        await plotCatalogCache.seed(output, for: nil, ifRevision: revision)
    }

    /// Clears all cached `plot.catalog` entries (call on sign-out, new sign-in, or Health connect/
    /// disconnect). Host switches replace `CubbyClient` and start with an empty cache.
    public func invalidatePlotCatalogCache() async {
        await plotCatalogCache.invalidate()
    }

    /// Sends up to `OperationHTTPClient.maxBatchSize` read queries as one `batch~` request. Each
    /// item settles independently in input order.
    public nonisolated func sendBatch(_ items: [OperationBatchItem]) async throws -> [OperationBatchOutcome] {
        try await nativeTransport.sendBatch(items)
    }

    /// Reports validated items in arrival order, even if the response later throws.
    /// Missing or malformed items appear only in the final array on a clean response.
    package nonisolated func sendBatch(
        _ items: [OperationBatchItem],
        onOutcome: @escaping @Sendable (Int, OperationBatchOutcome) async -> Void
    ) async throws -> [OperationBatchOutcome] {
        try await nativeTransport.sendBatch(items, onOutcome: onOutcome)
    }

    /// Encodes a typed input body into one `OperationBatchItem`.
    public nonisolated static func batchItem<Body: Encodable>(
        _ operationID: String, body: Body
    ) throws -> OperationBatchItem {
        OperationBatchItem(operationID: operationID, input: try JSONEncoder.cubby().encode(body))
    }

    /// Decodes one settled `OperationBatchOutcome` with the shared Cubby wire decoder.
    public nonisolated static func decodeBatchOutcome<Output: Decodable>(
        _ outcome: OperationBatchOutcome, as type: Output.Type = Output.self
    ) -> Result<Output, any Error> {
        switch outcome {
        case .success(let data):
            Result { try NativeHTTPTransport.decoder.decode(Output.self, from: data) }
        case .failure(let error):
            .failure(error)
        }
    }
}
