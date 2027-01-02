import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Products the sweep found stocked elsewhere. One action moves every queued row into the
/// current location; rows with ambiguous quantity move a single unit.
struct StraysView: View {
    let session: ScanSession

    var body: some View {
        StrayResolutionSheet(
            navigationTitle: "Found elsewhere",
            emptyTitle: "Nothing found elsewhere",
            emptyDescription: "Scans that turn up stocked in another location queue here.",
            isEmpty: session.strays.isEmpty,
            moveTitle: "Move here",
            showsMoveAction: true,
            moveDisabled: session.strays.isEmpty,
            errorContext: "capture.resolveStrays",
            onResolve: { try await session.resolveStrays() }
        ) {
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
        }
    }
}

/// Shared sheet chrome and move-resolution state for sweep (`StraysView`) and recount
/// (`BinStraysSheet`).
struct StrayResolutionSheet<Content: View>: View {
    let navigationTitle: String
    let emptyTitle: String
    let emptyDescription: String
    let isEmpty: Bool
    let moveTitle: String
    let showsMoveAction: Bool
    let moveDisabled: Bool
    let errorContext: String
    let onResolve: @MainActor () async throws -> ResolveScanStraysOut?
    @ViewBuilder let content: () -> Content

    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @State private var resolving = false
    @State private var summary: String?
    @State private var failure: ErrorDiagnostic?

    var body: some View {
        NavigationStack {
            List {
                content()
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
            .listStyle(.plain)
            .cubbyScreen()
            .overlay {
                if isEmpty && summary == nil && failure == nil {
                    ContentUnavailableView(
                        emptyTitle,
                        systemImage: CubbyIcon.unsorted.systemName,
                        description: Text(emptyDescription)
                    )
                }
            }
            .navigationTitle(navigationTitle)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                        .disabled(resolving)
                }
                if showsMoveAction || resolving {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(resolving ? "Moving…" : moveTitle) { Task { await resolve() } }
                            .disabled(resolving || moveDisabled)
                    }
                }
            }
        }
        .nativeSheet(.editor)
        .interactiveDismissDisabled(resolving)
    }

    private func resolve() async {
        guard !resolving, !moveDisabled else { return }
        resolving = true
        defer { resolving = false }
        failure = nil
        do {
            if let result = try await onResolve() {
                summary = StrayResolutionSummary.text(for: result)
            }
        } catch {
            failure = model.handleInlineError(error, context: errorContext)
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
        .contextMenu {
            Button(dismissLabel, systemImage: dismissIcon.systemName, role: .destructive) {
                onDismiss()
            }
        }
        .accessibilityAction(named: dismissLabel) {
            onDismiss()
        }
    }
}

enum StrayResolutionSummary {
    static func text(for result: ResolveScanStraysOut) -> String {
        let skipped = result.skipped.isEmpty ? "" : " · \(result.skipped.count) skipped"
        return "Moved \(result.moved)\(skipped)."
    }
}
