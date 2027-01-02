import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Count mode: one entry, two writers. Sweep stocks or confirms each submitted code at the
/// location; Recount stages decisions per bin and applies them when the bin is finished. The
/// switch changes which session the camera feeds, never what either one commits.
struct CountModePanel: View {
    @Bindable var camera: CameraModel
    let pickLocation: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            Picker("Count mode", selection: $camera.countWrite) {
                ForEach(CountWrite.allCases) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .accessibilityIdentifier("camera.count.write")
            switch camera.countWrite {
            case .sweep: SweepPanel(camera: camera, pickLocation: pickLocation)
            case .recount: RecountPanel(camera: camera, pickLocation: pickLocation)
            }
        }
    }
}

private struct SweepPanel: View {
    @Bindable var camera: CameraModel
    let pickLocation: () -> Void
    @State private var showingStrays = false
    /// Chip dividers track Dynamic Type with the glyph column they sit beside.
    @ScaledMetric(relativeTo: .body) private var iconSlotWidth: CGFloat = 20

    private var capture: CaptureModel { camera.capture }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if capture.location == nil {
                    Button(
                        "Choose a location to sweep", systemImage: CubbyIcon.location.systemName,
                        action: pickLocation
                    )
                    .buttonStyle(.bordered)
                    .tint(CubbyTokens.interaction)
                } else if LiveCamera.isSupported {
                    startButton
                }
                CodeEntryField(
                    prompt: "Barcode, ISBN, or PRD-/LOC- label", text: Bindable(capture).manualEntry,
                    actionTitle: "Submit code", disabled: capture.session.location == nil,
                    submit: capture.submitManualEntry)
                tally
                chips
                missingReview
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.bottom, CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .cubbyScreen()
        .sheet(isPresented: $showingStrays) { StraysView(session: capture.session) }
    }

    /// The camera writes only between Start and Pause, at a location the member can see.
    private var startButton: some View {
        Button {
            camera.sweeping.toggle()
        } label: {
            Label(
                camera.sweeping ? "Pause sweep" : "Start sweep",
                icon: camera.sweeping ? .pause : .scanBarcode
            ).symbolVariant(camera.sweeping ? .fill : .none)
                .font(.cubbyTitle)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget)
        }
        .buttonStyle(.borderedProminent)
        .tint(CubbyTokens.interaction)
        .accessibilityIdentifier("camera.sweep.toggle")
    }

    private var tally: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Text("\(capture.session.tally.added) added")
            Text("·")
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .accessibilityHidden(true)
            Text("\(capture.session.tally.confirmed) confirmed")
            Text("·")
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .accessibilityHidden(true)
            Text("\(capture.session.pendingCount) pending")
            Spacer(minLength: CubbyTokens.Space.sm)
            if !capture.session.strays.isEmpty {
                Button {
                    showingStrays = true
                } label: {
                    Label(
                        "\(capture.session.strays.count) elsewhere",
                        icon: .transactionImport
                    )
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .foregroundStyle(CubbyTokens.warningInk)
            }
        }
        .font(.cubbyData)
        .foregroundStyle(CubbyTokens.foreground)
    }

    @ViewBuilder
    private var chips: some View {
        if capture.session.chips.isEmpty {
            if capture.session.location != nil {
                Text("Each read lands here with what Cubby did about it.")
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else {
            SheetCard(padding: 0, spacing: 0) {
                ForEach(Array(capture.session.chips.enumerated()), id: \.element.id) { index, chip in
                    if index > 0 { Separator(inset: CubbyTokens.Space.md + iconSlotWidth) }
                    ScanChipRow(chip: chip)
                }
            }
        }
    }

    @ViewBuilder
    private var missingReview: some View {
        if capture.location != nil {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Button {
                    Task { await capture.checkMissing() }
                } label: {
                    Text("I got everything")
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .disabled(capture.checkingMissing)
                if let error = capture.missingError {
                    ActionFailureNotice(title: "Couldn’t check missing bins", message: error)
                }
                if let missing = capture.missingBins {
                    SheetCard {
                        Text("Bins not seen").cubbyEyebrow()
                        Text(
                            missing.isEmpty
                                ? "Every movable bin was accounted for. Items are checked in a recount."
                                : "These bins are still recorded here. Review each one; unscanned items are not marked missing."
                        )
                        .font(.cubbyBody)
                        ForEach(missing, id: \.id) { bin in
                            VStack(alignment: .leading) {
                                Text(bin.name).font(.cubbyTitle)
                                HStack(spacing: CubbyTokens.Space.md) {
                                    Button {
                                        Task { await capture.sendMissingToUnknown(bin.id) }
                                    } label: {
                                        Text("Move to Unknown")
                                            .frame(minHeight: CubbyTokens.hitTarget)
                                            .contentShape(Rectangle())
                                    }
                                    Menu {
                                        ForEach(
                                            capture.locations.filter {
                                                $0.id != capture.location?.id && $0.id != bin.id
                                            }
                                        ) { target in
                                            Button(target.name) {
                                                Task { await capture.moveMissing(bin.id, to: target.id) }
                                            }
                                        }
                                    } label: {
                                        Text("Move to…")
                                            .frame(minHeight: CubbyTokens.hitTarget)
                                            .contentShape(Rectangle())
                                    }
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                        Button {
                            camera.countWrite = .recount
                        } label: {
                            Label("Recount the items too", icon: .task)
                                .frame(minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                    }
                }
            }
        }
    }
}

/// The staged walk, on the phases `RecountSession` owns. Loading and resuming only read; a new
/// walk starts on a tap, and each bin applies its decisions together when it is finished.
private struct RecountPanel: View {
    let camera: CameraModel
    let pickLocation: () -> Void

    private var session: RecountSession { camera.recount }

    var body: some View {
        Group {
            switch session.phase {
            case .loading:
                LoadingIndicator.screen(label: "Loading recount")
            case .choosingScope:
                if session.tree == nil {
                    LoadingIndicator.screen(label: "Loading recount")
                } else {
                    start
                }
            case .bin:
                BinView(session: session)
            case .complete:
                RecountSummaryView(session: session)
            case .failed(let message):
                LoadFailureView(title: "locations", message: message) {
                    await session.loadTree()
                }
            }
        }
        .task(id: ObjectIdentifier(session)) { await camera.prepareRecount() }
    }

    private var start: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if let error = session.duplicatesError {
                    Label(
                        "Duplicate products are not marked: \(error)", icon: .warning
                    )
                    .font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if let location = camera.capture.location {
                    Button {
                        Task { await camera.startRecount() }
                    } label: {
                        Label("Recount \(location.name)", icon: .task)
                            .font(.cubbyTitle)
                            .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(CubbyTokens.interaction)
                    .accessibilityIdentifier("camera.recount.start")
                } else {
                    Button(
                        "Choose a location to recount", systemImage: CubbyIcon.location.systemName,
                        action: pickLocation
                    )
                    .buttonStyle(.bordered)
                    .tint(CubbyTokens.interaction)
                }
                Text(
                    "Walks every stocked bin under the location. Decisions are staged per bin; nothing is saved until you finish that bin."
                )
                .font(.cubbyLabel)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.bottom, CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// One read and what Cubby did about it. The status is spelled out as well as tinted, because a
/// count is done at arm's length and color alone is not a readable outcome.
struct ScanChipRow: View {
    let chip: ScanSession.Chip
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
            Image(symbol)
                .font(.subheadline)
                .foregroundStyle(chipTone.color)
                .cubbyIconSlot()
                // Motion is a secondary cue only: the label and chip already spell the outcome out.
                .symbolEffect(.pulse, isActive: !reduceMotion && isPending)
                .symbolEffect(.bounce, options: .nonRepeating, isActive: !reduceMotion && isSettled)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(chip.label)
                    .font(.cubbyBody)
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(2)
                if case .failed(let message) = chip.status {
                    Text(message)
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            StatusPill(text: statusLabel, tone: chipTone)
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.md)
    }

    private var isPending: Bool {
        if case .pending = chip.status { return true }
        return false
    }

    /// `.added`/`.confirmed` only — the outcomes worth a bounce; warnings and failures hold still.
    private var isSettled: Bool {
        switch chip.status {
        case .added, .confirmed: true
        default: false
        }
    }

    private var statusLabel: String {
        switch chip.status {
        case .pending: "Looking up"
        case .added: "Added"
        case .confirmed: "Confirmed"
        case .queued: "Elsewhere"
        case .failed: "Failed"
        }
    }

    private var symbol: CubbyIcon {
        switch chip.status {
        case .pending: .notStarted
        case .added: .add
        case .confirmed: .approve
        case .queued: .pending
        case .failed: .warning
        }
    }

    private var chipTone: StatusPill.Tone {
        switch chip.status {
        case .pending: .neutral
        case .added: .positive
        case .confirmed: .neutral
        case .queued: .warning
        case .failed: .destructive
        }
    }

}
