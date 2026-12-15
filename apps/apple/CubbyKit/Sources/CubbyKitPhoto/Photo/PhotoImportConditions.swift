import CubbyKitCore
import Foundation
import Network
import Synchronization

/// A notification-driven gate: elapsed time never overrides Wi-Fi, power, or thermal policy.
/// The monitor and observer callbacks touch only the mutex-protected state.
public final class PhotoImportConditions: @unchecked Sendable {
    public static let shared = PhotoImportConditions()
    private struct State {
        var wifi = false
        var subscribers: [UUID: AsyncStream<Void>.Continuation] = [:]
    }
    private let state = Mutex(State())
    private let monitor = NWPathMonitor()
    private var observers: [NSObjectProtocol] = []

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            self.state.withLock {
                $0.wifi =
                    path.status == .satisfied
                    && (path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet))
                    && !path.isExpensive && !path.isConstrained
            }
            self.changed()
        }
        monitor.start(queue: DispatchQueue(label: "cubby.photo-import.conditions"))
        for name in [
            Notification.Name.NSProcessInfoPowerStateDidChange, ProcessInfo.thermalStateDidChangeNotification,
        ] {
            observers.append(
                NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) {
                    [weak self] _ in self?.changed()
                })
        }
    }

    /// How much of the device policy a transfer must respect. A member waiting on a handful of
    /// photos (the review sheet, a small batch) may use cellular; a large background run waits for
    /// unmetered Wi-Fi, power and a cool device.
    public enum Policy: Sendable, Hashable {
        case interactive
        case background

        /// Interactive staging covers at most this many photos; larger runs are background work.
        public static let maximumInteractiveItems = 25

        public static func forBatch(count: Int) -> Self {
            count <= maximumInteractiveItems ? .interactive : .background
        }

        public var allowsCellular: Bool { self == .interactive }
    }

    public var waitingReason: String? { waitingReason(for: .background) }

    public func waitingReason(for policy: Policy) -> String? {
        Self.waitingReason(
            policy: policy, unmetered: state.withLock { $0.wifi },
            lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled,
            thermal: ProcessInfo.processInfo.thermalState)
    }

    /// Pure policy, testable without a network monitor. Interactive work only waits out a
    /// critically hot device; background work also waits for unmetered networking and power.
    static func waitingReason(
        policy: Policy, unmetered: Bool, lowPower: Bool, thermal: ProcessInfo.ThermalState
    ) -> String? {
        switch policy {
        case .interactive:
            if thermal == .critical { return "Waiting for this device to cool down" }
            return nil
        case .background:
            if !unmetered { return "Waiting for unmetered Wi-Fi or Ethernet" }
            if lowPower { return "Waiting for Low Power Mode to turn off" }
            if thermal.rawValue >= ProcessInfo.ThermalState.serious.rawValue {
                return "Waiting for this device to cool down"
            }
            return nil
        }
    }

    private func changed() {
        for subscriber in state.withLock({ Array($0.subscribers.values) }) { subscriber.yield(()) }
    }

    public typealias Wait = @Sendable (@escaping @Sendable (String?) async -> Void) async throws -> Void

    public func wait(
        policy: Policy = .background, report: (@Sendable (String?) async -> Void)? = nil
    ) async throws {
        let id = UUID()
        let (events, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        state.withLock { $0.subscribers[id] = continuation }
        defer {
            _ = state.withLock { $0.subscribers.removeValue(forKey: id) }
            continuation.finish()
        }
        continuation.yield(())
        for await _ in events {
            try Task.checkCancellation()
            let reason = waitingReason(for: policy)
            await report?(reason)
            if reason == nil { return }
        }
        try Task.checkCancellation()
    }
}
