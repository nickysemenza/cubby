import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// One expected row in a bin: what's there, then one statement of what (if anything) you've staged
/// about it. Every decision stays pending until the bin's Done commits them together. Tap opens the
/// full set of decisions, the context menu repeats them (the Mac's primary path), and swipe reaches
/// the two most common ones directly. Meant as a `List` row — the swipe actions depend on it.
struct BinRowView: View {
    let session: RecountSession
    let row: RecountRow
    let resolution: RecountResolution?
    let isDuplicate: Bool
    var binName: String? = nil

    @State private var showingDialog = false
    @State private var showingAdjust = false
    @State private var showingMoveTo = false

    var body: some View {
        Button {
            showingDialog = true
        } label: {
            rowContent
        }
        .buttonStyle(.plain)
        .recordListRowInsets()
        .accessibilityHint("Shows every count decision for this item")
        .accessibilityActions {
            Button("Adjust count") { showingAdjust = true }
            Button("Move to…") { showingMoveTo = true }
            Button("Move to Unknown") { Task { await session.relocateToUnknown(row.id) } }
            if resolution != nil {
                Button("Clear decision") { session.clearResolution(for: row.id) }
            }
        }
        .swipeActions(edge: .leading) {
            Button("Verify", systemImage: CubbyIcon.check.systemName) { session.stage(.verify, for: row.id) }
                .tint(CubbyTokens.positive)
        }
        .swipeActions(edge: .trailing) {
            Button("Remove", systemImage: CubbyIcon.remove.systemName, role: .destructive) {
                session.stage(.remove, for: row.id)
            }
        }
        .contextMenu { decisionButtons }
        .confirmationDialog(row.product.name, isPresented: $showingDialog, titleVisibility: .visible) {
            decisionButtons
            Button("Cancel", role: .cancel) {}
        }
        .sheet(isPresented: $showingAdjust) {
            AdjustCountSheet(session: session, row: row, binName: binName)
        }
        .sheet(isPresented: $showingMoveTo) {
            BinMoveToSheet(session: session, id: row.id)
        }
    }

    @ViewBuilder
    private var decisionButtons: some View {
        Button("Verify", systemImage: CubbyIcon.check.systemName) { session.stage(.verify, for: row.id) }
        Button("Adjust count…", systemImage: CubbyIcon.adjust.systemName) { showingAdjust = true }
        DestructiveButton("Remove", icon: .remove) {
            session.stage(.remove, for: row.id)
        }
        Button("Move to Unknown", systemImage: CubbyIcon.unfiled.systemName) {
            Task { await session.relocateToUnknown(row.id) }
        }
        Button("Move to…", systemImage: CubbyIcon.transfer.systemName) { showingMoveTo = true }
        if resolution != nil {
            Button("Clear decision", systemImage: CubbyIcon.reset.systemName) {
                session.clearResolution(for: row.id)
            }
        }
    }

    private var rowContent: some View {
        CompactEntityRow(
            title: row.product.name,
            imageURL: row.product.coverImageURL,
            symbol: .item
        ) {
            if let identityLine { Text(identityLine) }
        } rail: {
            Text(quantityText).font(.subheadline.weight(.medium)).monospacedDigit()
        } supplement: {
            if let pending {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Image(pending.symbol)
                    Text(pending.label)
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(pending.tone.color)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// Brand, then the stocked-twice flag for a one-of-a-kind product, on one subordinate line so
    /// neither crowds the product name.
    private var identityLine: String? {
        let parts = [row.product.brandName, isDuplicate ? "One of a kind, stocked in several places" : nil]
            .compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var quantityText: String {
        let stored = Self.amountText(row.amount)
        if case .adjust(let amount) = resolution { return "\(stored) → \(Self.amountText(amount))" }
        return stored
    }

    private var pending: (label: String, symbol: CubbyIcon, tone: StatusPill.Tone)? {
        switch resolution {
        case nil: nil
        case .verify: ("Verify pending", .approve, .positive)
        case .adjust: ("Count pending", .edit, .warning)
        case .remove: ("Removal pending", .excluded, .destructive)
        case .relocate(_, let name): ("Move to \(name) pending", .open, .warning)
        }
    }

    static func amountText(_ amount: Amount) -> String {
        ValueFormat.amount(unit: amount.unit, value: amount.value)
    }
}

/// A location picker scoped to relocation: every stocked location except the bin being counted —
/// moving a row into the bin it is already expected in would just be Verify.
private struct BinMoveToSheet: View {
    let session: RecountSession
    let id: InventoryEntryCode
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private var candidates: [(node: LocationTreeNode, depth: Int)] {
        let all = session.tree?.scopeCandidates() ?? []
        let currentBinID = session.currentBin?.id
        let scoped = all.filter { $0.node.id != currentBinID }
        guard !query.isEmpty else { return scoped }
        return scoped.filter {
            $0.node.name.localizedCaseInsensitiveContains(query)
                || $0.node.id.rawValue.localizedCaseInsensitiveContains(query)
        }
    }

    private func parentPath(of id: LocationCode) -> String? {
        session.tree?.breadcrumb(of: id).dropLast().map(\.name).joined(separator: " / ")
    }

    var body: some View {
        NavigationStack {
            List(candidates, id: \.node.id) { entry in
                Button {
                    session.stage(.relocate(entry.node.id, name: entry.node.name), for: id)
                    dismiss()
                } label: {
                    CompactEntityRow(
                        title: entry.node.name, imageURL: entry.node.coverImageURL,
                        symbol: EntityCatalog[.location].icon
                    ) {
                        // A filtered list loses the tree around a match, so say where it is.
                        if let path = parentPath(of: entry.node.id), !path.isEmpty {
                            Text(path)
                        }
                    }
                    .padding(.leading, CGFloat(min(entry.depth, 6)) * 14)
                }
                .buttonStyle(.plain)
                .recordListRowInsets()
            }
            .recordListStyle()
            .cubbyScreen()
            .searchable(text: $query, prompt: "Filter locations")
            .navigationTitle("Move to")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .nativeSheet(.picker)
    }
}
