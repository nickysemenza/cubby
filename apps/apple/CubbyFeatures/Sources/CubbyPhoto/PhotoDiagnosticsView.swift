import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// Runs the same six-section debug report `cubby photo analyze` prints, on-device, for a single
/// photo already shown elsewhere in the app. Cancellation-safe: a stale run's result is dropped
/// by generation token rather than raced against a newer one.
@MainActor
@Observable
final class PhotoDiagnosticsModel {
    enum State {
        case idle
        case running(String)
        case ready(PhotoDiagnosticsReport)
        case failed(String)
    }

    private(set) var state: State = .idle
    private(set) var readyJSON: String?
    private var generation = 0
    private var task: Task<Void, Never>?

    func run(file: PhotoFile) {
        task?.cancel()
        generation += 1
        let generation = self.generation
        readyJSON = nil
        state = .running("Analyzing photo…")
        task = Task { [weak self] in
            guard let self else { return }
            do {
                let start = Date()
                let analysis = try await LocalPhotoAnalyzer().analyze(
                    PhotoAnalysisInput(
                        id: file.filename, file: file,
                        provenance: PhotoAnalysisProvenance(source: .files, filename: file.filename)))
                let analyzeMs = Date().timeIntervalSince(start) * 1000
                try Task.checkCancellation()
                let report = await PhotoDiagnostics.report(
                    analysis: analysis, file: file, includeFeaturePrintData: false, runSemantic: true,
                    analyzeMs: analyzeMs)
                try Task.checkCancellation()
                guard generation == self.generation else { return }
                self.readyJSON = DiagnosticJSON.encode(report)
                self.state = .ready(report)
            } catch is CancellationError {
                // A newer run (or the view disappearing) owns the visible state.
            } catch {
                guard generation == self.generation else { return }
                Diagnostics.report(error, context: "photos.diagnostics")
                // device-error-ok: on-device analysis
                self.state = .failed(error.localizedDescription)
            }
        }
    }

    func cancel() {
        generation += 1
        task?.cancel()
        task = nil
        readyJSON = nil
        state = .idle
    }
}

/// Renders as `Section`s meant to sit directly inside a caller's `List` (library preview, R2
/// image detail) — never its own `List`/`ScrollView`, so it composes with whatever navigation
/// chrome the host already has.
struct PhotoDiagnosticsView: View {
    let model: PhotoDiagnosticsModel
    var photo: PhotoAttachment? = nil

    var body: some View {
        switch model.state {
        case .idle:
            EmptyView()
        case .running(let stage):
            Section { LoadingIndicator(label: stage) }
        case .failed(let message):
            Section {
                Text(message).foregroundStyle(CubbyTokens.destructive)
            }
        case .ready(let report):
            if let photo {
                Section("Analyzed image") {
                    DiagnosticPhotoPreview(photo: photo, caption: "Preview of the image analyzed below.")
                }
            }
            PhotoDiagnosticsReportSections(report: report, json: model.readyJSON)
        }
    }
}

private struct PhotoDiagnosticsReportSections: View {
    let report: PhotoDiagnosticsReport
    let json: String?

    var body: some View {
        IdentitySection(report: report)
        EvidenceSection(
            title: "Classifications", items: report.classifications.map { ($0.identifier, $0.confidence) })
        EvidenceSection(
            title: "Recognized text", items: report.recognizedText.map { ($0.text, $0.confidence) })
        RoutingSection(report: report)
        FoundationModelsSection(report: report)
        TimingsSection(timings: report.timings)
        ExportSection(json: json)
    }
}

private struct IdentitySection: View {
    let report: PhotoDiagnosticsReport

    var body: some View {
        Section("Identity") {
            LabeledContent("Dimensions") {
                Text("\(report.file.width)×\(report.file.height) \(report.file.contentType)")
                    .font(Font.cubbyData)
            }
            LabeledContent("Captured") {
                if let date = report.file.capturedAt { DateDisplay(date: date) } else { Text("Unknown") }
            }
            LabeledContent("SHA-256") {
                Text(report.identity.sha256).font(Font.cubbyCode).lineLimit(1)
                    .truncationMode(.middle)
            }
            if let perceptualHash = report.identity.perceptualHash {
                LabeledContent("Perceptual hash") {
                    Text(perceptualHash).font(Font.cubbyCode)
                }
            }
            if let fingerprint = report.identity.sourceFingerprint {
                LabeledContent(
                    "Fingerprint aspect", value: String(format: "%.4f", fingerprint.aspectRatio))
            }
            LabeledContent("Feature print") {
                Text("\(report.featurePrint.revision) · \(report.featurePrint.bytes) bytes")
            }
        }
    }
}

