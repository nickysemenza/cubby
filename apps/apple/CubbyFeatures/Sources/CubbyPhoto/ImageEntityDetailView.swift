import CoreLocation
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import Foundation
import MapKit
import SwiftUI

/// One image: the photo, its owning records, and its analysis diagnostics.
package struct ImageEntityDetailView: View {

    package let id: ImageCode
    @Environment(AppModel.self) private var appModel
    @Environment(\.developerOverlays) private var developerOverlays
    @State private var detail: ImageDetailOut?
    @State private var row: EntityRow?
    @State private var quality: DetailQualityModel?
    @State private var error: String?
    @State private var diagnostics = ImageDiagnosticsCompareModel()
    @State private var processing = ImageProcessingHistoryModel()
    @State private var showingAllAnalyses = false
    @State private var latestLoad = 0

    package init(id: ImageCode) {
        self.id = id
    }

    package var body: some View {
        List {
            if let detail, let row {
                ImageQualitySection(
                    row: row,
                    quality: quality,
                    reload: { await quality?.load(row: row, showingChecklist: true) }
                )
                .detailContentsAnchor("quality")
                PhotoTab(
                    detail: detail, row: row, appModel: appModel, onChanged: { Task { await load() } },
                    processing: processing,
                    retryProcessing: { await processing.load(id: id, client: appModel.client) },
                    showingAllAnalyses: $showingAllAnalyses
                )
                if developerOverlays {
                    Section("Developer overlays") {
                        DevOverlayText(ImageDiagnostics.compareCaption(diagnostics))
                    }
                }
                if let url = detail.imageURL {
                    Section("Image being compared") {
                        DiagnosticPhotoPreview(
                            photo: .init(
                                id: id.rawValue, filename: detail.filename, source: .remote(url)),
                            caption:
                                "Local Vision comparison of Cubby's display rendition. This is separate from cloud and companion image processing."
                        )
                    }
                }
                Text("Diagnostics").font(.headline).accessibilityAddTraits(.isHeader)
                    .detailContentsHeader().detailContentsAnchor("diagnostics")
                Section {
                    if diagnostics.loading {
                        Button("Cancel diagnostics") { diagnostics.cancel() }
                    } else if diagnostics.server == nil, diagnostics.device == nil {
                        Text("Run diagnostics to compare local Vision results with the stored analysis.")
                            .foregroundStyle(.secondary)
                        Button("Run diagnostics", systemImage: CubbyIcon.scan.systemName) {
                            diagnostics.run(id: id, detail: detail, client: appModel.client)
                        }
                        .accessibilityIdentifier("image.diagnostics.run")
                    }
                }
                ImageDiagnosticsCompareView(model: diagnostics)
                ContinuousDetailSection(title: "Stored record") {
                    StoredRecordView(entity: .image, raw: row.raw)
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
                .detailContentsAnchor("stored-record")
            } else if let error {
                LoadFailureView(title: "image", message: error) { await load() }
            } else {
                LoadingIndicator(label: "Loading image")
            }
        }
        .modifier(
            DetailContentsNavigation(entries: [
                .init(id: "quality", title: "Quality", group: "Image"),
                .init(id: "photo", title: "Preferred representation", group: "Image"),
                .init(id: "compare-representations", title: "Compare representations", group: "Image"),
                .init(id: "preferred-description", title: "Preferred description", group: "Image"),
                .init(id: "ai-history", title: "AI history", group: "Image"),
                .init(id: "suggestions", title: "Suggestions when assigned", group: "Image"),
                .init(id: "processing-jobs", title: "Processing jobs", group: "Image"),
                .init(id: "provenance", title: "Provenance", group: "Image"),
                .init(id: "in-libraries", title: "In libraries", group: "Image"),
                .init(id: "used-in", title: "Used in", group: "Image"),
                .init(id: "diagnostics", title: "Diagnostics", group: "Image"),
                .init(id: "stored-record", title: "Stored record", group: "Image"),
            ])
        )
        .cubbyDetailDensity()
        .navigationTitle(detail?.filename ?? "Image")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .navigationDestination(for: Route.self) { route in
            RouteDestinationView(route: route)
        }
        .toolbar {
            ToolbarItem { ShareLink(item: appModel.webHandoff.url(.record(key: .image, id: id.rawValue))) }
            ToolbarItem {
                CopyDiagnosticsButton {
                    ImageDetailDiagnostics(
                        id: id.rawValue,
                        preferredRepresentation: detail?.imageURL?.absoluteString,
                        preferredDescription: processing.confirmation?.description
                            ?? processing.preferred?.result.description,
                        serverSha256: diagnostics.server?.identity.sha256,
                        deviceSha256: diagnostics.device?.identity.sha256,
                        serverPerceptualHash: diagnostics.server?.identity.perceptualHash,
                        devicePerceptualHash: diagnostics.device?.identity.perceptualHash)
                }
            }
        }
        .task(id: "\(appModel.host):\(id.rawValue)") { await load() }
        .reloadsForImageChanges {
            $0.concerns(id.rawValue)
        } reload: {
            await load()
        }
        .sheet(isPresented: $showingAllAnalyses) {
            NavigationStack {
                ImageAnalysisHistoryView(id: id, model: processing, client: appModel.client)
                    .navigationTitle("Description history")
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { showingAllAnalyses = false }
                        }
                    }
            }
        }
        .onDisappear { diagnostics.cancel() }
    }

    private func load() async {
        error = nil
        latestLoad += 1
        let current = latestLoad
        do {
            async let loadedRow = appModel.client.row(EntityCatalog[.image], id: id.rawValue)
            async let analyses = processing.load(id: id, client: appModel.client)
            guard let resolvedRow = try await loadedRow else {
                throw DecodingError.dataCorrupted(
                    .init(codingPath: [], debugDescription: "Image detail returned null"))
            }
            let detail = try resolvedRow.decode(ImageDetailOut.self)
            let subject = EntityRef(entity: .image, id: resolvedRow.id)
            let qualityModel: DetailQualityModel
            if let existing = quality, existing.subject == subject {
                qualityModel = existing
            } else {
                qualityModel = DetailQualityModel(subject: subject, client: appModel.client)
            }
            if current == latestLoad {
                self.detail = detail
                self.row = resolvedRow
                self.quality = qualityModel
                async let loadQuality: Void = qualityModel.load(
                    row: resolvedRow, showingChecklist: true)
                await analyses
                await loadQuality
            } else {
                await analyses
            }
        } catch {
            self.error = error.userMessage
            Diagnostics.report(error, context: "photos.imageDetail")
        }
    }
}

