import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The record's failing data-quality checks, read from the same field explanation Why this value
/// opens. A record whose row already says its data is complete is not asked.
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
    package private(set) var error: String?

    package init(subject: EntityRef, client: CubbyClient, failing: [Check] = []) {
        self.subject = subject
        self.client = client
        self.failing = failing
    }

    /// Only an entity with quality checks can fail one.
    package static func applies(to descriptor: EntityDescriptor) -> Bool {
        descriptor.field(fieldKey) != nil
    }

    package func load(row: EntityRow) async {
        // Web's rule: only a record short of data or carrying a defect has a failing check.
        let status = row.raw.recordValue(Self.fieldKey)?["status"]?.stringValue
        guard status == "needs_data" || status == "defect" else {
            failing = []
            checkCount = nil
            score = nil
            error = nil
            return
        }
        do {
            let explanation = try await client.fieldExplanation(subject: subject, field: Self.fieldKey)
            checkCount = explanation.qualityBreakdown?.checks.count
            score = explanation.qualityBreakdown.map(QualityScore.init(breakdown:))
            failing = (explanation.qualityBreakdown?.checks ?? []).filter {
                // Diagnostics remain visible in the checklist.
                $0.state == .gap && ($0.weight > 0 || $0.kind == .defect)
            }.map {
                Check(id: $0.check, label: $0.label, detail: $0.description)
            }
            error = nil
        } catch is CancellationError {
        } catch {
            self.error = error.userMessage
            Diagnostics.report(error, context: "detail.quality")
        }
    }
}