/// Classifications and recognized text share this shape: a label plus a Vision confidence to
/// visualize as a thin bar, so a routing miss traced to weak evidence is obvious at a glance.
private struct EvidenceSection: View {
    let title: String
    let items: [(label: String, confidence: Double)]

    var body: some View {
        Section(title) {
            if items.isEmpty {
                Text("None").foregroundStyle(.secondary)
            }
            ForEach(items.stableKeyed { "\($0.label):\($0.confidence)" }) { entry in
                EvidenceRow(label: entry.value.label, confidence: entry.value.confidence)
            }
        }
    }
}

private struct EvidenceRow: View {
    let label: String
    let confidence: Double

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label).lineLimit(2)
            ConfidenceGauge(value: confidence)
        }
    }
}

/// Confidence as a system linear gauge beside its percentage, so the value never depends on the
/// fill color alone.
private struct ConfidenceGauge: View {
    let value: Double

    private var clamped: Double { max(0, min(1, value)) }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Gauge(value: clamped) { Text("Confidence") }
                .gaugeStyle(.accessoryLinearCapacity)
                .labelsHidden()
            Text(clamped, format: .percent.precision(.fractionLength(0)))
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Confidence")
        .accessibilityValue(Text(clamped, format: .percent.precision(.fractionLength(0))))
    }
}

private struct RoutingSection: View {
    let report: PhotoDiagnosticsReport

    var body: some View {
        Section("Routing policies") {
            ForEach(report.routing, id: \.entity) { verdict in
                RoutingVerdictRow(verdict: verdict)
            }
            LabeledContent("Suggested source") {
                if let key = report.suggestedSource {
                    Text("\(EntityCatalog[key].emoji) \(EntityCatalog[key].singular)")
                } else {
                    Text("None").foregroundStyle(.secondary)
                }
            }
        }
    }
}

private struct RoutingVerdictRow: View {
    let verdict: PhotoDiagnosticsReport.RoutingVerdict

    private var matchLine: String {
        guard let identifier = verdict.classifierIdentifier, let confidence = verdict.classifierConfidence
        else { return "no label matched" }
        let comparison = verdict.meetsMinimumScore ? "≥" : "<"
        return
            "\(identifier)  \(String(format: "%.3f", confidence)) \(comparison) \(String(format: "%.2f", verdict.minimumScore))"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text("\(verdict.emoji) \(EntityCatalog[verdict.entity].singular)")
                Spacer()
                if verdict.meetsMinimumScore {
                    Label("PASS", icon: .success)
                        .labelStyle(.iconOnly)
                        .foregroundStyle(CubbyTokens.positive)
                        .accessibilityLabel("Meets minimum score")
                }
            }
            Text(matchLine).font(.caption).foregroundStyle(.secondary)
            Text("wants: \(verdict.wantedLabels.joined(separator: ", "))")
                .font(.caption2).foregroundStyle(.secondary)
        }
    }
}

private struct FoundationModelsSection: View {
    let report: PhotoDiagnosticsReport

