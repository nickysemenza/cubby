import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// One code lookup at a time, for the scanning screens that answer "what is this": what the last
/// read resolved to, and the product an unknown code becomes. Reading never writes.
@Observable
final class CodeLookupSession {
    private(set) var resolving = false
    private(set) var outcome: LookupOutcome?
    private(set) var error: String?
    private(set) var creatingProduct = false
    /// When each raw value was last accepted. Keyed per code because the scanner reports every
    /// code in frame, so two labels alternating (A, B, A…) must each keep their own window.
    private var recentReads: [String: Date] = [:]
    private var lookup: Task<Void, Never>?
    private let context: String

    /// `context` names the screen in diagnostics.
    init(context: String) { self.context = context }

    /// `handled` acts on what the code resolved to; true means the screen moved on and keeps no panel.
    @discardableResult
    func read(
        _ raw: String, service: any LookupService, handled: @escaping (LookupOutcome) -> Bool
    ) -> Task<Void, Never>? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // The first code to reach the server wins while its read is in flight.
        guard !value.isEmpty, !resolving, !creatingProduct else { return nil }
        let now = Date.now
        recentReads = recentReads.filter { now.timeIntervalSince($0.value) < ScanSession.debounceInterval }
        guard recentReads[value] == nil else { return nil }
        recentReads[value] = now
        resolving = true
        clear()
        let task = Task {
            defer {
                if !Task.isCancelled {
                    resolving = false
                    lookup = nil
                }
            }
            do {
                let result = try await CodeLookup(service: service).resolve(value)
                guard !Task.isCancelled else { return }
                if !handled(result) { outcome = result }
            } catch {
                guard !Task.isCancelled, !error.isCancellation else { return }
                fail(error, "resolve")
            }
        }
        lookup = task
        return task
    }

    func cancelLookup() {
        lookup?.cancel()
        lookup = nil
        resolving = false
        recentReads.removeAll()
    }

    func clear() {
        outcome = nil
        error = nil
    }

    /// Creates the product for an unknown code; returns its id so the caller can open it.
    func createProduct(code: String, client: CubbyClient) async -> String? {
        guard !creatingProduct, !resolving else { return nil }
        creatingProduct = true
        error = nil
        defer { creatingProduct = false }
        do {
            return try await client.findOrCreateProduct(raw: code).product.id.rawValue
        } catch {
            fail(error, "createProduct")
            return nil
        }
    }

    private func fail(_ failure: any Error, _ step: String) {
        error = failure.userMessage
        Diagnostics.report(failure, context: "\(context).\(step)")
    }
}
