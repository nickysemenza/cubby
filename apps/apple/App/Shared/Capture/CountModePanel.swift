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
            .padding(.horizontal, FieldGuideTokens.Space.lg)
            .padding(.vertical, FieldGuideTokens.Space.sm)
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
            VStack(alignment: .leading, spacing: FieldGuideTokens.Space.md) {
                if capture.location == nil {
                    Button(
                        "Choose a location to sweep", systemImage: "mappin.and.ellipse", action: pickLocation
                    )
                    .buttonStyle(.bordered)
                    .tint(FieldGuideTokens.interaction)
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
            .padding(.horizontal, FieldGuideTokens.Space.lg)
            .padding(.bottom, FieldGuideTokens.Space.lg)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fieldGuideScreen()
        .sheet(isPresented: $showingStrays) { StraysView(session: capture.session) }
    }

    /// The camera writes only between Start and Pause, at a location the member can see.
    private var startButton: some View {
        Button {
            camera.sweeping.toggle()
        } label: {
            Label(
                camera.sweeping ? "Pause sweep" : "Start sweep",
                systemImage: camera.sweeping ? "pause.fill" : "barcode.viewfinder"
            )
            .font(.fieldGuideTitle)
            .frame(maxWidth: .infinity, minHeight: FieldGuideTokens.touchTarget - 14)
        }
        .buttonStyle(.borderedProminent)
        .tint(FieldGuideTokens.interaction)
        .accessibilityIdentifier("camera.sweep.toggle")
    }

    private var tally: some View {
        HStack(spacing: FieldGuideTokens.Space.sm) {
            Text("\(capture.session.tally.added) added")
            Text("·").foregroundStyle(FieldGuideTokens.hairline)
            Text("\(capture.session.tally.confirmed) confirmed")
            Text("·").foregroundStyle(FieldGuideTokens.hairline)
            Text("\(capture.session.pendingCount) pending")
            Spacer(minLength: FieldGuideTokens.Space.sm)
            if !capture.session.strays.isEmpty {
                Button("\(capture.session.strays.count) elsewhere", systemImage: "tray.full") {
                    showingStrays = true
                }
                .buttonStyle(.borderless)
                .foregroundStyle(FieldGuideTokens.warning)
            }
        }
        .font(.fieldGuideData)
        .foregroundStyle(FieldGuideTokens.graphite)
    }

    @ViewBuilder
    private var chips: some View {
        if capture.session.chips.isEmpty {
            if capture.session.location != nil {
                Text("Each read lands here with what Cubby did about it.")
                    .font(.fieldGuideLabel)
                    .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else {
            Panel(padding: 0, spacing: 0) {
                ForEach(Array(capture.session.chips.enumerated()), id: \.element.id) { index, chip in
                    if index > 0 { PanelDivider(inset: FieldGuideTokens.Space.lg + iconSlotWidth) }
                    ScanChipRow(chip: chip)
                }
            }
        }
    }

    @ViewBuilder
    private var missingReview: some View {
        if capture.location != nil {
            VStack(alignment: .leading, spacing: FieldGuideTokens.Space.sm) {
                Button("I got everything") { Task { await capture.checkMissing() } }
                    .disabled(capture.checkingMissing)
                if let error = capture.missingError {
                    Text(error).foregroundStyle(FieldGuideTokens.destructive)
                }
                if let missing = capture.missingBins {
                    Panel {
                        Eyebrow("Bins not seen")
                        Text(
                            missing.isEmpty
                                ? "Every movable bin was accounted for. Items are checked in a recount."
                                : "These bins are still recorded here. Review each one; unscanned items are not marked missing."
                        )
                        .font(.fieldGuideBody)
                        ForEach(missing, id: \.id) { bin in
                            VStack(alignment: .leading) {
                                Text(bin.name).font(.fieldGuideTitle)
                                HStack {
                                    Button("Move to Unknown") {
                                        Task { await capture.sendMissingToUnknown(bin.id) }
                                    }
                                    Menu("Move to…") {
                                        ForEach(
                                            capture.locations.filter {
                                                $0.id != capture.location?.id && $0.id != bin.id
                                            }
                                        ) { target in
                                            Button(target.name) {
                                                Task { await capture.moveMissing(bin.id, to: target.id) }
                                            }
                                        }
                                    }
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                        Button("Recount the items too", systemImage: "checklist") {
                            camera.countWrite = .recount
                        }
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
                LoadFailureView(title: "Couldn't load locations", message: message) {
                    await session.loadTree()
                }
            }
        }
        .task(id: ObjectIdentifier(session)) { await camera.prepareRecount() }
    }

    private var start: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: FieldGuideTokens.Space.md) {
                if let error = session.duplicatesError {
                    Label(
                        "Duplicate products are not marked: \(error)", systemImage: "exclamationmark.triangle"
                    )
                    .font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if let location = camera.capture.location {
                    Button {
                        Task { await camera.startRecount() }
                    } label: {
                        Label("Recount \(location.name)", systemImage: "checklist")
                            .font(.fieldGuideTitle)
                            .frame(maxWidth: .infinity, minHeight: FieldGuideTokens.touchTarget - 14)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(FieldGuideTokens.interaction)
                    .accessibilityIdentifier("camera.recount.start")
                } else {
                    Button(
                        "Choose a location to recount", systemImage: "mappin.and.ellipse",
                        action: pickLocation
                    )
                    .buttonStyle(.bordered)
                    .tint(FieldGuideTokens.interaction)
                }
                Text(
                    "Walks every stocked bin under the location. Decisions are staged per bin; nothing is saved until you finish that bin."
                )
                .font(.fieldGuideLabel)
                .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, FieldGuideTokens.Space.lg)
            .padding(.bottom, FieldGuideTokens.Space.lg)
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
        HStack(alignment: .top, spacing: FieldGuideTokens.Space.md) {
            Image(systemName: symbol)
                .font(.subheadline)
                .foregroundStyle(tint)
                .fieldGuideIconSlot()
                // Motion is a secondary cue only: the label and chip already spell the outcome out.
                .symbolEffect(.pulse, isActive: !reduceMotion && isPending)
                .symbolEffect(.bounce, options: .nonRepeating, isActive: !reduceMotion && isSettled)
            VStack(alignment: .leading, spacing: 2) {
                Text(chip.label)
                    .font(.fieldGuideBody)
                    .foregroundStyle(FieldGuideTokens.graphite)
                    .lineLimit(2)
                if case .failed(let message) = chip.status {
                    Text(message)
                        .font(.fieldGuideLabel)
                        .foregroundStyle(FieldGuideTokens.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: FieldGuideTokens.Space.sm)
            StatusChip(text: statusLabel, tone: chipTone)
        }
        .padding(.horizontal, FieldGuideTokens.Space.md)
        .padding(.vertical, FieldGuideTokens.Space.md)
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

    private var symbol: String {
        switch chip.status {
        case .pending: "circle.dotted"
        case .added: "plus.circle.fill"
        case .confirmed: "checkmark.circle"
        case .queued: "arrow.triangle.branch"
        case .failed: "exclamationmark.triangle.fill"
        }
    }

    private var chipTone: StatusChip.Tone {
        switch chip.status {
        case .pending: .neutral
        case .added: .positive
        case .confirmed: .neutral
        case .queued: .warning
        case .failed: .destructive
        }
    }

    private var tint: Color {
        switch chip.status {
        case .pending: FieldGuideTokens.graphiteSecondary
        case .added: FieldGuideTokens.positive
        case .confirmed: FieldGuideTokens.graphiteSecondary
        case .queued: FieldGuideTokens.warning
        case .failed: FieldGuideTokens.destructive
        }
    }
}

#Preview {
    @Previewable @State var appModel = PreviewFixtures.signedInModel()
    CountModePanel(
        camera: CameraModel(
            client: appModel.client, featurePrints: appModel.featurePrints, host: "preview",
            credentialKey: "preview")
    ) {}
    .environment(appModel)
}