private struct ImageQualitySection: View {
    let row: EntityRow
    let quality: DetailQualityModel?
    let reload: @MainActor () async -> Void
    @State private var showingChecklist = false

    private var published: QualityScore? {
        quality?.score ?? QualityScore(row: row.raw)
    }

    private var hidingStaleScore: Bool {
        quality?.score == nil
            && FieldEnvelope.of(row.raw, key: DetailQualityModel.fieldKey)?.isUpdating == true
            && published?.score != nil
            && published?.totalWeight == 0
    }

    private var headerLabel: String {
        if hidingStaleScore {
            return "Updating"
        }
        if let published, published.score != nil {
            return "Quality \(published.figure)/100"
        }
        if let blankSummary = published?.blankSummary, !blankSummary.isEmpty {
            return blankSummary
        }
        return published?.blankReason ?? "Not checked"
    }

    private var counts: String? {
        guard !hidingStaleScore, let published else { return nil }
        let parts = [
            published.fraction.map { "\($0) checks passed" },
            published.exemptText,
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        ContinuousDetailSection(title: "Quality") {
            DisclosureGroup(isExpanded: $showingChecklist) {
                checklistBody
                    .padding(.top, CubbyTokens.Space.xs)
                    .accessibilityIdentifier("recordPage.checklist")
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack {
                        Text(headerLabel)
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                        Spacer(minLength: CubbyTokens.Space.sm)
                        Label("Checklist", icon: .info)
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                    if let counts {
                        Text(counts)
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    if !hidingStaleScore, let segments = published?.segments, !segments.isEmpty {
                        SegmentedScoreBar(segments: segments, label: "Quality checks")
                            .accessibilityHidden(true)
                    }
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
                .accessibilityIdentifier("recordPage.header.score")
            }
            .onChange(of: showingChecklist) { _, expanded in
                guard expanded, quality?.checkCount == nil, quality?.error == nil else { return }
                Task { await reload() }
            }
        }
    }

    @ViewBuilder
    private var checklistBody: some View {
        if let breakdown = quality?.breakdown {
            let score = quality?.score ?? QualityScore(breakdown: breakdown)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if score.totalWeight > 0 {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(
                            "\(ValueFormat.count(score.earnedWeight)) of \(ValueFormat.count(score.totalWeight)) points"
                        )
                        .font(.subheadline.monospacedDigit())
                        if score.halved {
                            Text("An open essential check halves the score.").font(.footnote)
                        }
                        if let cap = score.scoreCap {
                            Text("Score capped at \(ValueFormat.count(cap)).").font(.footnote)
                        }
                    }
                }
                if score.score == nil {
                    let blankHeading = score.blankSummary ?? score.blankReason
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(blankHeading).font(.subheadline.weight(.semibold))
                        if !breakdown.summary.isEmpty, breakdown.summary != blankHeading {
                            Text(breakdown.summary)
                                .font(.footnote)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                        }
                    }
                } else if breakdown.checks.isEmpty {
                    Text(breakdown.summary)
                        .font(.footnote)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                if !breakdown.checks.isEmpty {
                    checkGroup("Missing", checks: breakdown.checks.filter { $0.state == .gap })
                    checkGroup(
                        "Passed", checks: breakdown.checks.filter { $0.state == .satisfied })
                    checkGroup(
                        "Exempt", checks: breakdown.checks.filter { $0.state == .excepted })
                    checkGroup(
                        "Other checks",
                        checks: breakdown.checks.filter {
                            $0.state != .gap && $0.state != .satisfied && $0.state != .excepted
                        })
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else if let error = quality?.error {
            InlineLoadFailure(message: error, retry: reload)
        } else if quality != nil, quality?.checkCount == nil {
            LoadingIndicator(label: "Loading checklist")
        } else {
            Text(headerLabel)
                .font(.footnote)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    @ViewBuilder
    private func checkGroup(_ title: String, checks: [ExplainedQualityCheck]) -> some View {
        if !checks.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader(title, style: .group)
                ForEach(checks.sorted { $0.exceptionRank < $1.exceptionRank }, id: \.check) { check in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(check.label).font(.subheadline.weight(.semibold))
                        let points =
                            check.weight == 1
                            ? "1 point" : "\(ValueFormat.count(check.weight)) points"
                        Text("\(check.weightLabel) · \(points) · \(check.stateLabel)")
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                        if let detail = checkDetail(check) {
                            Text(detail)
                        }
                    }
                    .font(.footnote)
                }
            }
        }
    }

    private func checkDetail(_ check: ExplainedQualityCheck) -> String? {
        if check.state == .gap || check.state == .excepted {
            let activeNote =
                check.exception?.state == .active
                ? check.exception?.note.trimmingCharacters(in: .whitespacesAndNewlines) : nil
            if let activeNote, !activeNote.isEmpty {
                return activeNote
            }
        }
        let description = check.description.trimmingCharacters(in: .whitespacesAndNewlines)
        return description.isEmpty ? nil : description
    }
}

private struct PhotoTab: View {
    let detail: ImageDetailOut
    let row: EntityRow
    let appModel: AppModel
    /// Reloads the image after a verb on its sections changed it.
    let onChanged: () -> Void
    let processing: ImageProcessingHistoryModel
    let retryProcessing: @MainActor () async -> Void
    @Binding var showingAllAnalyses: Bool

    var body: some View {
        let record = row.raw
        ContinuousDetailSection(title: "Preferred representation") {
            if let url = detail.imageURL {
                ZoomablePhoto(
                    url: url, id: detail.id.rawValue, filename: detail.filename
                )
                LabeledContent(
                    "Showing",
                    value: record.pathText("representations.preferredKind")?.capitalized ?? "Unavailable")
            } else {
                Text("No image representation").foregroundStyle(.secondary)
                    .preference(key: DetailSectionEmpty.self, value: true)
            }
            ImageAssignmentButton(detail: detail, onChanged: onChanged)
                .id(detail.id)
        }.detailContentsAnchor("photo")
        ContinuousDetailSection(title: "Compare representations") {
            if let original = detail.originalImageURL, let transparent = detail.transparentImageURL {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
                        representation(title: "Original", url: original)
                        representation(title: "Cutout", url: transparent)
                    }
                    VStack(spacing: CubbyTokens.Space.md) {
                        representation(title: "Original", url: original)
                        representation(title: "Cutout", url: transparent)
                    }
                }
            } else {
                Text("No alternative representation").foregroundStyle(.secondary)
                    .preference(key: DetailSectionEmpty.self, value: true)
            }
        }.detailContentsAnchor("compare-representations")
        LabeledContent("Image", value: detail.id.rawValue)
        ContinuousDetailSection(title: "Preferred description") {
            if let error = processing.statusError {
                InlineLoadFailure(message: error, isRetrying: processing.loading, retry: retryProcessing)
            } else if let confirmation = processing.confirmation {
                Text(confirmation.description)
                switch confirmation.owner {
                case .some(.correction(let owner)):
                    LabeledContent("Authority", value: "Automatic correction")
                        .font(.caption)
                    DisclosureGroup("Correction evidence") {
                        Text("Applied from your confirmed description for identical image content.")
                        LabeledContent("Application receipt", value: owner.sourceApplicationFeedbackId)
                            .font(.caption.monospaced()).textSelection(.enabled)
                    }
                case .some(.member), .none:
                    LabeledContent("Authority", value: "Your confirmation").font(.caption)
                case .some(.unrecognized):
                    Text("Unrecognized confirmation authority").foregroundStyle(.secondary)
                }
            } else if let analysis = processing.preferred {
                Text(analysis.result.description)
                LabeledContent("Provider", value: "\(analysis.provider) · \(analysis.model)")
                    .font(.caption)
            } else if processing.loading {
                LoadingIndicator(label: "Loading AI description")
            } else {
                Text("No AI description yet").foregroundStyle(.secondary)
                    .preference(key: DetailSectionEmpty.self, value: true)
            }
        }.detailContentsAnchor("preferred-description")
        ContinuousDetailSection(title: "AI history") {
            let history = processing.entries
            if let error = processing.historyError {
                InlineLoadFailure(message: error, isRetrying: processing.loading, retry: retryProcessing)
            } else if history.isEmpty, processing.loading {
                LoadingIndicator(label: "Loading AI history")
            } else if history.isEmpty {
                Text("No AI history").foregroundStyle(.secondary)
                    .preference(key: DetailSectionEmpty.self, value: true)
            }
            ForEach(history.prefix(10).stableKeyed { String(describing: $0) }) { item in
                ImageAnalysisHistoryRow(entry: item.value)
            }
            if processing.total > 10 {
                Button("View all \(processing.total)") { showingAllAnalyses = true }
            }
        }.detailContentsAnchor("ai-history")
        ContinuousDetailSection(title: "Suggestions when assigned") {
            ImageSuggestionSnapshotRows(snapshot: detail.suggestionSnapshot.valueIfPresent ?? nil)
        }.detailContentsAnchor("suggestions")
        ContinuousDetailSection(title: "Processing jobs") {
            // Image jobs are a generic entity; this opens their list filtered to this Image.
            NavigationLink(
                value: Route.entityList(
                    .imageJob,
                    filters: EntityFilterState(
                        entity: .imageJob, urlFilters: ["imageId": detail.id.rawValue]))
            ) {
                Label("Image jobs", icon: .imageJob)
            }
        }.detailContentsAnchor("processing-jobs")
        ContinuousDetailSection(title: "Provenance") {
            ProvenanceRows(detail: detail, record: record)
        }.detailContentsAnchor("provenance")
        ContinuousDetailSection(title: "In libraries") {
            if let value = record.recordValue("sightings"),
                let sightings = try? value.decoded([ImageSightingOut].self)
            {
                if sightings.isEmpty {
                    Text("No library sightings").foregroundStyle(.secondary)
                        .preference(key: DetailSectionEmpty.self, value: true)
                }
                ForEach(
                    sightings.stableKeyed {
                        "\($0.ownerName ?? ""):\($0.deviceName ?? ""):\(($0.capturedAt ?? $0.observedAt).timeIntervalSinceReferenceDate)"
                    }
                ) { item in
                    let sighting = item.value
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(
                            "\(sighting.ownerName ?? "Unknown owner") · \(sighting.deviceName ?? "Unknown device")"
                        )
                        DateDisplay(date: sighting.capturedAt ?? sighting.observedAt)
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            } else {
                Text(FieldEnvelope.missingLabel)
                    .foregroundStyle(.secondary)
                FieldValueStatus(
                    raw: .object(["fields": .object(["sightings": record["fields"]?["sightings"] ?? .null])]))
            }
        }.detailContentsAnchor("in-libraries")
        ContinuousDetailSection(title: "Used in") {
            ReportDetailSlot(
                slot: .imageAssociations, id: detail.id.rawValue,
                host: ReportHost(entity: .image, row: row, onChanged: onChanged))
        }.detailContentsAnchor("used-in")
    }

    private func representation(title: String, url: URL) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            ZoomablePhoto(url: url, id: "\(detail.id.rawValue)-\(title)", filename: detail.filename)
                .frame(maxHeight: 280)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

@Observable
@MainActor
private final class ImageProcessingHistoryModel {
    private(set) var analyses: [ImageDescriptionAnalysis] = []
    private(set) var currentAnalyses: [ImageDescriptionAnalysis] = []
    private(set) var confirmation: ImageDescriptionCorrection?
    private(set) var unparsed: [UnparsedImageAnalysis] = []
    private(set) var total = 0
    private(set) var nextCursor: String?
    private(set) var loading = false
    private(set) var statusError: String?
    private(set) var historyError: String?
    private(set) var retryHistoryFromStart = true
    private var loadedID: ImageCode?
    private var queuedID: ImageCode?
    var preferred: ImageDescriptionAnalysis? {
        currentAnalyses.first(where: \.preferred) ?? currentAnalyses.first
    }
    var entries: [ImageAnalysisHistoryEntry] {
        (analyses.map(ImageAnalysisHistoryEntry.parsed)
            + unparsed.map(ImageAnalysisHistoryEntry.unparsed))
            .sorted { $0.createdAt > $1.createdAt }
    }

    func load(id: ImageCode, client: CubbyClient, reset: Bool = true) async {
        guard !loading else {
            // The read in flight may predate the change that asked for this one.
            if reset { queuedID = id }
            return
        }
        loading = true
        await read(id: id, client: client, reset: reset)
        loading = false
        if let next = queuedID {
            queuedID = nil
            await load(id: next, client: client)
        }
    }

    private func read(id: ImageCode, client: CubbyClient, reset: Bool) async {
        if reset, loadedID != id {
            loadedID = id
            analyses = []
            currentAnalyses = []
            confirmation = nil
            unparsed = []
            total = 0
            nextCursor = nil
            historyError = nil
            statusError = nil
        }
        if reset {
            async let status: Void = readStatus(id: id, client: client)
            await readHistory(id: id, client: client, reset: true)
            await status
        } else {
            await readHistory(id: id, client: client, reset: false)
        }
    }

    private func readStatus(id: ImageCode, client: CubbyClient) async {
        do {
            let current = try await client.imageProcessingStatus(.init(id: id))
            try Task.checkCancellation()
            currentAnalyses = current.analyses
            confirmation = current.correction
            statusError = nil
        } catch {
            guard !error.isCancellation, !Task.isCancelled else { return }
            statusError = error.userMessage
            Diagnostics.report(error, context: "photos.imageProcessingStatus")
        }
    }

    private func readHistory(id: ImageCode, client: CubbyClient, reset: Bool) async {
        do {
            let page = try await client.imageAnalyses(
                .init(id: id, cursor: reset ? nil : nextCursor, limit: reset ? 10 : 20))
            try Task.checkCancellation()
            analyses = reset ? page.items : analyses + page.items
            unparsed = reset ? page.unparsed : unparsed + page.unparsed
            total = page.total
            nextCursor = page.nextCursor
            historyError = nil
        } catch {
            guard !error.isCancellation, !Task.isCancelled else { return }
            historyError = error.userMessage
            retryHistoryFromStart = reset
            Diagnostics.report(error, context: "photos.imageAnalysisHistory")
        }
    }
}

private typealias UnparsedImageAnalysis = ImageAnalysisHistoryOutputUnparsedItem

private enum ImageAnalysisHistoryEntry {
    case parsed(ImageDescriptionAnalysis)
    case unparsed(UnparsedImageAnalysis)

    var createdAt: Date {
        switch self {
        case .parsed(let analysis): analysis.createdAt
        case .unparsed(let analysis): analysis.createdAt
        }
    }
}

private struct ImageAnalysisRow: View {
    let analysis: ImageDescriptionAnalysis

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text(analysis.result.description).lineLimit(3)
                if analysis.preferred { Image(.verified).symbolVariant(.fill).foregroundStyle(.tint) }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("\(analysis.provider) · \(analysis.model)")
                DateDisplay(date: analysis.createdAt)
            }
            .font(.caption).foregroundStyle(.secondary)
            Text("Cutout: \(analysis.result.cutoutEligibility.rawValue)")
                .font(.caption).foregroundStyle(.secondary)
        }
    }
}