    var body: some View {
        Section("Foundation Models reranker") {
            LabeledContent("Availability", value: report.semanticModel)
            if let semantic = report.semantic {
                LabeledContent("Status", value: semantic.status)
                ForEach(
                    semantic.decisions.stableKeyed { "\($0.routeID ?? ""):\($0.explanation)" }
                ) { entry in
                    let decision = entry.value
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(decision.routeID ?? "No route").font(.subheadline)
                        Text(decision.explanation).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}

private struct TimingsSection: View {
    let timings: PhotoDiagnosticsReport.Timings

    var body: some View {
        Section("Timings") {
            LabeledContent("Analyze", value: "\(Int(timings.analyzeMs)) ms")
            if let semanticMs = timings.semanticMs {
                LabeledContent("Semantic", value: "\(Int(semanticMs)) ms")
            }
        }
    }
}

private struct ExportSection: View {
    let json: String?

    var body: some View {
        Section {
            Button("Copy JSON") {
                if let json { Clipboard.copy(json) }
            }
            .disabled(json == nil)
            if let json {
                ShareLink(item: json, preview: SharePreview("Photo diagnostics"))
            }
        }
    }
}

// MARK: - R2 image detail: server vs. device comparison

/// Downloads and re-analyzes an already-uploaded image's bytes on-device, then compares that
/// fresh run against whatever `photo-local-analysis` the server persisted at import time. A
/// backfill (recording the device run) is derived data, not a user decision — it runs
/// automatically whenever the server's stored analysis is missing or stale and the bytes still
/// match, never on a prompt.
@MainActor
@Observable
final class ImageDiagnosticsCompareModel {
    enum ServerNote: Equatable {
        case storedAtImport
        case savedJustNow
        case bytesDiffer

        var label: String {
            switch self {
            case .storedAtImport: "server (at import)"
            case .savedJustNow: "saved from this device just now"
            case .bytesDiffer: "bytes differ from the stored original"
            }
        }
    }

    private(set) var server: PhotoDiagnosticsReport?
    private(set) var device: PhotoDiagnosticsReport?
    private(set) var serverNote: ServerNote?
    private(set) var loading = false
    private(set) var error: String?
    private(set) var deviceError: String?
    private var task: Task<Void, Never>?

    func run(id: ImageCode, detail: ImageDetailOut, client: CubbyClient) {
        guard server == nil, device == nil, !loading else { return }
        loading = true
        error = nil
        deviceError = nil
        task = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            defer {
                // A cancelled request may finish after a replacement starts; only the active
                // uncancelled task releases its loading state and handle.
                if !Task.isCancelled {
                    self.loading = false
                    self.task = nil
                }
            }
            async let storedTask = Self.fetchStored(id: id, client: client)
            async let deviceTask = Self.analyzeDevice(detail: detail)
            let storedResult = await storedTask
            let deviceResult = await deviceTask
            guard !Task.isCancelled else { return }
            let deviceAnalysis: PhotoLocalAnalysis?
            switch deviceResult {
            case .success(let result):
                self.device = result.1
                deviceAnalysis = result.0
            case .failure(let error):
                self.deviceError = error.userMessage
                deviceAnalysis = nil
            }
            let stored: ImageAnalysisOutputValue?
            switch storedResult {
            case .success(let value):
                stored = value
            case .failure(let error):
                self.error = error.userMessage
                Diagnostics.report(error, context: "photos.diagnostics.storedAnalysis")
                return
            }
            if let stored,
                let file = Self.syntheticFile(
                    contentType: stored.contentType, size: detail.size, width: stored.width,
                    height: stored.height, capturedAt: stored.capturedAt, filename: detail.filename)
            {
                guard let analysis = PhotoLocalAnalysis(payload: stored) else {
                    self.error = "Couldn’t read the stored feature print or photo source."
                    return
                }
                let report = await PhotoDiagnostics.report(
                    analysis: analysis, file: file,
                    includeFeaturePrintData: false, runSemantic: false)
                guard !Task.isCancelled else { return }
                self.server = report
            }
            guard let deviceAnalysis else { return }
            await self.reconcile(
                id: id, detail: detail, stored: stored, deviceAnalysis: deviceAnalysis, client: client)
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
        loading = false
    }

    private static func fetchStored(
        id: ImageCode, client: CubbyClient
    ) async -> Result<ImageAnalysisOutputValue?, any Error> {
        do {
            return .success(try await client.imageAnalysis(id))
        } catch {
            return .failure(error)
        }
    }

    private enum DeviceFailure: LocalizedError {
        case missingURL
        case download(any Error)
        case analysis(any Error)

        var errorDescription: String? {
            switch self {
            case .missingURL: "This photo has no image URL."
            case .download(let error): "Couldn't download this photo. \(error.userMessage)"
            // device-error-ok: local file materialization and photo analysis
            case .analysis(let error): "Couldn't analyze this photo. \(error.localizedDescription)"
            }
        }
    }

    private static func analyzeDevice(detail: ImageDetailOut) async
        -> Result<(PhotoLocalAnalysis, PhotoDiagnosticsReport), DeviceFailure>
    {
        guard let url = detail.imageURL else { return .failure(.missingURL) }
        let data: Data
        do {
            (data, _) = try await URLSession.shared.data(from: url)
        } catch {
            return .failure(.download(error))
        }
        do {
            let file = try PhotoFile.materialize(
                data: data, filename: detail.filename, contentType: detail.contentType)
            let analysis = try await LocalPhotoAnalyzer().analyze(
                PhotoAnalysisInput(
                    id: detail.filename, file: file,
                    provenance: PhotoAnalysisProvenance(source: .files, filename: detail.filename)))
            try Task.checkCancellation()
            let report = await PhotoDiagnostics.report(
                analysis: analysis, file: file, includeFeaturePrintData: true, runSemantic: false)
            return .success((analysis, report))
        } catch {
            return .failure(.analysis(error))
        }
    }

    /// A `PhotoFile` describing the server's stored metadata rather than real bytes on disk — the
    /// URL is never read (`PhotoDiagnostics.report` only reads `PhotoFile`'s metadata fields), so a
    /// placeholder is safe here. `nil` on the rare stored metadata that fails `PhotoFile`'s own
    /// validation (e.g. a content type no longer supported); the caller then skips that column.
    private static func syntheticFile(
        contentType: String, size: Int, width: Int, height: Int, capturedAt: Date?, filename: String
    ) -> PhotoFile? {
        try? PhotoFile(
            url: URL(fileURLWithPath: "/dev/null"), filename: filename, contentType: contentType,
            size: size, width: width, height: height, capturedAt: capturedAt)
    }

    private func reconcile(
        id: ImageCode, detail: ImageDetailOut, stored: ImageAnalysisOutputValue?,
        deviceAnalysis: PhotoLocalAnalysis, client: CubbyClient
    ) async {
        let isStale = stored.map { $0.analysisVersion < PhotoLocalAnalysis.currentVersion } ?? true
        guard isStale else {
            serverNote = .storedAtImport
            return
        }
        guard let detailSha = detail.sha256, deviceAnalysis.sha256 == detailSha,
            detail.status == .uploaded
        else {
            if let detailSha = detail.sha256, deviceAnalysis.sha256 != detailSha {
                serverNote = .bytesDiffer
            }
            return
        }
        let payload = ImageAnalysisOutputValue(deviceAnalysis)
        do {
            let saved = try await client.recordImageAnalysis(id, payload)
            guard saved, !Task.isCancelled else { return }
            // The just-submitted payload is exactly what the device already analyzed — no need to
            // round-trip through a synthetic file to re-derive an identical report.
            self.server = self.device
            serverNote = .savedJustNow
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "photos.diagnostics")
        }
    }
}

struct ImageDiagnosticsCompareView: View {
    let model: ImageDiagnosticsCompareModel

    private var rows: [CompareRow] {
        [
            CompareRow(
                label: "SHA-256", server: model.server?.identity.sha256,
                device: model.device?.identity.sha256, isCode: true),
            CompareRow(
                label: "Classifications",
                server: model.server?.classifications.map(\.identifier).joined(separator: ", "),
                device: model.device?.classifications.map(\.identifier).joined(separator: ", ")),
            CompareRow(
                label: "Recognized text",
                server: model.server?.recognizedText.map(\.text).joined(separator: ", "),
                device: model.device?.recognizedText.map(\.text).joined(separator: ", ")),
            CompareRow(
                label: "Suggested source", server: Self.sourceLabel(model.server),
                device: Self.sourceLabel(model.device)),
        ]
    }

    var body: some View {
        if model.loading {
            Section { LoadingIndicator(label: "Analyzing photo…") }
        }
        if let error = model.error {
            Section { DiagnosticMessage(message: error).foregroundStyle(CubbyTokens.destructive) }
        }
        if let error = model.deviceError {
            Section { DiagnosticMessage(message: error).foregroundStyle(CubbyTokens.destructive) }
        }
        if model.server != nil || model.device != nil {
            let rows = rows
            // Differences and missing values first. Matching values remain available in disclosures.
            let ordered = rows.filter { $0.outcome != .same } + rows.filter { $0.outcome == .same }
            Section {
                ForEach(ordered, id: \.label) { $0 }
            } header: {
                Text("Local Vision comparison")
            } footer: {
                Text(summary(for: rows) + (model.serverNote.map { " " + $0.label } ?? ""))
            }
        }
    }

    private func summary(for rows: [CompareRow]) -> String {
        let differing = rows.filter { $0.outcome == .differs }.count
        let unknown = rows.filter { $0.outcome == .unknown }.count
        var parts: [String] = []
        if differing > 0 {
            parts.append("\(differing) \(differing == 1 ? "field differs" : "fields differ")")
        }
        if unknown > 0 { parts.append("\(unknown) not available on one side") }
        return parts.isEmpty ? "Stored and local analysis match." : parts.joined(separator: " · ") + "."
    }

    private static func sourceLabel(_ report: PhotoDiagnosticsReport?) -> String? {
        guard let report else { return nil }
        guard let key = report.suggestedSource else { return "" }
        return "\(EntityCatalog[key].emoji) \(EntityCatalog[key].singular)"
    }
}

/// One compared field. A match collapses to "Same" with the exact value disclosed; a difference
/// or a missing side stays expanded with both values labelled, never tint alone. A missing value
/// is "Not available", never treated as equal.
private struct CompareRow: View {
    enum Outcome { case same, differs, unknown }

    let label: String
    let server: String?
    let device: String?
    var isCode = false

    var outcome: Outcome {
        guard let server, let device else { return .unknown }
        return server == device ? .same : .differs
    }

    var body: some View {
        switch outcome {
        case .same:
            DisclosureGroup {
                let value = server.flatMap { $0.isEmpty ? nil : $0 }
                valueText(value ?? "None")
                copyButton(value)
            } label: {
                HStack {
                    Text(label)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Label("Same", icon: .equals).foregroundStyle(.secondary)
                }
            }
        case .differs, .unknown:
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack {
                    Text(label).font(.cubbyLabel)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Label(
                        outcome == .differs ? "Differs" : "Not available on one side",
                        icon: outcome == .differs ? .warning : .unknown
                    )
                    .font(.caption)
                    .foregroundStyle(outcome == .differs ? CubbyTokens.warning : .secondary)
                }
                #if os(macOS)
                    HStack(alignment: .top, spacing: CubbyTokens.Space.md) { columns }
                #else
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) { columns }
                #endif
            }
            .accessibilityElement(children: .contain)
        }
    }

    /// Mac compares side by side; the phone stacks so two long raw strings never share a line.
    @ViewBuilder private var columns: some View {
        CompareColumn(title: "Stored at import", value: server, isCode: isCode)
        CompareColumn(title: "Analyzed locally now", value: device, isCode: isCode)
    }

    private func valueText(_ value: String) -> some View {
        Text(value)
            .font(isCode ? .cubbyCode : .callout)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func copyButton(_ value: String?) -> some View {
        if let value {
            Button {
                Clipboard.copy(value)
            } label: {
                Label("Copy", icon: .copy)
                    .frame(
                        minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget,
                        alignment: .leading
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .font(.caption)
        }
    }
}

private struct CompareColumn: View {
    let title: String
    let value: String?
    var isCode = false

    /// Absent (no report on this side) and empty (analysed, nothing found) read differently.
    private var shown: String? { value?.isEmpty == false ? value : nil }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            Text(shown ?? (value == nil ? "Not available" : "None"))
                .font(isCode && shown != nil ? .cubbyCode : .callout)
                .foregroundStyle(shown == nil ? .secondary : .primary)
                .textSelection(.enabled)
            if let value = shown {
                Button {
                    Clipboard.copy(value)
                } label: {
                    Label("Copy", icon: .copy)
                        .labelStyle(.iconOnly)
                        .frame(
                            minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget,
                            alignment: .leading
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .font(.caption)
                .accessibilityLabel("Copy \(title.lowercased()) value")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
