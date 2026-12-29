import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Observation
import SwiftUI

/// Completion state for one independently loaded Today section.
package enum TodaySectionState<Value> {
    case loading
    case loaded(Value)
    case failed(String)
}

/// One section's read. A refresh keeps the last good value on screen: a failure shows beside it,
/// and a newer refresh supersedes a slower earlier one.
@Observable
package final class RetainedLoad<Value> {
    package private(set) var state: TodaySectionState<Value> = .loading
    package private(set) var isLoading = false
    /// Why the last refresh failed while an earlier value stays up.
    package private(set) var refreshError: String?

    private let context: String
    @ObservationIgnored package private(set) var generation = 0
    private var request: Task<Bool, Never>?

    /// `context` names the read in diagnostics.
    package init(context: String) { self.context = context }

    package var value: Value? {
        if case .loaded(let value) = state { return value }
        return nil
    }

    /// The message to show, whether or not an earlier value is still up.
    package var failure: String? {
        if case .failed(let message) = state { return message }
        return refreshError
    }

    /// Drops the value: the next read is for another day, person or account.
    package func reset() {
        supersede()
        state = .loading
        isLoading = false
        refreshError = nil
    }

    /// `fetch` is cancelled when superseded, so it may publish side results after
    /// `Task.checkCancellation()`. Returns whether this call's value is the one now shown.
    @discardableResult
    package func refresh(_ fetch: @escaping () async throws -> Value) async -> Bool {
        supersede()
        let current = generation
        isLoading = true
        refreshError = nil
        let request = Task {
            do {
                let value = try await fetch()
                try Task.checkCancellation()
                state = .loaded(value)
                return true
            } catch  where error.isCancellation || Task.isCancelled {
                // A newer refresh owns this section.
                return false
            } catch {
                if value == nil {
                    state = .failed(error.userMessage)
                } else {
                    refreshError = error.userMessage
                }
                Diagnostics.report(error, context: context)
                return false
            }
        }
        self.request = request
        let published = await request.value
        guard current == generation else { return false }
        self.request = nil
        isLoading = false
        return published
    }

    /// Publishes an already-settled outcome (e.g. from a batched launch read) with the same
    /// retained-value and diagnostic semantics as `refresh(_:)`.
    package func apply(_ result: Result<Value, any Error>) {
        supersede()
        isLoading = false
        switch result {
        case .success(let loaded):
            state = .loaded(loaded)
            refreshError = nil
        case .failure(let error):
            guard !error.isCancellation else { return }
            if value == nil {
                state = .failed(error.userMessage)
            } else {
                refreshError = error.userMessage
            }
            Diagnostics.report(error, context: context)
        }
    }

    private func supersede() {
        request?.cancel()
        request = nil
        generation += 1
    }
}

/// The retry line under a section whose read failed; nothing while it is fine.
package struct RetainedLoadFailure<Value>: View {
    private let load: RetainedLoad<Value>
    private let retry: @MainActor () async -> Void

    package init(load: RetainedLoad<Value>, retry: @escaping @MainActor () async -> Void) {
        self.load = load
        self.retry = retry
    }

    package var body: some View {
        if let message = load.failure {
            InlineLoadFailure(message: message, isRetrying: load.isLoading, retry: retry)
        }
    }
}