private struct ImageAnalysisHistoryRow: View {
    let entry: ImageAnalysisHistoryEntry

    var body: some View {
        switch entry {
        case .parsed(let analysis):
            ImageAnalysisRow(analysis: analysis)
        case .unparsed(let analysis):
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Unsupported historical result").font(.subheadline.weight(.medium))
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("\(analysis.provider ?? "Unknown provider") · \(analysis.model ?? "Unknown model")")
                    DateDisplay(date: analysis.createdAt)
                }
                .font(.caption).foregroundStyle(.secondary)
                LabeledContent("Prompt version", value: analysis.promptVersion)
                if let revision = analysis.resultSchemaRevision {
                    LabeledContent("Result schema", value: String(revision))
                }
                Text(analysis.reason).foregroundStyle(CubbyTokens.destructive)
                Text(analysis.rawResultJson)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
            }

        }
    }
}

private struct ImageAnalysisHistoryView: View {
    let id: ImageCode
    let model: ImageProcessingHistoryModel
    let client: CubbyClient

    var body: some View {
        List {
            ForEach(model.entries.stableKeyed { String(describing: $0) }) { item in
                ImageAnalysisHistoryRow(entry: item.value)
            }
            if let error = model.historyError {
                InlineLoadFailure(message: error, isRetrying: model.loading) {
                    await model.load(id: id, client: client, reset: model.retryHistoryFromStart)
                }
            } else if model.nextCursor != nil {
                Button("Load more") {
                    Task {
                        await model.load(id: id, client: client, reset: false)
                    }
                }
            }
        }
    }
}

