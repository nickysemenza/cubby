import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// The Photos header's status line, reduced to data: what indicator to draw and what one line of
/// text to show, computed from plain inputs rather than read live off `PhotoLibraryStore`/
/// `PhotoMatchStore`/`BackgroundActivityCenter` inside a view body. That split is what makes the
/// precedence below unit-testable (`PhotoLibraryStatusTests`) without a live PhotoKit library, and
/// previewable without one either — a status-row `#Preview` just calls `derive(...)` on values it
/// wrote itself (see the bottom of this file).
struct PhotoLibraryStatus: Equatable {
    enum Indicator: Equatable {
        /// Nothing worth drawing — either everything is caught up, or the one thing worth saying
        /// (participation is off) is conveyed by the text alone.
        case none
        case indeterminate
        case determinate(Double)
        case warning
    }

    struct Inputs {
        let isParticipating: Bool
        let isLoadingLibrary: Bool
        let indexIsLoading: Bool
        let hasIndex: Bool
        let indexError: String?
        let coverage: String
        let scanStatus: String
        let activities: BackgroundActivityCenter.Slice
    }

    var indicator: Indicator
    /// `nil` means the status row is not rendered at all — the idle, fully-caught-up state.
    var text: String?
    /// Concatenates `scanStatus`, `coverage`, and the primary activity's own detail (when one is
    /// running) so a `.help()` hover or VoiceOver's accessibility value never loses information the
    /// single-line `text` had to drop to stay on one line.
    var detail: String

    /// First match wins. Order matters: an index error is worth surfacing even while participation
    /// is off (the user turned off automatic work, but a stale error is still a stale error), and
    /// "loading the local library" is more urgent than "still loading the remote index" since nothing
    /// else on screen is usable until PhotoKit finishes enumerating.
    static func derive(_ inputs: Inputs) -> PhotoLibraryStatus {
        let detail = [inputs.scanStatus, inputs.coverage, inputs.activities.primary?.detail]
            .compactMap { $0 }
            .joined(separator: " · ")
        if inputs.indexError != nil {
            return PhotoLibraryStatus(indicator: .warning, text: inputs.coverage, detail: detail)
        }
        if !inputs.isParticipating {
            return PhotoLibraryStatus(indicator: .none, text: "Automatic matching is off", detail: detail)
        }
        if inputs.isLoadingLibrary {
            return PhotoLibraryStatus(
                indicator: .indeterminate, text: "Loading photo library…", detail: detail)
        }
        if !inputs.hasIndex && inputs.indexIsLoading {
            return PhotoLibraryStatus(indicator: .indeterminate, text: "Checking Cubby…", detail: detail)
        }
        if !inputs.activities.isEmpty {
            let indicator: Indicator =
                inputs.activities.aggregateProgress.map(Indicator.determinate) ?? .indeterminate
            return PhotoLibraryStatus(indicator: indicator, text: inputs.activities.summary, detail: detail)
        }
        return PhotoLibraryStatus(indicator: .none, text: nil, detail: detail)
    }
}

extension PhotoLibraryStatus {
    /// The live status line, read from the stores at the call site.
    @MainActor static func live(_ appModel: AppModel) -> PhotoLibraryStatus {
        let library = appModel.photoLibrary
        let matches = appModel.photoMatches
        return .derive(
            Inputs(
                isParticipating: library.isParticipating,
                isLoadingLibrary: library.isLoadingLibrary,
                indexIsLoading: matches.isLoading,
                hasIndex: matches.hasIndex,
                indexError: matches.error,
                coverage: matches.coverage,
                scanStatus: library.scanStatus,
                activities: appModel.backgroundActivity.slice(BackgroundActivity.Kind.photoLibrary)))
    }

    /// Whether the toolbar ring shows: only while work runs or something failed.
    var showsRing: Bool {
        switch indicator {
        case .none: false
        case .indeterminate, .determinate, .warning: true
        }
    }

