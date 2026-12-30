import CubbyAPI
import CubbyKitCore
import Foundation
import Observation

/// The server calls a sweep needs. `CubbyClient` conforms; tests stub it.
public protocol ScanService: Sendable {
    /// The raw scanner or keyboard value, resolved by the server (`{kind: "scan"}`).
    func scan(raw: String, at location: LocationCode) async throws -> ScanAtLocationOut
    func resolveStrays(to target: LocationCode, moves: [StrayMove]) async throws -> ResolveScanStraysOut
}

extension CubbyClient: ScanService {}

/// A scan plus the location it was read at. This is the value that crosses from the camera
/// delegate into the session; it is deliberately the only thing that does.
public struct ScanRead: Sendable, Hashable, Identifiable {
    public let id: UUID
    public let raw: String
    public let anchor: LocationCode
    public let at: Date

    public init(id: UUID = UUID(), raw: String, anchor: LocationCode, at: Date = .now) {
        self.id = id
        self.raw = raw
        self.anchor = anchor
        self.at = at
    }
}

/// The state behind a location sweep: chips, tally, and the strays it turns up, over a
/// `ScanDrain` that provides the serialization and location anchoring `useLocationSweep.ts`
/// relies on. A stray queued against one shelf must never commit against the next.
@MainActor
@Observable
public final class ScanSession {
    /// How many recently-scanned chips the viewfinder shows (newest first).
    public static let recentLimit = 5
    /// A repeat of the last accepted raw value inside this window is a re-read, not a new scan.
    public static let debounceInterval: TimeInterval = 1.5

    public enum ChipStatus: Sendable, Hashable {
        case pending, added, confirmed, queued, failed(String)
    }

    public struct Chip: Sendable, Hashable, Identifiable {
        public let id: UUID
        public var label: String
        public var status: ChipStatus
    }

    /// The last outcome for one code plus how many times it landed.
    public struct Seen: Sendable, Hashable {
        public var label: String
        public var status: ChipStatus
        public var count: Int
    }

    /// One product that turned up elsewhere during the sweep.
    public struct QueuedStray: Sendable, Hashable, Identifiable {
        public var id: ProductCode { productID }
        public let productID: ProductCode
        public let productName: String
        public let rows: [ScanStrayOut]
    }

    public struct Tally: Sendable, Hashable {
        public var added = 0
        /// Seen where it was expected. Counted apart from `added` because nothing was written.
        public var confirmed = 0
    }

    /// What one read turned into, before the anchor gate.
    enum Event: Sendable {
        case scanned(ScanAtLocationOut)
        case failed(String)
    }

    public private(set) var chips: [Chip] = []
    /// Everything this sweep has learned per code, keyed by `key(forScanned:)`, so the camera
    /// overlay can label a barcode it has already seen without another request.
    public private(set) var scanned: [String: Seen] = [:]
    private var scansByToken: [UUID: (raw: String, key: String)] = [:]
    private var strayQueue = StrayQueue()
    public var strays: [QueuedStray] { strayQueue.items }
    public private(set) var tally = Tally()
    public private(set) var lastError: String?
    public var pendingCount: Int { drain.pendingCount }

    public var location: LocationCode? {
        didSet {
            if location != oldValue {
                locationDefaults?.set(location?.rawValue, forKey: Self.locationKey)
                drain.anchor = location
                clearSession()
            }
        }
    }

    private let service: any ScanService
    private let drain: ScanDrain<Event>
    private let locationDefaults: UserDefaults?
    private static let locationKey = "capture.lastLocation"

    public init(
        service: any ScanService, location: LocationCode? = nil, locationDefaults: UserDefaults? = nil
    ) {
        self.service = service
        self.location = location
        self.locationDefaults = locationDefaults
        drain = ScanDrain(anchor: location, debounceInterval: Self.debounceInterval) { read in
            await Self.perform(read, service: service)
        }
        drain.onSettle = { [weak self] token, event in self?.settle(token, event) }
    }