private struct ZoomablePhoto: View {
    let url: URL
    let id: String
    let filename: String
    @State private var scale = 1.0

    var body: some View {
        PhotoAttachmentImage(
            photo: PhotoAttachment(id: id, filename: filename, source: .remote(url)),
            renderedWidth: nil
        )
        .scaleEffect(scale)
        .frame(maxWidth: .infinity, maxHeight: 420)
        .clipped()
        .contentShape(.rect)
        .gesture(
            MagnifyGesture().onChanged { value in
                scale = min(5, max(1, value.magnification))
            }
        )
        .onTapGesture(count: 2) { scale = scale > 1 ? 1 : 2 }
        .accessibilityLabel(filename)
        .accessibilityValue(scale > 1 ? "Zoomed in" : "")
        .accessibilityAddTraits(.isImage)
        // Pinch and double-tap are gesture-only; this is their assistive equivalent.
        .accessibilityAction(named: scale > 1 ? "Zoom out" : "Zoom in") { scale = scale > 1 ? 1 : 2 }
    }
}

/// Developer overlays: server vs. device sha256/pHash, read from whichever
/// `ImageDiagnosticsCompareModel` results are already loaded (the continuous detail having been
/// visited this session) — never triggers a device analysis just for this caption.
private enum ImageDiagnostics {
    static func compareCaption(_ model: ImageDiagnosticsCompareModel) -> String {
        guard model.server != nil || model.device != nil else {
            return "Local Vision comparison: not run"
        }
        let server = model.server?.identity.sha256.prefix(12) ?? "—"
        let device = model.device?.identity.sha256.prefix(12) ?? "—"
        let serverHash = model.server?.identity.perceptualHash ?? "—"
        let deviceHash = model.device?.identity.perceptualHash ?? "—"
        return
            "Local Vision: sha256 stored \(server) · current \(device) — pHash stored \(serverHash) · current \(deviceHash)"
    }
}

