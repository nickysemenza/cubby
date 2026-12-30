import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// Row counts from `dashboard.counts`, loaded once per host and shared across the app shell
/// (Browse, Today, macOS sidebar). `nil` while loading or on failure, so a Browse row shows
/// nothing on the right rather than a stale or fabricated number.
@Observable
package final class BrowseCountsModel {
    package private(set) var counts: EntityCounts?
    private var requestedHost: String?
    @ObservationIgnored private var inFlight: (host: String, task: Task<Void, Never>)?
    @ObservationIgnored package private(set) var generation = 0

    package init() {}

    /// True when no load has completed or started for `host`.
    package func needsLoad(for host: String) -> Bool {
        requestedHost != host
    }

    package func load(client: CubbyClient, host: String, force: Bool = false) async {
        if !force {
            if let active = inFlight, active.host == host {
                await active.task.value
                return
            }
            if requestedHost == host { return }
        }
        inFlight?.task.cancel()
        generation += 1
        let current = generation
        if requestedHost != host { counts = nil }
        requestedHost = host
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { if generation == current { inFlight = nil } }
            do {
                let loaded = try await client.entityCounts()
                try Task.checkCancellation()
                guard generation == current, requestedHost == host else { return }
                counts = loaded
            } catch {
                guard generation == current, requestedHost == host else { return }
                requestedHost = nil
                counts = nil
                if !error.isCancellation { Diagnostics.report(error, context: "browse.counts") }
            }
        }
        inFlight = (host, task)
        await task.value
    }

    /// Applies a `dashboard.counts` outcome fetched inside a batched launch read.
    package func apply(_ result: Result<EntityCounts, any Error>, host: String) {
        if case .failure(let error) = result, error.isCancellation { return }
        inFlight?.task.cancel()
        inFlight = nil
        generation += 1
        switch result {
        case .success(let loaded):
            requestedHost = host
            counts = loaded
        case .failure(let error):
            requestedHost = nil
            counts = nil
            Diagnostics.report(error, context: "browse.counts")
        }
    }

    /// Drops cached counts on sign-out so a later session starts clean.
    package func reset() {
        inFlight?.task.cancel()
        inFlight = nil
        generation += 1
        requestedHost = nil
        counts = nil
    }

    package func count(for key: EntityKey) -> Int? {
        counts?.count(for: key)
    }
}
