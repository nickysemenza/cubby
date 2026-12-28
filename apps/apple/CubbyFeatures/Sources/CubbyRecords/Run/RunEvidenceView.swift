import CubbyKit
import SwiftUI

/// Record overview and actions remain native; complex workspaces share the web UI.
struct RunEvidenceLink: View {
    let runID: String
    var section: String = "evidence"
    @State private var showing = false
    var body: some View {
        Button("Transcript, logs and AI usage", systemImage: CubbyIcon.evidence.systemName) { showing = true }
            .sheet(isPresented: $showing) {
                NavigationStack { RunEvidenceView(runID: runID, section: section) }
            }
    }
}

struct RunEvidenceView: View {
    let runID: String
    var context: String? = nil
    var section: String = "evidence"

    /// Only `purchase_repair` runs carry a web `#evidence` section; other runs with a known
    /// purpose open `#trace` instead of landing back on Overview.
    static func section(for purpose: String?) -> String {
        guard let purpose, !purpose.isEmpty else { return "evidence" }
        return purpose == "purchase_repair" ? "evidence" : "trace"
    }

    static func section(for row: EntityRow?) -> String {
        section(for: row?.raw["purpose"]?.stringValue)
    }

    var body: some View {
        HostedWorkspaceView(
            surface: .runEvidence(runID, section: section),
            title: "Run evidence",
            context: context)
    }
}