/// The "Copy diagnostics" payload for Image detail.
private struct ImageDetailDiagnostics: Encodable {
    let id: String
    let preferredRepresentation: String?
    let preferredDescription: String?
    let serverSha256: String?
    let deviceSha256: String?
    let serverPerceptualHash: String?
    let devicePerceptualHash: String?
}

/// The "Provenance" section's rows: capture date/place/attribution, plus a small non-interactive
/// map when a location is known. Detail-only data (`ImageDetailOut`, not the list projection).
private struct ProvenanceRows: View {
    let detail: ImageDetailOut
    let record: JSONValue

    var body: some View {
        if let capturedAt = detail.capturedAt {
            LabeledContent(
                "Captured",
                value: DatePresentation.captureTimestamp(
                    capturedAt, offsetMinutes: detail.capturedAtOffsetMinutes))
        }
        if let placeName = detail.capturePlaceName {
            LabeledContent("Place", value: placeName)
        }
        if let capturedByName = record.pathText("capturedByName") {
            LabeledContent("Captured by", value: capturedByName)
        }
        if let captureDeviceLabel = detail.captureDeviceLabel {
            LabeledContent("Device", value: captureDeviceLabel)
        }
        LabeledContent("Source") {
            HStack(spacing: CubbyTokens.Space.xs) {
                ProvenanceBadge(text: Self.sourceLabel(detail.source.rawValue))
                ProvenanceBadge(text: Self.attributionLabel(detail.captureAttribution))
            }
        }
        // The server words the evidence (`display.detailLabelPath`); nothing here re-joins it.
        if let evidence = record.pathText("provenanceEvidenceLabel") {
            LabeledContent("Evidence", value: evidence)
        }
        if let location = detail.captureLocation {
            ProvenanceMapRow(location: location)
                .listRowInsets(EdgeInsets())
        }
    }

