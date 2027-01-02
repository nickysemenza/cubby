import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The end of a walk: how many bins finished or were skipped, what changed (adjusted, removed and
/// moved disclosed separately), and the two ways to keep going — count the skipped bins, or start
/// a fresh walk over a different scope.
struct RecountSummaryView: View {
    let session: RecountSession

    var body: some View {
        let summary = session.summary
        List {
            if let warning = session.lastError {
                Section {
                    Label {
                        DiagnosticMessage(message: warning)
                    } icon: {
                        Image(.warning)
                    }
                    .foregroundStyle(CubbyTokens.warningInk)
                }
            }
            Section {
                LabeledContent("Verified", value: ValueFormat.count(summary.verified))
                DisclosureGroup {
                    LabeledContent("Counts adjusted", value: ValueFormat.count(summary.adjusted))
                    LabeledContent("Removed", value: ValueFormat.count(summary.removed))
                    LabeledContent("Moved elsewhere", value: ValueFormat.count(summary.relocated))
                } label: {
                    LabeledContent("Changed", value: ValueFormat.count(summary.changed))
                }
                LabeledContent("Added from scans", value: ValueFormat.count(summary.added))
                LabeledContent("Bins adopted", value: ValueFormat.count(summary.adopted))
            } header: {
                Text(headline)
            } footer: {
                if summary.binsSkipped > 0 {
                    Text("Skipped bins were left unchanged.")
                }
            }
            Section {
                if summary.binsSkipped > 0 {
                    Button(revisitTitle) { Task { await session.revisitSkipped() } }
                        .accessibilityIdentifier("audit.revisitSkipped")
                }
                Button("Count another") { session.restart() }
                    .accessibilityIdentifier("audit.countAnother")
            }
        }
    }

    /// Finished and skipped bins in one line: a walk with skips is not complete.
    private var headline: String {
        let summary = session.summary
        let finished =
            "\(ValueFormat.count(summary.binsDone)) \(summary.binsDone == 1 ? "bin" : "bins") finished"
        guard summary.binsSkipped > 0 else { return finished }
        return "\(finished) · \(ValueFormat.count(summary.binsSkipped)) skipped"
    }

    private var revisitTitle: String {
        let skipped = session.summary.binsSkipped
        return "Count \(ValueFormat.count(skipped)) skipped \(skipped == 1 ? "bin" : "bins")"
    }
}