    /// Coarse toolbar-visibility check that avoids observing fast-ticking counters (`library.count`,
    /// `library.scannedCount`, `library.checked`, `matches.coverage`) so `CubbyPhotoPicker`'s
    /// toolbar is not re-evaluated on every photo-library progress tick (CUBBY-APPLE-3E).
    @MainActor static func showsRingLive(_ appModel: AppModel) -> Bool {
        let library = appModel.photoLibrary
        let matches = appModel.photoMatches
        if matches.error != nil { return true }
        if !library.isParticipating { return false }
        if library.isLoadingLibrary { return true }
        if !matches.hasIndex && matches.isLoading { return true }
        return !appModel.backgroundActivity.slice(BackgroundActivity.Kind.photoLibrary).isEmpty
    }
}

extension PhotoLibraryStages {
    @MainActor static func live(_ appModel: AppModel) -> [Stage] {
        let library = appModel.photoLibrary
        let matches = appModel.photoMatches
        return derive(
            Inputs(
                loadedAssetCount: library.count,
                totalAssetCount: library.totalAssetCount,
                isLoadingLibrary: library.isLoadingLibrary,
                indexIsLoading: matches.isLoading,
                indexHasIndex: matches.hasIndex,
                indexTotalCount: matches.totalCount,
                indexRemainingCount: matches.remainingCount,
                indexError: matches.error,
                isParticipating: library.isParticipating,
                isScanning: library.isScanning,
                scannedCount: library.scannedCount,
                checkedCount: library.checked.count,
                libraryCount: library.count,
                categories: appModel.photoClassificationSweep.map {
                    CategoriesInput(
                        isRunning: $0.isRunning, analysedCount: $0.analysedCount, totalCount: $0.totalCount)
                }))
    }
}

/// The picker's quiet toolbar status: a small ring while the library loads, Cubby is checked or
/// photos are analysed, a warning mark when a stage failed, and nothing once everything is caught
/// up. Its popover holds the stage details, the first-run device question and, for developers,
/// Copy Diagnostics. The caller decides visibility so no empty toolbar pill is drawn.
struct PhotoLibraryStatusRing: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showsDetails = false

    var body: some View {
        let status = PhotoLibraryStatus.live(appModel)
        Button {
            showsDetails = true
        } label: {
            Group {
                switch status.indicator {
                case .determinate(let value):
                    ProgressView(value: value).progressViewStyle(.circular)
                case .indeterminate:
                    ProgressView().progressViewStyle(.circular)
                case .warning:
                    Image(.warning).foregroundStyle(CubbyTokens.warning)
                case .none:
                    Image(appModel.participation.answeredAt == nil ? .info : .activity)
                }
            }
            .controlSize(.small)
            .frame(minWidth: 28, minHeight: 28)
        }
        .accessibilityLabel(status.text ?? "Photo library status")
        .accessibilityValue(status.detail)
        .accessibilityIdentifier("photos.status")
        // Keep the tooltip on the coarser `status.text` rather than `status.detail` so macOS
        // `NSToolbarItem` does not re-layout on every photo-count tick (CUBBY-APPLE-3E).
        .help(status.text ?? "Photo library status")
        .popover(isPresented: $showsDetails) {
            PhotoLibraryStatusPopover()
                .presentationCompactAdaptation(.popover)
        }
    }
}

private struct PhotoLibraryStatusPopover: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.developerOverlays) private var developerOverlays
    @ScaledMetric(relativeTo: .caption) private var barWidth = 44.0

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if appModel.participation.answeredAt == nil {
                    DeviceParticipationPrompt()
                    Divider()
                }
                PhotoLibraryStagePanel(
                    status: .live(appModel), stages: PhotoLibraryStages.live(appModel),
                    reduceMotion: reduceMotion, barWidth: barWidth, startsExpanded: true)
                if developerOverlays {
                    CopyDiagnosticsButton { PhotoLibraryDiagnostics.capture(appModel) }
                        .font(.caption)
                }
            }
            .padding(CubbyTokens.Space.md)
        }
        .frame(idealWidth: 340, idealHeight: 320)
    }
}