    private static func sourceLabel(_ source: String) -> String {
        switch source {
        case "own": "Own"
        case "catalog": "Catalog"
        case "unknown": "Unknown"
        case "screenshot": "Screenshot"
        default: "Unsupported source (\(source))"
        }
    }

    private static func attributionLabel(_ attribution: ImageCaptureAttribution) -> String {
        switch attribution {
        case .none: "No attribution"
        case .derived: "Derived"
        case .ambiguous: "Ambiguous"
        case .confirmed: "Confirmed"
        case .unrecognized(let raw): "Unsupported attribution (\(raw))"
        }
    }
}

/// A small pill label for the Provenance section's source/attribution badges.
private struct ProvenanceBadge: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.cubbyLabel)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                    .fill(CubbyTokens.well)
            )
            .foregroundStyle(CubbyTokens.graphiteSecondary)
    }
}

/// A capped-height, non-interactive map so it never fights the surrounding List's scroll gesture
/// — a tap opens the location in Maps instead. Detail output only (`ImageCaptureLocation` never
/// appears on a list projection).
private struct ProvenanceMapRow: View {
    let location: ImageCaptureLocation
    @Environment(\.openURL) private var openURL

    private var coordinate: CLLocationCoordinate2D {
        CLLocationCoordinate2D(latitude: location.lat, longitude: location.lng)
    }

    var body: some View {
        Button(action: openInMaps) {
            Map(initialPosition: .region(region)) {
                Marker("", coordinate: coordinate)
            }
            .allowsHitTesting(false)
            .frame(height: 110)
            .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, CubbyTokens.Space.md)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Capture location")
        .accessibilityHint("Opens in Maps")
        .accessibilityAddTraits(.isButton)
    }

    private var region: MKCoordinateRegion {
        MKCoordinateRegion(center: coordinate, latitudinalMeters: 800, longitudinalMeters: 800)
    }

    private func openInMaps() {
        guard let url = URL(string: "https://maps.apple.com/?ll=\(location.lat),\(location.lng)")
        else { return }
        openURL(url)
    }
}
