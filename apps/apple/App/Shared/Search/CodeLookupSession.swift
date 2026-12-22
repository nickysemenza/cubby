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
    private let context: String

    /// `context` names the screen in diagnostics.
    init(context: String) { self.context = context }

    /// `handled` acts on what the code resolved to; true means the screen moved on and keeps no panel.
    func read(_ raw: String, client: CubbyClient, handled: @escaping (LookupOutcome) -> Bool) {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        let now = Date.now
        if let last = recentReads[value], now.timeIntervalSince(last) < ScanSession.debounceInterval {
            return
        }
        recentReads[value] = now
        // The first code to reach the server wins: a second read racing it would swap the result
        // the panel's Create and Stock buttons act on.
        guard !resolving else { return }
        resolving = true
        error = nil
        Task {
            defer { resolving = false }
            do {
                let result = try await CodeLookup(service: client).resolve(value)
                if !handled(result) { outcome = result }
            } catch {
                fail(error, "resolve")
            }
        }
    }

    func clear() {
        outcome = nil
        error = nil
    }

    /// Creates the product for an unknown code; returns its id so the caller can open it.
    func createProduct(code: String, client: CubbyClient) async -> String? {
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
