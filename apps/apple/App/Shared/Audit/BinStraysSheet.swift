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

    var body: some View {
        // Strays move as soon as the confirmation action runs; adoptions wait for the bin's Done,
        // so the Move action only appears while there is a stray to move.
        StrayResolutionSheet(
            navigationTitle: "Found while scanning",
            emptyTitle: "No items to move here",
            emptyDescription:
                "Products stocked elsewhere and bins scanned inside this one appear here.",
            isEmpty: session.strays.isEmpty && session.adoptions.isEmpty,
            moveTitle: "Move \(session.strays.count) here now",
            showsMoveAction: !session.strays.isEmpty,
            moveDisabled: session.busy,
            errorContext: "audit.resolveStrays",
            onResolve: { try await session.resolveStrays() }
        ) {
            foundElsewhereSection
            adoptSection
        }
    }

    @ViewBuilder
    private var foundElsewhereSection: some View {
        if !session.strays.isEmpty {
            Text("Found elsewhere").cubbyEyebrow()
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
            ForEach(session.strays) { stray in
                StrayProductRow(
                    stray: stray,
                    locationPrefix: "in ",
                    ambiguousLabel: "1 of several units",
                    dismissLabel: "Dismiss",
                    dismissIcon: .close
                ) {
                    session.dismissStray(stray.productID)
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
                .contextMenu {
                    Button("Dismiss", systemImage: CubbyIcon.close.systemName, role: .destructive) {
                        session.dismissAdoption(bin.id)
                    }
                }
                .accessibilityAction(named: "Dismiss") {
                    session.dismissAdoption(bin.id)
                }
            }
        }
    }
}
