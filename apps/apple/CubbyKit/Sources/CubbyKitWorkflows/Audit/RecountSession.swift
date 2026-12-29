import CubbyAPI
import CubbyKitCore
import Foundation
import Observation

/// The state behind a walk-the-shelf recount: a pass over every stocked bin under a scope, one
/// bin at a time, each committed as one `reconcileSession` call.
///
/// Tenets, in order of how much they cost to get wrong:
/// - Nothing auto-decrements. A row you did not touch commits as `verify`; Done says so first.
/// - Skip writes nothing.
/// - The snapshot guard is the only concurrency control: every commit sends the server's opaque
///   location snapshot token back; a stale answer refetches the bin and keeps what you staged, and a second
///   consecutive stale stops retrying and asks you to reload.
/// - An expected product scanned in its bin is matched locally, with no request; stock it also
///   holds elsewhere came with the bin's rows. Only an unexpected code goes to the server,
///   through the same `ScanDrain` the sweep uses.
@MainActor
@Observable
public final class RecountSession {
    public enum Phase: Sendable, Hashable {
        case choosingScope, loading, bin, complete, failed(String)
    }

    public enum StaleState: Sendable, Hashable {
        /// The bin changed underneath the commit; rows were refetched and staged decisions kept.
        case refetched
        /// Two commits in a row were stale; the walk stops until `reload()`.
        case needsReload
    }

    public struct RowState: Sendable, Hashable, Identifiable {
        public var id: InventoryEntryCode { row.id }
        public var row: RecountRow
        public var resolution: RecountResolution?
        public var isDuplicate: Bool
    }

    /// What the Live Activity (later) and the header show.
    public struct Progress: Sendable, Hashable {
        public let binIndex: Int
        public let binTotal: Int
        public let binName: String
        public let remainingInBin: Int
        public let verified: Int
        public let changed: Int
    }

    enum Event: Sendable {
        case scanned(ScanAtLocationOut)
        case failed(String)
    }

    public static let recentLimit = ScanSession.recentLimit

    public private(set) var phase: Phase = .choosingScope
    public private(set) var tree: LocationTree?
    public private(set) var scope: LocationTreeNode?
    public private(set) var bins: [LocationTreeNode] = []
    public private(set) var binIndex = 0
    public private(set) var rows: [RowState] = []
    private var strayQueue = StrayQueue()
    public var strays: [ScanSession.QueuedStray] { strayQueue.items }
    public private(set) var adoptions: [AdoptableBin] = []
    public private(set) var chips: [ScanSession.Chip] = []
    public private(set) var completed: Set<LocationCode> = []
    public private(set) var skipped: Set<LocationCode> = []
    public private(set) var summary = RecountSummary()
    public private(set) var stale: StaleState?
    public private(set) var busy = false
    public private(set) var lastError: String?
    public var onProgress: (@MainActor (Progress) -> Void)?

    public var pendingCount: Int { drain.pendingCount }
    public var currentBin: LocationTreeNode? {
        phase == .bin && bins.indices.contains(binIndex) ? bins[binIndex] : nil
    }
    public var unresolvedCount: Int { rows.filter { $0.resolution == nil }.count }
    public var progress: Progress {
        Progress(
            binIndex: bins.isEmpty ? 0 : binIndex + 1,
            binTotal: bins.count,
            binName: currentBin?.name ?? "",
            remainingInBin: unresolvedCount,
            verified: summary.verified,
            changed: summary.changed
        )
    }

    private let service: any RecountService
    /// Read at each save, because the account a recount belongs to can be named after it starts.
    private let persistenceNamespace: @MainActor () -> String?
    let drain: ScanDrain<Event>
    private var duplicates: Set<ProductCode> = []
    /// Why duplicate products could not be read; rows then carry no duplicate badge.
    public private(set) var duplicatesError: String?
    private var snapshotToken: String?
    /// Stock the bin's products also hold at other locations, read with the rows.
    private var elsewhere: [ProductCode: [ScanStrayOut]] = [:]
    private var consecutiveStale = 0
    private var unknownLocation: LocationCode?
    private var lastLocalMatch: (raw: String, at: Date)?
    private var restoredStaging: [String: SavedDecision] = [:]