/// The once-per-install companion-work question, asked in the Photos status popover (which
/// opens on its own the first time Photos shows with full access) rather than at sign-in. Until
/// it is answered the master switch stays off; either answer sets `answeredAt`, so it does not
/// return. Settings › Advanced changes the answer later.
struct DeviceParticipationPrompt: View {
    @Environment(AppModel.self) private var appModel

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text("Help process photos on this device?").font(.headline)
            Text(
                "This device can match your library against Cubby, analyse photos in the background, and run companion image jobs. Change this anytime in Settings."
            )
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: CubbyTokens.Space.sm) {
                Button("Turn on") { appModel.setParticipation(automaticWork: true) }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("photos.participation.optIn")
                Button("Not now") { appModel.setParticipation(automaticWork: false) }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("photos.participation.optOut")
            }
        }
    }
}

/// One grid cell in the "Copy diagnostics" payload.
private struct PhotoGridDiagnosticEntry: Encodable {
    let localIdentifier: String
    let classifyMs: Double?
    let topLabel: String?
    let categories: [String]
}

/// The grid's "Copy diagnostics" payload, built only when the button is pressed: reading every
/// cell box from a body would subscribe the view to every cell's state.
private struct PhotoLibraryDiagnostics: Encodable {
    let library: PhotoLibraryStore.LoadDiagnostics
    let activities: [String]
    let cells: [PhotoGridDiagnosticEntry]

    @MainActor static func capture(_ appModel: AppModel) -> PhotoLibraryDiagnostics {
        let matches = appModel.photoMatches
        return PhotoLibraryDiagnostics(
            library: appModel.photoLibrary.loadDiagnostics,
            activities: appModel.backgroundActivity.slice(BackgroundActivity.Kind.photoLibrary)
                .activities.map { "\($0.title)\($0.detail.map { " · \($0)" } ?? "")" },
            cells: appModel.photoLibrary.months.flatMap(\.items).map { item in
                let state = matches.cellStateBox(for: item.id).state
                let categories: [String] =
                    if case .analysed(let categories) = state.analysis { categories } else { [] }
                return PhotoGridDiagnosticEntry(
                    localIdentifier: item.id, classifyMs: state.classifyMs, topLabel: state.topLabel,
                    categories: categories)
            })
    }
}

/// The stage panel's own layout, taking a `PhotoLibraryStatus` and a `[PhotoLibraryStages.Stage]`
/// rather than reading the live stores directly — every case is then
/// previewable from plain `derive(...)` calls, with no `PhotoLibraryStore`/`PhotoMatchStore`/
/// `PhotoClassificationSweep` instance in sight. One status line leads in every state, with
/// Details always available to reveal all four stage rows. A failed stage's row shows on its own
/// without opening the rest, so its raw message is never hidden.
struct PhotoLibraryStagePanel: View {
    let status: PhotoLibraryStatus
    let stages: [PhotoLibraryStages.Stage]
    let reduceMotion: Bool
    let barWidth: CGFloat
    var startsExpanded = false
    @State private var expanded = false
    @State private var eta = PhotoStageETA()

    /// The one line shown while collapsed: the derived status, else the first running stage so
    /// active work never reads as idle.
    private var summaryText: String? {
        if let text = status.text { return text }
        let running = stages.first { stage in
            if case .running = stage.state { return true }
            return false
        }
        guard let running else { return nil }
        return [running.label, running.caption(eta: etaText(for: running))]
            .compactMap { $0 }
            .joined(separator: " · ")
    }

