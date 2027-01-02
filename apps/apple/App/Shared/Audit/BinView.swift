import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The working screen of a walk, inside Camera's Count mode: one bin's expected rows, a typed-code
/// field beside the shared camera for finding what turns up, and the staged decisions overflow (strays, adoptions, a stale snapshot) that
/// need a look before "Done" can commit. A `List` root — not the `SheetCard`-over-`ScrollView` stack
/// the rest of the app uses — because the expected rows need real swipe actions.
struct BinView: View {
    let session: RecountSession

    @State private var manualEntry = ""
    @State private var showingStrays = false

    var body: some View {
        List {
            if let bin = session.currentBin {
                BinPassHeader(progress: session.progress, breadcrumb: breadcrumbText(for: bin))
                    .listRowBackground(CubbyTokens.canvas)
                    .listRowSeparator(.hidden)
            }
            manualEntryRow
            chipsRows
            rowsSection
            straysRow
            stalePanelRow
            errorRow
            footerRows
        }
        .recordListStyle()
        .cubbyScreen()
        .refreshControl { await session.reload() }
        .sheet(isPresented: $showingStrays) {
            BinStraysSheet(session: session)
        }
        .scanFeedback(for: session.chips)
    }

    private func breadcrumbText(for bin: LocationTreeNode) -> String {
        session.tree?.breadcrumb(of: bin.id).map(\.name).joined(separator: " › ") ?? bin.name
    }

    private var manualEntryRow: some View {
        CodeEntryField(
            prompt: "Barcode, ISBN, or PRD-/LOC- label", text: $manualEntry, actionTitle: "Submit",
            submit: submitManualEntry
        )
        .listRowBackground(CubbyTokens.canvas)
        .listRowSeparator(.hidden)
    }

    private func submitManualEntry() {
        let value = manualEntry
        manualEntry = ""
        session.submit(value)
    }

    @ViewBuilder
    private var chipsRows: some View {
        if !session.chips.isEmpty {
            Text("Recent").cubbyEyebrow()
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
            ForEach(session.chips) { chip in
                ScanChipRow(chip: chip)
            }
        }
    }

    @ViewBuilder
    private var rowsSection: some View {
        Text("Expected in this bin").cubbyEyebrow()
            .listRowBackground(CubbyTokens.canvas)
            .listRowSeparator(.hidden)
        if session.rows.isEmpty {
            Text("Nothing expected here.")
                .font(.cubbyBody)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
        } else {
            ForEach(session.rows) { state in
                BinRowView(
                    session: session, row: state.row, resolution: state.resolution,
                    isDuplicate: state.isDuplicate, binName: session.currentBin?.name
                )
                .disabled(session.busy)
            }
        }
    }

    @ViewBuilder
    private var straysRow: some View {
        if !session.strays.isEmpty || !session.adoptions.isEmpty {
            Button {
                showingStrays = true
            } label: {
                HStack {
                    Text(straysSummary)
                        .font(.cubbyBody)
                        .foregroundStyle(CubbyTokens.foreground)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Image(.chevronRight)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(session.busy)
        }
    }

    private var straysSummary: String {
        let strays = session.strays.count
        let adoptions = session.adoptions.count
        return [
            strays > 0 ? "\(strays) found elsewhere" : nil,
            adoptions > 0 ? "\(adoptions) \(adoptions == 1 ? "bin" : "bins") to adopt" : nil,
        ].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder
    private var stalePanelRow: some View {
        switch session.stale {
        case .refetched:
            Label(
                "This bin changed since you loaded it. Your decisions were kept — check the rows and press Done again.",
                icon: .warning
            )
            .font(.cubbyBody)
            .foregroundStyle(CubbyTokens.warningInk)
            .fixedSize(horizontal: false, vertical: true)
            .listRowBackground(CubbyTokens.canvas)
            .listRowSeparator(.hidden)
        case .needsReload:
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Label("This bin changed twice in a row. Reload to try again.", icon: .error)
                    .font(.cubbyBody)
                    .foregroundStyle(CubbyTokens.destructive)
                    .fixedSize(horizontal: false, vertical: true)
                Button {
                    Task { await session.reload() }
                } label: {
                    Text("Reload")
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.bordered)
            }
            .listRowBackground(CubbyTokens.canvas)
            .listRowSeparator(.hidden)
        case nil:
            EmptyView()
        }
    }

    @ViewBuilder
    private var errorRow: some View {
        if let lastError = session.lastError {
            ActionFailureNotice(title: "Couldn’t update bin", message: lastError)
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
        }
    }

    @ViewBuilder
    private var footerRows: some View {
        if let pendingSummary {
            Text(pendingSummary)
                .font(.cubbyLabel)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .listRowBackground(CubbyTokens.canvas)
                .listRowSeparator(.hidden)
        }
        Button {
            Task { await session.commitBin() }
        } label: {
            Text(commitTitle)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderedProminent)
        .tint(CubbyTokens.interaction)
        .disabled(session.busy || session.stale == .needsReload)
        .listRowBackground(CubbyTokens.canvas)
        .listRowSeparator(.hidden)

        Button {
            Task { await session.skipBin() }
        } label: {
            Text("Skip bin")
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.bordered)
        .accessibilityHint("Leaves this bin unchanged and discards its pending decisions")
        .disabled(session.busy)
        .listRowBackground(CubbyTokens.canvas)
        .listRowSeparator(.hidden)
    }

    /// The staged changes Done will apply, so the commit boundary says what it writes. Verifies are
    /// left out: the button title already counts the rows it will verify.
    private var pendingSummary: String? {
        var adjusted = 0
        var removed = 0
        var moved = 0
        for state in session.rows {
            switch state.resolution {
            case .adjust: adjusted += 1
            case .remove: removed += 1
            case .relocate: moved += 1
            case .verify, nil: break
            }
        }
        let adopted = session.adoptions.count
        let parts = [
            adjusted > 0 ? "\(adjusted) \(adjusted == 1 ? "count" : "counts") changed" : nil,
            removed > 0 ? "\(removed) removed" : nil,
            moved > 0 ? "\(moved) moved" : nil,
            adopted > 0 ? "\(adopted) \(adopted == 1 ? "bin" : "bins") adopted" : nil,
        ].compactMap { $0 }
        guard !parts.isEmpty else { return nil }
        return "Pending: \(parts.joined(separator: " · ")). Finishing applies them together."
    }

    /// Committing marks every uncounted row verified, so the title states that effect.
    private var commitTitle: String {
        session.unresolvedCount == 0
            ? "Done with bin"
            : "Verify \(session.unresolvedCount) uncounted & finish"
    }
}

/// "Bin 3 of 12", the bin's name, a progress track for how far into the walk this bin sits, and the
/// path down from the scope so a bin found several levels deep still says where it is.
private struct BinPassHeader: View {
    let progress: RecountSession.Progress
    let breadcrumb: String

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text("Bin \(progress.binIndex) of \(progress.binTotal)").cubbyEyebrow()
            Text(progress.binName)
                .font(.cubbyHeadline)
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            if !breadcrumb.isEmpty {
                Text(breadcrumb)
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ProgressMeter(fraction: fraction)
        }
    }

    private var fraction: Double {
        guard progress.binTotal > 0 else { return 0 }
        return min(max(Double(progress.binIndex) / Double(progress.binTotal), 0), 1)
    }
}
