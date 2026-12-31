import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Products the sweep found stocked elsewhere. One action moves every queued row into the
/// current location; rows with ambiguous quantity move a single unit.
struct StraysView: View {
    let session: ScanSession
    @Environment(\.dismiss) private var dismiss
    @State private var resolving = false
    @State private var summary: String?

    var body: some View {
        NavigationStack {
            List {
                if !session.strays.isEmpty {
                    Section {
                        ForEach(session.strays) { stray in
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                                Text(stray.productName)
                                    .font(.cubbyTitle)
                                    .foregroundStyle(CubbyTokens.foreground)
                                    .lineLimit(2)
                                ForEach(stray.rows) { row in
                                    HStack(spacing: CubbyTokens.Space.sm) {
                                        DomainMark(.location)
                                        Text(row.location.name)
                                            .font(.cubbyBody)
                                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                                            .lineLimit(1)
                                        if row.ambiguousQuantity {
                                            StatusPill(text: "More than one unit", tone: .warning)
                                        }
                                        FieldValueStatus(
                                            raw: .object(["fields": .object(["amount": row.fields.amount])]),
                                            field: EntityCatalog[.inventory].field("amount"))
                                    }
                                }
                            }
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .swipeActions {
                                Button("Skip", systemImage: CubbyIcon.excluded.systemName, role: .destructive)
                                { session.dismissStray(stray.productID) }
                            }
                        }
                    } header: {
                        Text("\(ValueFormat.count(session.strays.count)) stocked elsewhere")
                    } footer: {
                        Text("Swipe a row to skip it.")
                    }
                }
                if let summary {
                    Text(summary)
                        .font(.cubbyBody)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .listStyle(.plain)
            .cubbyScreen()
            .overlay {
                if session.strays.isEmpty && summary == nil {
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
        resolving = true
        defer { resolving = false }
        do {
            if let result = try await session.resolveStrays() {
                let skipped = result.skipped.isEmpty ? "" : " · \(result.skipped.count) skipped"
                summary = "Moved \(result.moved)\(skipped)."
            }
        } catch {
            summary = error.userMessage
            Diagnostics.report(error, context: "capture.resolveStrays")
        }
    }
}