    // One refetch loop at a time. A request while a fetch is in flight sets `refetchWanted` and
    // the loop runs once more; staged decisions are snapshotted only after each fetch lands, so
    // a `.verify` set meanwhile is never overwritten by an older fetch's view of the rows.
    private var refetchTask: Task<Void, Never>?
    private var refetchWanted = false
    private var dropResolutionsOnRefetch = false
    /// Products the server just added to or confirmed in this bin, verified on the next apply.
    private var pendingVerify: Set<ProductCode> = []

    public init(
        service: any RecountService,
        persistenceNamespace: @escaping @MainActor () -> String? = { nil }
    ) {
        self.service = service
        self.persistenceNamespace = persistenceNamespace
        drain = ScanDrain(debounceInterval: ScanSession.debounceInterval) { read in
            await Self.perform(read, service: service)
        }
        drain.onSettle = { [weak self] token, event in self?.settle(token, event) }
    }

    // MARK: Scope and pass

    public func loadTree() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        phase = .loading
        do {
            tree = try await service.locationTree()
            do {
                duplicates = try await service.duplicateProductIDs()
                duplicatesError = nil
            } catch {
                duplicates = []
                duplicatesError = error.userMessage
            }
            phase = .choosingScope
        } catch {
            phase = .failed(error.userMessage)
        }
    }

    public func start(scope id: LocationCode) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        guard let tree, let node = tree[id] else {
            phase = .failed("\(id.rawValue) is not in the location tree.")
            return
        }
        scope = node
        bins = tree.auditableBins(under: id)
        completed = []
        skipped = []
        summary = RecountSummary()
        binIndex = 0
        guard !bins.isEmpty else {
            phase = .complete
            return
        }
        phase = .bin
        await loadBin()
        saveProgress()
    }

    /// Resumes from local decisions against a fresh tree and bin snapshot. Snapshot tokens are
    /// deliberately never persisted: a newly fetched token guards the eventual commit.
    @discardableResult
    public func resumePending(scope requestedScope: LocationCode? = nil) async -> Bool {
        guard !busy, let tree else { return false }
        busy = true
        defer { busy = false }
        let pending = progressRecords()
        let candidate =
            requestedScope.flatMap { pending[$0.rawValue] }
            ?? (requestedScope == nil ? pending.values.max(by: { $0.updatedAt < $1.updatedAt }) : nil)
        guard let candidate, let node = tree[LocationCode(candidate.scope)] else { return false }
        scope = node
        bins = candidate.binIDs.compactMap { tree[LocationCode($0)] }
        completed = Set(candidate.completed.map { LocationCode($0) })
        skipped = Set(candidate.skipped.map { LocationCode($0) })
        summary = candidate.summary
        guard !bins.isEmpty else { return false }
        let activeID =
            candidate.binIDs.indices.contains(candidate.binIndex)
            ? candidate.binIDs[candidate.binIndex] : nil
        binIndex = bins.firstIndex(where: { $0.id.rawValue == activeID }) ?? 0
        if bins.allSatisfy({ completed.contains($0.id) || skipped.contains($0.id) }) {
            phase = .complete
            return true
        }
        if completed.contains(bins[binIndex].id) || skipped.contains(bins[binIndex].id) {
            guard
                let next = bins.indices.first(where: {
                    !completed.contains(bins[$0].id) && !skipped.contains(bins[$0].id)
                })
            else { return false }
            binIndex = next
        }
        phase = .bin
        let staging = bins[binIndex].id.rawValue == activeID ? candidate.staged : [:]
        await loadBin(restoring: staging)
        saveProgress()
        return true
    }

    /// Walks only the bins that were skipped, in their original order.
    public func revisitSkipped() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        bins = bins.filter { skipped.contains($0.id) }
        skipped = []
        summary.binsSkipped = 0
        binIndex = 0
        guard !bins.isEmpty else {
            phase = .complete
            return
        }
        phase = .bin
        await loadBin()
        saveProgress()
    }

    public func restart() {
        guard !busy else { return }
        clearProgress()
        phase = tree == nil ? .loading : .choosingScope
        scope = nil
        bins = []
        rows = []
        drain.anchor = nil
        clearBinState()
    }

    // MARK: Scanning

    /// Accepts a raw scanner or keyboard value at the current bin.
    public func submit(_ raw: String, at date: Date = .now) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let bin = currentBin, !trimmed.isEmpty, !busy else { return }

        if let label = CubbyLabel(trimmed), label.key == .location, let tree {
            switch BinPlan.plan(scanned: LocationCode(label.code), anchor: bin.id, in: tree) {
            case .confirm:
                push(Self.chip(label: tree[LocationCode(label.code)]?.name ?? label.code, status: .confirmed))
            case .adopt(let adoptable):
                if !adoptions.contains(where: { $0.id == adoptable.id }) { adoptions.append(adoptable) }
                push(Self.chip(label: adoptable.name, status: .added))
            case .refuse(_, let message):
                push(Self.chip(label: trimmed, status: .failed(message)))
            }
            return
        }

        if let index = rowIndex(matchingScanned: trimmed) {
            if let last = lastLocalMatch, last.raw == trimmed,
                date.timeIntervalSince(last.at) < ScanSession.debounceInterval
            {
                return
            }
            lastLocalMatch = (trimmed, date)
            if rows[index].resolution == nil { rows[index].resolution = .verify }
            saveProgress()
            let product = rows[index].row.product
            strayQueue.queue(product.id, name: product.name, rows: elsewhere[product.id] ?? [])
            push(Self.chip(label: product.name, status: .confirmed))
            report()
            return
        }

        guard let token = drain.submit(trimmed, at: date) else { return }
        push(ScanSession.Chip(id: token, label: trimmed, status: .pending))
    }

    // MARK: Staging

    public func stage(_ resolution: RecountResolution, for id: InventoryEntryCode) {
        guard !busy, let index = rows.firstIndex(where: { $0.id == id }) else { return }
        storeResolution(resolution, at: index)
    }

    private func storeResolution(_ resolution: RecountResolution?, at index: Int) {
        rows[index].resolution = resolution
        saveProgress()
        report()
    }

    public func clearResolution(for id: InventoryEntryCode) {
        guard !busy, let index = rows.firstIndex(where: { $0.id == id }) else { return }
        storeResolution(nil, at: index)
    }

    /// Stages a relocation to the global Unknown bin, creating it on first use.
    public func relocateToUnknown(_ id: InventoryEntryCode) async {
        guard !busy, currentBin != nil, rows.contains(where: { $0.id == id }) else { return }
        busy = true
        defer { busy = false }
        do {
            if unknownLocation == nil { unknownLocation = try await service.ensureGlobalUnknown() }
            if let unknownLocation, let index = rows.firstIndex(where: { $0.id == id }) {
                storeResolution(.relocate(unknownLocation, name: "Unknown"), at: index)
            }
        } catch {
            lastError = error.userMessage
        }
    }

    public func dismissAdoption(_ id: LocationCode) {
        guard !busy else { return }
        adoptions.removeAll { $0.id == id }
    }

    public func dismissStray(_ productID: ProductCode) {
        guard !busy else { return }
        strayQueue.dismiss(productID)
    }

    /// Moves every queued stray into the current bin, then refetches the bin: the moved rows
    /// are now expected here, and the snapshot has moved with them.
    public func resolveStrays() async throws -> ResolveScanStraysOut? {
        guard let bin = currentBin, !busy, !strays.isEmpty else { return nil }
        let moving = strays
        busy = true
        defer { busy = false }
        await idle()
        try Task.checkCancellation()
        let resolution = try await service.resolveStrays(to: bin.id, moves: StrayQueue.moves(for: moving))
        guard currentBin?.id == bin.id else { return resolution }
        strayQueue.remove(moving)
        snapshotToken = nil
        // Out of date until the refetch lands; a rescan meanwhile must not offer the same move.
        for stray in moving { elsewhere[stray.productID] = nil }
        await refetchRows(keepingResolutions: true)
        return resolution
    }

    // MARK: Committing

    /// Commits the bin: untouched rows verify, every staged decision applies, then queued bins
    /// are adopted. Advances on success; a stale snapshot refetches instead.
    public func commitBin() async {
        guard let bin = currentBin, !busy else { return }
        busy = true
        defer { busy = false }
        lastError = nil
        await idle()
        guard !Task.isCancelled else { return }

        guard let token = snapshotToken else {
            lastError = "This bin needs a fresh inventory snapshot before it can be counted."
            return
        }
        let resolutions = rows.map { ($0.id, $0.resolution ?? RecountResolution.verify) }
        let body = ReconcileSessionPayload(
            locationId: bin.id,
            expectedInventoryEntryIds: rows.map(\.id),
            snapshotToken: token,
            resolutions: resolutions.map { $0.1.resolution(for: $0.0) }
        )
        do {
            _ = try await service.reconcile(body)
        } catch let error as CubbyAPIError where error.isStaleInventory {
            snapshotToken = nil
            consecutiveStale += 1
            if consecutiveStale >= 2 {
                stale = .needsReload
            } else {
                await refetchRows(keepingResolutions: true)
                stale = snapshotToken == nil ? .needsReload : .refetched
            }
            return
        } catch {
            lastError = error.userMessage
            return
        }

        consecutiveStale = 0
        stale = nil
        summary.tally(resolutions.map(\.1))
        var adoptionWarning: String?
        if !adoptions.isEmpty {
            // Adoption is a second write after the reconcile; it is not atomic with it. A
            // failure here leaves the count committed and the bins where they were, and says so.
            do {
                summary.adopted += try await service.adopt(adoptions.map(\.id), into: bin.id)
            } catch {
                adoptionWarning = "Counted, but the bins were not adopted: \(error.userMessage)"
            }
        }
        completed.insert(bin.id)
        summary.binsDone += 1
        saveProgress()
        await advance()
        if let adoptionWarning {
            lastError = [adoptionWarning, lastError].compactMap { $0 }.joined(separator: "\n")
        }
    }

    public func skipBin() async {
        guard let bin = currentBin, !busy, restoredStaging.isEmpty else { return }
        busy = true
        defer { busy = false }
        skipped.insert(bin.id)
        summary.binsSkipped += 1
        saveProgress()
        await advance()
    }

    /// After `.needsReload`: a fresh read of the bin, dropping staged decisions.
    public func reload() async {
        guard !busy, currentBin != nil else { return }
        busy = true
        defer { busy = false }
        consecutiveStale = 0
        stale = nil
        await refetchRows(keepingResolutions: false)
    }

    // MARK: Internals

    private func loadBin(restoring staging: [String: SavedDecision] = [:]) async {
        guard let bin = currentBin else { return }
        drain.anchor = bin.id
        clearBinState()
        restoredStaging = staging
        await refetchRows(keepingResolutions: false)
    }

    /// Returns once every submitted scan has settled and the refetches they asked for have landed.
    func idle() async {
        repeat {
            await drain.idle()
            if let refetchTask { await refetchTask.waitUnlessCancelled() }
        } while !Task.isCancelled && (drain.pendingCount > 0 || refetchTask != nil)
    }

    private func refetchRows(keepingResolutions: Bool) async {
        await requestRefetch(keepingResolutions: keepingResolutions).value
    }

    /// Asks for a fresh read of the current bin, coalescing into the running loop if there is
    /// one. Returns the task that will finish every refetch requested so far.
    @discardableResult
    private func requestRefetch(keepingResolutions: Bool) -> Task<Void, Never> {
        if !keepingResolutions {
            dropResolutionsOnRefetch = true
            snapshotToken = nil
        }
        if let refetchTask {
            refetchWanted = true
            return refetchTask
        }
        let task = Task { await runRefetchLoop() }
        refetchTask = task
        return task
    }

    private func runRefetchLoop() async {
        defer { refetchTask = nil }
        repeat {
            refetchWanted = false
            let keep = !dropResolutionsOnRefetch
            dropResolutionsOnRefetch = false
            await fetchAndApplyRows(keepingResolutions: keep)
        } while refetchWanted
    }

    private func fetchAndApplyRows(keepingResolutions: Bool) async {
        guard let bin = currentBin else { return }
        if !keepingResolutions { pendingVerify = [] }
        do {
            let fresh = try await service.stockSnapshot(at: bin.id)
            guard currentBin?.id == bin.id else { return }
            // Snapshot after the await: anything staged while the fetch was in flight is kept.
            var staged: [InventoryEntryCode: RecountResolution] = [:]
            if keepingResolutions {
                for state in rows { staged[state.id] = state.resolution }
            }
            let restoresDraft = !restoredStaging.isEmpty
            if let tree {
                for (id, decision) in restoredStaging {
                    staged[InventoryEntryCode(id)] = decision.resolution(tree: tree)
                }
            }
            rows = fresh.rows.map { row in
                RowState(
                    row: row,
                    resolution: staged[row.id] ?? (pendingVerify.contains(row.product.id) ? .verify : nil),
                    isDuplicate: duplicates.contains(row.product.id))
            }
            snapshotToken = fresh.token
            elsewhere = fresh.elsewhere
            pendingVerify.subtract(fresh.rows.map(\.product.id))
            restoredStaging = [:]
            if restoresDraft { saveProgress() }
            report()
        } catch {
            lastError = error.userMessage
        }
    }

    private func advance() async {
        drain.anchor = nil
        clearBinState()
        rows = []
        let next = bins.indices.first { index in
            index > binIndex && !completed.contains(bins[index].id) && !skipped.contains(bins[index].id)
        }
        guard let next else {
            phase = .complete
            if skipped.isEmpty { clearProgress() } else { saveProgress() }
            report()
            return
        }
        binIndex = next
        await loadBin()
        saveProgress()
    }

    private func clearBinState() {
        chips = []
        strayQueue = StrayQueue()
        elsewhere = [:]
        adoptions = []
        stale = nil
        consecutiveStale = 0
        lastLocalMatch = nil
        lastError = nil
        pendingVerify = []
        restoredStaging = [:]
        snapshotToken = nil
    }

    func row(matchingScanned raw: String) -> RowState? {
        rowIndex(matchingScanned: raw).map { rows[$0] }
    }

    /// An expected row for a raw read, offline: a product label by id, a barcode or ISBN by the
    /// GTIN-14 it is stored as. Anything else is not in the bin as far as the device can tell.
    private func rowIndex(matchingScanned raw: String) -> Int? {
        if let label = CubbyLabel(raw) {
            guard label.key == .product else { return nil }
            return rows.firstIndex { $0.row.product.id.rawValue == label.code }
        }
        guard let gtin = ScanCodes.gtin14(raw) else { return nil }
        return rows.firstIndex { $0.row.product.barcodes.contains(gtin) }
    }

    private static func perform(_ read: ScanRead, service: any RecountService) async -> Event {
        do {
            return .scanned(try await service.scan(raw: read.raw, at: read.anchor))
        } catch {
            return .failed(error.userMessage)
        }
    }

    private func settle(_ token: UUID, _ event: Event) {
        switch event {
        case .failed(let message):
            patch(token) { $0.status = .failed(message) }
            lastError = message
        case .scanned(let result):
            let status = result.chipStatus
            if case .failed(let message) = status {
                patch(token) { $0.status = .failed(message) }
                lastError = message
                return
            }
            patch(token) {
                $0.label = result.product.name
                $0.status = status
            }
            strayQueue.queue(result)
            switch result.outcome {
            case .added, .confirmed:
                // The server wrote to this bin (a new row, or a verified stamp), so the expected
                // set and its snapshot moved. Refetch so the commit matches what is there now.
                if case .added = result.outcome { summary.added += 1 }
                snapshotToken = nil
                pendingVerify.insert(result.product.id)
                requestRefetch(keepingResolutions: true)
            case .queued, .unrecognized: break
            }
        }
    }

    private func push(_ chip: ScanSession.Chip) {
        chips = Array(([chip] + chips).prefix(Self.recentLimit))
    }

    private func patch(_ id: UUID, _ change: (inout ScanSession.Chip) -> Void) {
        guard let index = chips.firstIndex(where: { $0.id == id }) else { return }
        change(&chips[index])
    }

    private struct SavedDecision: Codable {
        enum Kind: String, Codable { case verify, adjust, remove, relocate }
        let kind: Kind
        var value: Double? = nil
        var unit: String? = nil
        var upperValue: Double? = nil
        var target: String? = nil
        var targetName: String? = nil

        init(_ resolution: RecountResolution) {
            switch resolution {
            case .verify: kind = .verify
            case .remove: kind = .remove
            case .adjust(let amount):
                kind = .adjust
                value = amount.value
                unit = amount.unit
                upperValue = amount.upperValue
            case .relocate(let location, let name):
                kind = .relocate
                target = location.rawValue
                targetName = name
            }
        }

        func resolution(tree: LocationTree) -> RecountResolution? {
            switch kind {
            case .verify: .verify
            case .remove: .remove
            case .adjust:
                if let value, let unit, value > 0 {
                    .adjust(Amount(value: value, unit: unit, upperValue: upperValue))
                } else {
                    nil
                }
            case .relocate:
                if let target, let node = tree[LocationCode(target)] {
                    .relocate(node.id, name: node.name)
                } else {
                    nil
                }
            }
        }
    }

    private struct SavedProgress: Codable {
        let scope: String
        let binIDs: [String]
        let binIndex: Int
        let completed: [String]
        let skipped: [String]
        let summary: RecountSummary
        let staged: [String: SavedDecision]
        let updatedAt: Date
    }

    private var progressKey: String? {
        persistenceNamespace().map { Self.progressKeyPrefix + $0 }
    }

    public static let progressKeyPrefix = "cubby.recount.v1."

    /// Moves saved walks to another key. A scope saved under both keeps the newer walk.
    public static func moveProgress(from key: String, to target: String, in defaults: UserDefaults) {
        guard key != target, defaults.object(forKey: key) != nil else { return }
        let merged = records(target, in: defaults).merging(records(key, in: defaults)) {
            $0.updatedAt >= $1.updatedAt ? $0 : $1
        }
        guard let data = try? JSONEncoder().encode(merged) else { return }
        defaults.set(data, forKey: target)
        defaults.removeObject(forKey: key)
    }

    private static func records(_ key: String, in defaults: UserDefaults) -> [String: SavedProgress] {
        guard let data = defaults.data(forKey: key) else { return [:] }
        return (try? JSONDecoder().decode([String: SavedProgress].self, from: data)) ?? [:]
    }

    private func progressRecords() -> [String: SavedProgress] {
        progressKey.map { Self.records($0, in: .standard) } ?? [:]
    }

    private func saveProgress() {
        guard let progressKey, let scope, restoredStaging.isEmpty else { return }
        var records = progressRecords()
        records[scope.id.rawValue] = SavedProgress(
            scope: scope.id.rawValue,
            binIDs: bins.map(\.id.rawValue),
            binIndex: binIndex,
            completed: completed.map(\.rawValue),
            skipped: skipped.map(\.rawValue),
            summary: summary,
            staged: Dictionary(
                uniqueKeysWithValues: rows.compactMap { state in
                    state.resolution.map { (state.id.rawValue, SavedDecision($0)) }
                }),
            updatedAt: .now)
        if let data = try? JSONEncoder().encode(records) {
            UserDefaults.standard.set(data, forKey: progressKey)
        }
    }

    private func clearProgress() {
        guard let progressKey, let scope else { return }
        var records = progressRecords()
        records.removeValue(forKey: scope.id.rawValue)
        if let data = try? JSONEncoder().encode(records) {
            UserDefaults.standard.set(data, forKey: progressKey)
        }
    }

    private static func chip(label: String, status: ScanSession.ChipStatus) -> ScanSession.Chip {
        ScanSession.Chip(id: UUID(), label: label, status: status)
    }

    private func report() {
        onProgress?(progress)
    }
}