    private var visibleStages: [PhotoLibraryStages.Stage] {
        expanded ? stages : stages.filter(\.isFailed)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            summaryRow
            ForEach(visibleStages) { stage in stageRow(stage) }
        }
        .onChange(of: stages, initial: true) { _, stages in eta.record(stages, at: .now) }
        .onAppear { if startsExpanded { expanded = true } }
    }

    private var summaryRow: some View {
        HStack(spacing: 6) {
            Group {
                statusIndicator
                if let summaryText {
                    Text(summaryText).font(.caption).monospacedDigit()
                }
            }
            // The status line is one element; the stage rows only join it once Details is open,
            // so a VoiceOver user is not read all four stages on every update.
            .accessibilityElement(children: .combine)
            .accessibilityValue(status.detail)
            .accessibilityAddTraits(.updatesFrequently)
            Spacer(minLength: 0)
            Button(expanded ? "Hide details" : "Details") {
                if reduceMotion { expanded.toggle() } else { withAnimation { expanded.toggle() } }
            }
            .buttonStyle(.borderless)
            .font(.caption)
            .accessibilityIdentifier("photos.stages.disclosure")
        }
        .foregroundStyle(.secondary)
        .help(status.detail)
    }

    @ViewBuilder private var statusIndicator: some View {
        switch status.indicator {
        case .none:
            EmptyView()
        case .indeterminate:
            ProgressView().controlSize(.small)
        case .determinate(let value):
            ProgressView(value: value)
                .frame(width: barWidth)
                .animation(reduceMotion ? nil : .default, value: value)
        case .warning:
            Image(.warning).foregroundStyle(CubbyTokens.destructive)
        }
    }

    /// A failure's raw message is never truncated, so it takes its own line under the stage
    /// label rather than squeezing beside it.
    private func stageRow(_ stage: PhotoLibraryStages.Stage) -> some View {
        Group {
            if stage.isFailed {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        stageGlyph(stage.state)
                        Text(stage.label).font(.caption)
                    }
                    trailingContent(for: stage)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(spacing: 6) {
                    stageGlyph(stage.state)
                    Text(stage.label).font(.caption)
                    Spacer(minLength: 0)
                    trailingContent(for: stage)
                }
            }
        }
        .foregroundStyle(.secondary)
        .help(stageHelp(stage))
    }

    @ViewBuilder private func stageGlyph(_ state: PhotoLibraryStages.State) -> some View {
        switch state {
        case .done:
            Image(.success).foregroundStyle(.green)
        case .running(let value, let total):
            if let value, let total, total > 0 {
                ProgressView(value: value, total: total)
                    .frame(width: barWidth)
                    .animation(reduceMotion ? nil : .default, value: value)
            } else {
                ProgressView().controlSize(.small)
            }
        case .waiting:
            Image(.pending).foregroundStyle(.secondary)
        case .off:
            Image(.excluded).foregroundStyle(.secondary)
        case .failed:
            Image(.warning).foregroundStyle(CubbyTokens.destructive)
        }
    }

    @ViewBuilder private func trailingContent(for stage: PhotoLibraryStages.Stage) -> some View {
        switch stage.state {
        case .off(let reason):
            Text(reason).font(.caption2)
        case .failed(let message):
            Text(message).font(.caption2).foregroundStyle(CubbyTokens.destructive)
                .fixedSize(horizontal: false, vertical: true)
        default:
            if let caption = stage.caption(eta: etaText(for: stage)) {
                if stage.id == "local" {
                    Text(caption).font(.caption).monospacedDigit()
                        .accessibilityIdentifier("photos.loading.debug")
                } else {
                    Text(caption).font(.caption).monospacedDigit()
                }
            }
        }
    }

    private func etaText(for stage: PhotoLibraryStages.Stage) -> String? {
        guard case .running = stage.state else { return nil }
        return eta.remaining(for: stage.id, at: .now).map(PhotoStageETA.format)
    }

    private func stageHelp(_ stage: PhotoLibraryStages.Stage) -> String {
        switch stage.state {
        case .done: return "\(stage.label): done" + (stage.caption().map { " (\($0))" } ?? "")
        case .running: return "\(stage.label): in progress" + (stage.caption().map { " (\($0))" } ?? "")
        case .waiting: return "\(stage.label): waiting"
        case .off(let reason): return "\(stage.label): \(reason)"
        case .failed(let message): return "\(stage.label): \(message)"
        }
    }
}
