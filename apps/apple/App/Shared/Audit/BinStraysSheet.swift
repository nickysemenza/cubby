import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// What scanning turned up beyond this bin's own expected rows: products stocked elsewhere, and
/// bins that scanned as inside this one but live somewhere else. Strays move as soon as you press
/// "Move N here now"; adoptions only take effect when the bin's Done commits.
struct BinStraysSheet: View {
    let session: RecountSession
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @State private var resolving = false
    @State private var summary: String?
    @State private var failure: ErrorDiagnostic?

    var body: some View {
        NavigationStack {
            List {
                foundElsewhereSection
                adoptSection
                summaryRow
            }
            .listStyle(.plain)
            .cubbyScreen()
            .overlay {
                if session.strays.isEmpty && session.adoptions.isEmpty && summary == nil && failure == nil {
                    ContentUnavailableView(
                        "No items to move here",
                        systemImage: CubbyIcon.unsorted.systemName,
                        description: Text(
                            "Products stocked elsewhere and bins scanned inside this one appear here.")
                    )
                }
            }
            .navigationTitle("Found while scanning")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                        .disabled(resolving)
                }
                // Strays move as soon as this runs; adoptions wait for the bin's Done, so the
                // action only exists while there is a stray to move.
                if !session.strays.isEmpty || resolving {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(resolving ? "Moving…" : moveTitle) { Task { await resolveStrays() } }
                            .disabled(resolving || session.busy)
                    }
                }
            }
        }
        .nativeSheet(.editor)
        .interactiveDismissDisabled(resolving)
    }

    private var moveTitle: String {
        "Move \(session.strays.count) here now"
    }

    @ViewBuilder
    private var foundElsewhereSection: some View {
        if !session.strays.isEmpty {
            Text("Found elsewhere").cubbyEyebrow()
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
            ForEach(session.strays) { stray in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    Text(stray.productName)
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(2)
                    ForEach(stray.rows) { row in
                        HStack(spacing: CubbyTokens.Space.sm) {
                            DomainMark(.location)
                            Text("in \(row.location.name)")
                                .font(.cubbyBody)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                .lineLimit(1)
                            if row.ambiguousQuantity {
                                StatusPill(text: "1 of several units", tone: .warning)
                            }
                            FieldValueStatus(
                                raw: .object(["fields": .object(["amount": row.fields.amount])]),
                                field: EntityCatalog[.inventory].field("amount"))
                        }
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
                .swipeActions {
                    Button("Dismiss", systemImage: CubbyIcon.close.systemName, role: .destructive) {
                        session.dismissStray(stray.productID)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var adoptSection: some View {
        if !session.adoptions.isEmpty {
            Text("Bins to adopt").cubbyEyebrow()
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
            ForEach(session.adoptions) { bin in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("\(bin.name) — now in \(bin.currentParentName)")
                        .font(.cubbyBody)
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(2)
                    Text("Adopted when you finish this bin.")
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                .swipeActions {
                    Button("Dismiss", systemImage: CubbyIcon.close.systemName, role: .destructive) {
                        session.dismissAdoption(bin.id)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var summaryRow: some View {
        if let failure {
            // The Move action stays in the toolbar, so the notice offers no second retry.
            ActionFailureNotice(title: "Couldn't move", diagnostic: failure)
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
        }
        if let summary {
            Text(summary)
                .font(.cubbyBody)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
        }
    }

    private func resolveStrays() async {
        guard !resolving, !session.busy else { return }
        resolving = true
        defer { resolving = false }
        failure = nil
        do {
            if let result = try await session.resolveStrays() {
                let skipped = result.skipped.isEmpty ? "" : " · \(result.skipped.count) skipped"
                summary = "Moved \(result.moved)\(skipped)."
            }
        } catch {
            failure = model.handleInlineError(error, context: "audit.resolveStrays")
        }
    }
}
