import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Products the sweep found stocked elsewhere. One action moves every queued row into the
/// current location; rows with ambiguous quantity move a single unit.
struct StraysView: View {
    let session: ScanSession
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @State private var resolving = false
    @State private var summary: String?
    @State private var failure: ErrorDiagnostic?

    var body: some View {
        NavigationStack {
            List {
                if !session.strays.isEmpty {
                    Section {
                        ForEach(session.strays) { stray in
                            StrayProductRow(
                                stray: stray,
                                locationPrefix: "",
                                ambiguousLabel: "More than one unit",
                                dismissLabel: "Skip",
                                dismissIcon: .excluded
                            ) {
                                session.dismissStray(stray.productID)
                            }
                        }
                    } header: {
                        Text("\(ValueFormat.count(session.strays.count)) stocked elsewhere")
                    } footer: {
                        Text("Swipe a row to skip it.")
                    }
                }
                if let failure {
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
            .listStyle(.plain)
            .cubbyScreen()
            .overlay {
                if session.strays.isEmpty && summary == nil && failure == nil {
                    ContentUnavailableView(
                        "Nothing found elsewhere",
                        systemImage: CubbyIcon.unsorted.systemName,
                        description: Text("Scans that turn up stocked in another location queue here.")
                    )
                }
            }
            .navigationTitle("Found elsewhere")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }.disabled(resolving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(resolving ? "Moving…" : "Move here") { Task { await resolve() } }
                        .disabled(resolving || session.strays.isEmpty)
                }
            }
        }
        .nativeSheet(.editor)
        .interactiveDismissDisabled(resolving)
    }

    private func resolve() async {
        guard !resolving else { return }
        resolving = true
        defer { resolving = false }
        failure = nil
        do {
            if let result = try await session.resolveStrays() {
                summary = StrayResolutionSummary.text(for: result)
            }
        } catch {
            failure = model.handleInlineError(error, context: "capture.resolveStrays")
        }
    }
}

/// Shared stray product row used by both sweep (`StraysView`) and recount (`BinStraysSheet`).
struct StrayProductRow: View {
    let stray: ScanSession.QueuedStray
    let locationPrefix: String
    let ambiguousLabel: String
    let dismissLabel: String
    let dismissIcon: CubbyIcon
    let onDismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(stray.productName)
                .font(.cubbyTitle)
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(2)
            ForEach(stray.rows) { row in
                HStack(spacing: CubbyTokens.Space.sm) {
                    DomainMark(.location)
                    Text("\(locationPrefix)\(row.location.name)")
                        .font(.cubbyBody)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                    if row.ambiguousQuantity {
                        StatusPill(text: ambiguousLabel, tone: .warning)
                    }
                    FieldValueStatus(
                        raw: .object(["fields": .object(["amount": row.fields.amount])]),
                        field: EntityCatalog[.inventory].field("amount"))
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .swipeActions {
            Button(dismissLabel, systemImage: dismissIcon.systemName, role: .destructive) {
                onDismiss()
            }
        }
    }
}

enum StrayResolutionSummary {
    static func text(for result: ResolveScanStraysOut) -> String {
        let skipped = result.skipped.isEmpty ? "" : " · \(result.skipped.count) skipped"
        return "Moved \(result.moved)\(skipped)."
    }
}