    /// Restore only after a successful location load. A deleted location is no longer a scan
    /// target; failed loads leave the preference intact for the next attempt.
    public func restoreLocation(ifAvailable isAvailable: (LocationCode) -> Bool) {
        let saved = locationDefaults?.string(forKey: Self.locationKey).map { LocationCode($0) }
        guard let candidate = location ?? saved else { return }
        if isAvailable(candidate) {
            location = candidate
        } else {
            location = nil
            locationDefaults?.removeObject(forKey: Self.locationKey)
        }
    }

    /// Accepts a raw scanner or keyboard value. Returns `false` when it was a debounced repeat.
    @discardableResult
    public func submit(_ raw: String, at date: Date = .now) -> Bool {
        guard let token = drain.submit(raw, at: date) else { return false }
        let chip = Chip(id: token, label: raw, status: .pending)
        chips = Array(([chip] + chips).prefix(Self.recentLimit))
        let key = ScanCodes.key(forScanned: raw)
        scansByToken[token] = (raw, key)
        scanned[key, default: Seen(label: raw, status: .pending, count: 0)].status = .pending
        return true
    }

    /// Returns once every submitted read has settled or been discarded.
    func idle() async { await drain.idle() }

    public func reset() {
        drain.reset()
        clearSession()
    }

    private func clearSession() {
        chips.removeAll()
        scanned.removeAll()
        scansByToken.removeAll()
        strayQueue = StrayQueue()
        tally = Tally()
        lastError = nil
    }

    public func dismissStray(_ productID: ProductCode) {
        strayQueue.dismiss(productID)
    }

    /// Commits every queued stray into the current location.
    public func resolveStrays() async throws -> ResolveScanStraysOut? {
        guard let location, !strays.isEmpty else { return nil }
        let moving = strays
        let resolution = try await service.resolveStrays(
            to: location, moves: StrayQueue.moves(for: moving))
        if self.location == location { strayQueue.remove(moving) }
        return resolution
    }

    /// Scans one read. Static so the drain's work closure captures the service, not the session.
    private static func perform(_ read: ScanRead, service: any ScanService) async -> Event {
        do {
            return .scanned(try await service.scan(raw: read.raw, at: read.anchor))
        } catch let error as CubbyAPIError {
            return .failed(error.detail?.message ?? "HTTP \(error.status)")
        } catch {
            return .failed(String(describing: error))
        }
    }

    private func settle(_ chipID: UUID, _ event: Event) {
        switch event {
        case .scanned(let result): apply(result, to: chipID)
        case .failed(let message): fail(chipID, message)
        }
    }

    private func fail(_ chipID: UUID, _ message: String) {
        patch(chipID) { $0.status = .failed(message) }
        note(chipID) { $0.status = .failed(message) }
        lastError = message
    }

    private func apply(_ result: ScanAtLocationOut, to chipID: UUID) {
        let status = result.chipStatus
        if case .failed(let message) = status {
            fail(chipID, message)
            return
        }
        patch(chipID) {
            $0.label = result.product.name
            $0.status = status
        }
        note(chipID) {
            $0.label = result.product.name
            $0.count += 1
            $0.status = status
        }
        switch result.outcome {
        case .added: tally.added += 1
        case .confirmed: tally.confirmed += 1
        case .queued, .unrecognized: break
        }
        strayQueue.queue(result)
    }

    private func note(_ chipID: UUID, _ change: (inout Seen) -> Void) {
        guard let scan = scansByToken.removeValue(forKey: chipID) else { return }
        change(&scanned[scan.key, default: Seen(label: scan.raw, status: .pending, count: 0)])
    }

    private func patch(_ chipID: UUID, _ change: (inout Chip) -> Void) {
        guard let index = chips.firstIndex(where: { $0.id == chipID }) else { return }
        change(&chips[index])
    }
}
