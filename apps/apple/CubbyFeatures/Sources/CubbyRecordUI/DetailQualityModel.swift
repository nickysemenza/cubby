import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The record’s published checklist, from the same field explanation as Why this value.
@MainActor
@Observable
package final class DetailQualityModel {
    package struct Check: Identifiable, Hashable {
        package let id: String
        package let label: String
        package let detail: String

        package init(id: String, label: String, detail: String) {
            self.id = id
            self.label = label
            self.detail = detail
        }
    }

    package static let fieldKey = "dataQuality"

    package let subject: EntityRef
    private let client: CubbyClient
    package private(set) var failing: [Check] = []
    /// How many checks the record is scored on; nil until its breakdown has been read.
    package private(set) var checkCount: Int?
    /// The explained breakdown with every check by name; nil until it has been read.
    package private(set) var score: QualityScore?
    package private(set) var breakdown: QualityBreakdown?
    package private(set) var error: String?
    private var request = 0

    package init(subject: EntityRef, client: CubbyClient, failing: [Check] = []) {
        self.subject = subject
        self.client = client
        self.failing = failing
    }

    /// Only an entity with quality checks can fail one.
    package static func applies(to descriptor: EntityDescriptor) -> Bool {
        descriptor.field(fieldKey) != nil
    }

    package func load(row: EntityRow, showingChecklist: Bool = false) async {
        let value = row.raw.recordValue(Self.fieldKey)
        let status = value?["status"]?.stringValue
        guard
            showingChecklist || value?["score"]?.doubleValue != nil
                || value?["blankSummary"]?.stringValue != nil
                || status == "needs_data" || status == "defect"
        else {
            request += 1
            failing = []
            checkCount = nil
            breakdown = nil
            score = nil
            error = nil
            return
        }
        request += 1
        let current = request
        do {
            let (explanation, raw) = try await client.fieldExplanationWithRaw(
                subject: subject, field: Self.fieldKey)
            guard request == current, !Task.isCancelled else { return }
            breakdown = explanation.qualityBreakdown
            checkCount = breakdown?.checks.count ?? 0
            let blankReasonCode = raw["qualityBreakdown"]?["blankReason"]?.stringValue
            let blankSummary = raw["qualityBreakdown"]?["blankSummary"]?.stringValue
            score = breakdown.map {
                QualityScore(
                    breakdown: $0, blankReasonCode: blankReasonCode, blankSummary: blankSummary)
            }
            failing = (explanation.qualityBreakdown?.checks ?? []).filter {
                // Diagnostics remain visible in the checklist.
                $0.state == .gap && ($0.weight > 0 || $0.kind == .defect)
            }.map {
                Check(id: $0.check, label: $0.label, detail: $0.description)
            }
            error = nil
        } catch is CancellationError {
        } catch {
            guard request == current, !Task.isCancelled else { return }
            self.error = error.userMessage
            Diagnostics.report(error, context: "detail.quality")
        }
    }
}
