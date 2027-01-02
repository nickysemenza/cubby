import CubbyKit
import Foundation
import Observation

/// Display adapter for a server `WardrobeOutfit` (supporting in-place piece swaps and hosted AI results).
struct DisplayedWardrobeOutfit: Identifiable, Hashable, Sendable {
    let id: String
    let pieces: [WardrobeOutfitPiece]
    let explanation: String
    let gaps: [String]

    init(id: String, pieces: [WardrobeOutfitPiece], explanation: String, gaps: [String] = []) {
        self.id = id
        self.pieces = pieces
        self.explanation = explanation
        var seen: Set<String> = []
        self.gaps = gaps.filter { seen.insert($0).inserted }
    }

    init(_ server: WardrobeOutfit) {
        self.init(
            id: server.id, pieces: server.pieces, explanation: server.explanation, gaps: server.gaps)
    }

    var productIDs: Set<ProductCode> { Set(pieces.map(\.productId)) }
}

/// Calls `inventory.wardrobeOutfits` on the server and holds matched outfits, swap candidates,
/// hosted AI candidates, eligibility counts, and per-session exclusions.
@MainActor
@Observable
final class WardrobeOutfitsModel {
    typealias Fetcher = @Sendable (WardrobeOutfitsInput) async throws -> WardrobeOutfitsOut

    let anchorProductID: ProductCode?
    private(set) var outfits: [DisplayedWardrobeOutfit] = []
    private(set) var swapsByProductID: [ProductCode: [WardrobeOutfitPiece]] = [:]
    private(set) var hostedCandidates: [WardrobeOutfitPiece] = []
    private(set) var eligibleCount = 0
    private(set) var excludedByPromptCount = 0
    private(set) var anchorPiece: WardrobeOutfitPiece?
    private(set) var isAnchorEligible = false
    private(set) var anchorUnavailableWithoutPrompt = false
    private(set) var excludedProductIDs: Set<ProductCode> = []
    private(set) var excludedTitles: [ProductCode: String] = [:]
    private(set) var usingHosted = false
    private(set) var isLoading = false
    private(set) var hasLoaded = false
    private(set) var loadError: String?

    private let fetch: Fetcher
    private var generation = 0

    init(anchorProductID: ProductCode? = nil, fetch: @escaping Fetcher) {
        self.anchorProductID = anchorProductID
        self.fetch = fetch
    }

    convenience init(anchorProductID: ProductCode? = nil, client: CubbyClient) {
        self.init(anchorProductID: anchorProductID) { input in
            try await client.wardrobeOutfits(input)
        }
    }

    func input(
        prompt: String, photoColor: String?,
        alternativesFor: WardrobeOutfitsInputAlternativesFor? = nil
    ) -> WardrobeOutfitsInput {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let excluded = excludedProductIDs.sorted { $0.rawValue < $1.rawValue }
        return WardrobeOutfitsInput(
            prompt: trimmed.isEmpty ? nil : trimmed,
            photoColor: photoColor,
            anchorProductId: anchorProductID,
            excludedProductIds: excluded.isEmpty ? nil : excluded,
            alternativesFor: alternativesFor
        )
    }

    func load(prompt: String = "", photoColor: String? = nil) async {
        generation += 1
        let current = generation
        isLoading = true
        loadError = nil
        do {
            let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            let result = try await fetch(input(prompt: prompt, photoColor: photoColor))
            guard current == generation, !Task.isCancelled else { return }
            apply(result, hasPrompt: !trimmedPrompt.isEmpty)
            usingHosted = false
            hasLoaded = true
            isLoading = false
        } catch is CancellationError {
            // Superseded by a newer request.
        } catch {
            guard current == generation else { return }
            loadError = error.userMessage
            isLoading = false
        }
    }

    func apply(_ result: WardrobeOutfitsOut, hasPrompt: Bool = false) {
        outfits = result.outfits.map(DisplayedWardrobeOutfit.init)
        swapsByProductID = Dictionary(
            uniqueKeysWithValues: result.swapsByProductId.map { (ProductCode($0.key), $0.value) })
        hostedCandidates = result.hostedCandidates
        eligibleCount = result.eligibleCount
        excludedByPromptCount = result.excludedByPromptCount
        if let anchorProductID {
            let found =
                result.outfits.flatMap(\.pieces).first { $0.productId == anchorProductID }
                ?? result.hostedCandidates.first { $0.productId == anchorProductID }
            isAnchorEligible = found != nil
            if let found {
                anchorPiece = found
                anchorUnavailableWithoutPrompt = false
            } else if !hasPrompt {
                anchorUnavailableWithoutPrompt = true
            }
        } else {
            isAnchorEligible = false
            anchorUnavailableWithoutPrompt = false
        }
    }

    func emptyReason(hasPrompt: Bool) -> String {
        if let loadError { return loadError }
        if anchorProductID != nil {
            if !isAnchorEligible && !anchorUnavailableWithoutPrompt && excludedByPromptCount > 0
                && hasPrompt
            {
                return
                    "Your request excludes the starting piece. Change the request to keep it in the pairing."
            }
            if !isAnchorEligible {
                return "This piece is unavailable or doesn’t have pairing suggestions."
            }
        }
        if excludedByPromptCount > 0 {
            return excludedByPromptCount == 1
                ? "Your request excluded 1 piece, leaving too few for a pairing."
                : "Your request excluded \(excludedByPromptCount) pieces, leaving too few for a pairing."
        }
        return "There aren’t enough eligible pieces to make a pairing."
    }

    func replacements(for piece: WardrobeOutfitPiece, in outfit: DisplayedWardrobeOutfit)
        -> [WardrobeOutfitPiece]
    {
        guard piece.productId != anchorProductID else { return [] }
        let candidates = swapsByProductID[piece.productId] ?? []
        return candidates.filter { candidate in
            guard !outfit.productIDs.contains(candidate.productId),
                !excludedProductIDs.contains(candidate.productId)
            else { return false }
            let replacement = outfit.productIDs.subtracting([piece.productId]).union([candidate.productId])
            return !outfits.contains { $0.id != outfit.id && $0.productIDs == replacement }
        }
    }

    func swap(
        _ piece: WardrobeOutfitPiece, for alternative: WardrobeOutfitPiece,
        in outfit: DisplayedWardrobeOutfit, prompt: String = "", photoColor: String? = nil
    ) async {
        guard let index = outfits.firstIndex(where: { $0.id == outfit.id }),
            outfits[index].productIDs.contains(piece.productId),
            replacements(for: piece, in: outfits[index]).contains(alternative)
        else { return }
        let swapped = outfits[index].pieces.map { $0.productId == piece.productId ? alternative : $0 }
        let updated = DisplayedWardrobeOutfit(
            id: outfit.id, pieces: swapped, explanation: "", gaps: outfit.gaps)
        outfits[index] = updated
        await refreshAlternatives(for: alternative, in: updated, prompt: prompt, photoColor: photoColor)
    }

    func refreshAlternatives(
        for piece: WardrobeOutfitPiece, in outfit: DisplayedWardrobeOutfit,
        prompt: String = "", photoColor: String? = nil
    ) async {
        do {
            let result = try await fetch(
                input(
                    prompt: prompt, photoColor: photoColor,
                    alternativesFor: WardrobeOutfitsInputAlternativesFor(
                        outfitProductIds: outfit.pieces.map(\.productId),
                        replaceProductId: piece.productId)))
            guard !Task.isCancelled, let alternatives = result.alternatives else { return }
            swapsByProductID[piece.productId] = alternatives
        } catch {
            // Keep previously loaded swaps if refreshing alternatives fails.
        }
    }

    func exclude(_ piece: WardrobeOutfitPiece, prompt: String = "", photoColor: String? = nil) async {
        excludedProductIDs.insert(piece.productId)
        excludedTitles[piece.productId] = piece.title
        await load(prompt: prompt, photoColor: photoColor)
    }

    func include(_ productID: ProductCode, prompt: String = "", photoColor: String? = nil) async {
        excludedProductIDs.remove(productID)
        await load(prompt: prompt, photoColor: photoColor)
    }

    func clearExclusions(prompt: String = "", photoColor: String? = nil) async {
        excludedProductIDs.removeAll()
        await load(prompt: prompt, photoColor: photoColor)
    }

    /// Validates hosted AI outfit results against the reviewed candidate set and current server eligibility.
    func applyHostedOutfits(
        _ proposed: [DisplayedWardrobeOutfit], reviewedProductIDs: Set<ProductCode>,
        latestResult: WardrobeOutfitsOut
    ) -> Bool {
        apply(latestResult)
        let eligibleByID = Dictionary(
            uniqueKeysWithValues: (latestResult.hostedCandidates + latestResult.outfits.flatMap(\.pieces))
                .map { ($0.productId, $0) })
        var seen: Set<Set<ProductCode>> = []
        let validated = proposed.compactMap { outfit -> DisplayedWardrobeOutfit? in
            let ids = outfit.productIDs
            guard ids.count >= 2, ids.count == outfit.pieces.count,
                ids.isSubset(of: reviewedProductIDs),
                anchorProductID.map(ids.contains) ?? true
            else { return nil }
            let resolved = outfit.pieces.compactMap { eligibleByID[$0.productId] }
            guard resolved.count == ids.count, seen.insert(ids).inserted else { return nil }
            let ordered: [WardrobeOutfitPiece] =
                if let anchorID = anchorProductID, let anchor = eligibleByID[anchorID] {
                    [anchor] + resolved.filter { $0.productId != anchorID }
                } else {
                    resolved
                }
            return DisplayedWardrobeOutfit(
                id: ids.map(\.rawValue).sorted().joined(separator: "|"),
                pieces: ordered, explanation: outfit.explanation, gaps: outfit.gaps)
        }
        let limited = Array(validated.prefix(2))
        guard !limited.isEmpty else {
            usingHosted = false
            return false
        }
        outfits = limited
        usingHosted = true
        return true
    }
}

#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyPhotoServices
    import SwiftUI

    struct WardrobeOutfitView: View {
        @Environment(AppModel.self) private var appModel
        @FocusState private var promptFocused: Bool

        private let anchorProductID: String?
        private let anchorTitle: String?
        private let onPreview: (@MainActor (WardrobeHostedRequest) async throws -> WardrobeHostedPreview)?
        private let onSend: (@MainActor (WardrobeHostedRequest) async throws -> [DisplayedWardrobeOutfit])?
        private let onSave: (@MainActor (WardrobeLookDraft) async throws -> Void)?
        private let onWear: (@MainActor ([String]) async throws -> WardrobeWearReceipt)?
        private let onUndoWear: (@MainActor (WardrobeWearReceipt) async throws -> Void)?

        @State private var model: WardrobeOutfitsModel?
        @State private var reloadTick = 0
        @State private var prompt = ""
        @State private var photoPicker: PhotoPickerRequest?
        @State private var pickedPhoto: PhotoSelectionItem?
        @State private var photoResult: PhotoResult?
        @State private var hostedJob: HostedJob?
        @State private var hostedMessage: String?
        @State private var sheet: Sheet?
        @State private var openedRecord: RecordSelection?
        @State private var notice: String?
        @State private var wearUndo: WardrobeWearReceipt?
        @State private var undoingWear = false

        init(
            anchorProductID: String? = nil,
            anchorTitle: String? = nil,
            onPreview: (@MainActor (WardrobeHostedRequest) async throws -> WardrobeHostedPreview)? = nil,
            onSend: (@MainActor (WardrobeHostedRequest) async throws -> [DisplayedWardrobeOutfit])? = nil,
            onSave: (@MainActor (WardrobeLookDraft) async throws -> Void)? = nil,
            onWear: (@MainActor ([String]) async throws -> WardrobeWearReceipt)? = nil,
            onUndoWear: (@MainActor (WardrobeWearReceipt) async throws -> Void)? = nil
        ) {
            self.anchorProductID = anchorProductID
            self.anchorTitle = anchorTitle
            self.onPreview = onPreview
            self.onSend = onSend
            self.onSave = onSave
            self.onWear = onWear
            self.onUndoWear = onUndoWear
        }

        private struct QueryKey: Hashable {
            let prompt: String
            let photoColor: String?
            let reloadTick: Int
        }

        private var enteredPrompt: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var currentPhotoResult: PhotoResult? {
            guard let pickedPhoto else { return nil }
            return photoResult?.itemID == pickedPhoto.id ? photoResult : nil
        }
        private var inspirationPhoto: WardrobePairingPhoto? { currentPhotoResult?.photo }
        private var readingPhoto: Bool { pickedPhoto != nil && currentPhotoResult == nil }

        private var queryKey: QueryKey {
            QueryKey(prompt: enteredPrompt, photoColor: inspirationPhoto?.color, reloadTick: reloadTick)
        }

        var body: some View {
            Group {
                if let model {
                    if !model.hasLoaded && model.isLoading {
                        LoadingIndicator.screen(label: "Opening your wardrobe…")
                    } else if !model.hasLoaded, let error = model.loadError {
                        LoadFailureView(headline: "Couldn’t open your wardrobe", message: error) {
                            reloadTick += 1
                        }
                    } else {
                        pairingForm(model)
                    }
                } else {
                    LoadingIndicator.screen(label: "Opening your wardrobe…")
                }
            }
            .navigationTitle(anchorProductID == nil ? "Outfit ideas" : "Wear this with…")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(item: $openedRecord) { record in
                RouteDestinationView(route: .entityDetail(record.key, id: record.id))
            }
            .sheet(item: $sheet) { route in
                NavigationStack {
                    switch route {
                    case .review(let review):
                        WardrobePairingReviewSheet(review: review) { request in
                            hostedJob = HostedJob(action: .send(request))
                        }
                    case .save(let outfit):
                        WardrobePairingSaveSheet(outfit: outfit, photo: inspirationPhoto, onSave: save)
                    case .wear(let outfit):
                        WardrobePairingWearSheet(outfit: outfit, onWear: recordWear)
                    }
                }
            }
            .sheet(item: $photoPicker) { AppHooks.photoPicker($0.mode) }
            .safeAreaInset(edge: .bottom, spacing: 0) { resultNotice }
            .onChange(of: notice) { _, newValue in
                if let newValue { AccessibilityNotification.Announcement(newValue).post() }
            }
            .task(id: queryKey) { await reloadOutfits() }
            .task(id: pickedPhoto?.id) { await readPhoto() }
            .task(id: hostedJob?.id) {
                if let hostedJob { await run(hostedJob) }
            }
        }

        private func ensureModel() -> WardrobeOutfitsModel {
            if let model { return model }
            let created = WardrobeOutfitsModel(
                anchorProductID: anchorProductID.map { ProductCode($0) }, client: appModel.client)
            model = created
            return created
        }

        private func reloadOutfits() async {
            let active = ensureModel()
            let trimmedPrompt = enteredPrompt
            if !trimmedPrompt.isEmpty {
                do {
                    try await Task.sleep(for: .milliseconds(250))
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
            }
            hostedJob = nil
            hostedMessage = nil
            await active.load(prompt: trimmedPrompt, photoColor: inspirationPhoto?.color)
        }

        private func emptyReason(_ model: WardrobeOutfitsModel) -> String {
            model.emptyReason(hasPrompt: !enteredPrompt.isEmpty)
        }

        private func pairingForm(_ model: WardrobeOutfitsModel) -> some View {
            Form {
                if let anchor = model.anchorPiece {
                    Section("Starting piece") {
                        WardrobePairingPieceRow(piece: anchor).sunroomRow()
                    }
                } else if let anchorTitle, !anchorTitle.isEmpty {
                    Section("Starting piece") {
                        Label(anchorTitle, icon: .apparel)
                            .font(.subheadline.weight(.semibold))
                            .sunroomRow()
                    }
                }
                requestSection(model)
                if !model.excludedProductIDs.isEmpty { exclusionsSection(model) }
                if let hostedMessage {
                    Section {
                        Label(hostedMessage, icon: .info)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .sunroomRow()
                    }
                }
                if model.outfits.isEmpty {
                    Section("From your wardrobe") {
                        if model.isLoading {
                            LoadingIndicator(label: "Matching wardrobe…").sunroomRow()
                        } else {
                            Label(emptyReason(model), icon: .info)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .sunroomRow()
                        }
                    }
                } else {
                    ForEach(Array(model.outfits.enumerated()), id: \.element.id) { index, outfit in
                        outfitSection(outfit, number: index + 1, model: model)
                    }
                    if model.usingHosted {
                        Section {
                            Button("Use wardrobe pairings") { reloadTick += 1 }.sunroomRow()
                        }
                    }
                }
            }
            .sunroomListCanvas()
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await model.load(prompt: enteredPrompt, photoColor: inspirationPhoto?.color)
            }
        }

        private func requestSection(_ model: WardrobeOutfitsModel) -> some View {
            Section {
                TextField(
                    "Occasion or preferences", text: $prompt, prompt: Text("e.g. Dinner outside, no heels"),
                    axis: .vertical
                )
                .lineLimit(1...4)
                .focused($promptFocused)
                .sunroomRow()
                Button {
                    photoPicker = PhotoPickerRequest(
                        mode: .selectOnly(title: "Inspiration photo", limit: 1) { items in
                            guard let item = items.first else { return }
                            pickedPhoto = item
                        })
                } label: {
                    Label(
                        pickedPhoto == nil ? "Add inspiration photo" : "Change inspiration photo",
                        icon: .image)
                }
                .sunroomRow()
                if let inspirationPhoto {
                    WardrobePairingPhotoView(photo: inspirationPhoto).sunroomRow()
                }
                if readingPhoto {
                    LoadingIndicator(label: "Reading photo…").sunroomRow()
                }
                if let currentPhotoResult, currentPhotoResult.photo == nil {
                    Text("Couldn’t read this photo. Choose another image.")
                        .foregroundStyle(.secondary)
                        .sunroomRow()
                }
                if pickedPhoto != nil {
                    Button("Remove inspiration photo") { pickedPhoto = nil }.sunroomRow()
                }
                if let hostedJob {
                    LoadingIndicator(label: hostedJob.label).sunroomRow()
                    Button("Cancel AI request") { self.hostedJob = nil }.sunroomRow()
                } else if onPreview != nil && onSend != nil {
                    Button {
                        prepareReview(model)
                    } label: {
                        Label("Preview what’s sent", icon: .send)
                    }
                    .disabled(
                        readingPhoto || model.hostedCandidates.count < 2
                            || enteredPrompt.utf16.count > 1200
                            || (enteredPrompt.isEmpty && inspirationPhoto == nil)
                    )
                    .sunroomRow()
                }
            } header: {
                Text("Request")
            } footer: {
                if enteredPrompt.utf16.count > 1200 {
                    Text("Use 1,200 characters or fewer for an AI request.")
                } else if inspirationPhoto != nil {
                    Text("Wardrobe pairings use a rough color cue from the photo.")
                }
            }
        }

        private func exclusionsSection(_ model: WardrobeOutfitsModel) -> some View {
            Section {
                let sortedIDs = model.excludedProductIDs.sorted { $0.rawValue < $1.rawValue }
                DisclosureGroup("Excluded pieces (\(model.excludedProductIDs.count))") {
                    ForEach(sortedIDs, id: \.self) { productID in
                        Button {
                            Task {
                                await model.include(
                                    productID, prompt: enteredPrompt, photoColor: inspirationPhoto?.color)
                            }
                        } label: {
                            Label(
                                "Include \(model.excludedTitles[productID] ?? productID.rawValue)",
                                icon: .add)
                        }
                    }
                    Button("Clear exclusions") {
                        Task {
                            await model.clearExclusions(
                                prompt: enteredPrompt, photoColor: inspirationPhoto?.color)
                        }
                    }
                }
                .sunroomRow()
            }
        }

        private func outfitSection(
            _ outfit: DisplayedWardrobeOutfit, number: Int, model: WardrobeOutfitsModel
        ) -> some View {
            Section {
                ForEach(outfit.pieces, id: \.id) { piece in
                    pieceRow(piece, in: outfit, model: model).sunroomRow()
                }
                if !outfit.explanation.isEmpty {
                    Text(outfit.explanation)
                        .font(.subheadline).foregroundStyle(.secondary)
                        .sunroomRow()
                }
                ForEach(outfit.gaps, id: \.self) { gap in
                    Label(gap, icon: .info)
                        .font(.subheadline).foregroundStyle(.secondary)
                        .sunroomRow()
                }
                if onWear != nil {
                    Button {
                        sheet = .wear(outfit)
                    } label: {
                        Label("Wore today", icon: .success)
                    }
                    .disabled(undoingWear)
                    .sunroomRow()
                }
                if onSave != nil {
                    Button {
                        sheet = .save(outfit)
                    } label: {
                        Label("Save look", icon: .inventorySet)
                    }
                    .sunroomRow()
                }
            } header: {
                if model.usingHosted && !outfit.explanation.isEmpty {
                    Text("AI pairing \(number)")
                } else if model.usingHosted {
                    Text("Edited pairing \(number)")
                } else {
                    Text("Wardrobe pairing \(number)")
                }
            }
        }

        private func pieceRow(
            _ piece: WardrobeOutfitPiece, in outfit: DisplayedWardrobeOutfit, model: WardrobeOutfitsModel
        ) -> some View {
            HStack(spacing: CubbyTokens.Space.xs) {
                Button {
                    openedRecord = RecordSelection(key: .inventory, id: piece.id.rawValue)
                } label: {
                    WardrobePairingPieceRow(piece: piece)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                if piece.productId.rawValue == anchorProductID {
                    Image(.lock)
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Starting piece")
                } else {
                    let alternatives = model.replacements(for: piece, in: outfit)
                    Menu {
                        if !alternatives.isEmpty {
                            Menu("Swap piece", systemImage: CubbyIcon.transfer.systemName) {
                                ForEach(alternatives, id: \.id) { alternative in
                                    Button(alternative.title, systemImage: CubbyIcon.transfer.systemName) {
                                        Task {
                                            await model.swap(
                                                piece, for: alternative, in: outfit,
                                                prompt: enteredPrompt, photoColor: inspirationPhoto?.color)
                                        }
                                    }
                                }
                            }
                        }
                        DestructiveButton("Exclude from pairings", icon: .excluded) {
                            Task {
                                await model.exclude(
                                    piece, prompt: enteredPrompt, photoColor: inspirationPhoto?.color)
                            }
                        }
                    } label: {
                        Image(.other)
                            .font(.title3)
                            .frame(width: 44, height: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Options for \(piece.title)")
                }
            }
        }

        private var resultNotice: some View {
            Group {
                if notice != nil || wearUndo != nil {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        if let notice {
                            HStack {
                                Text(notice).font(.subheadline)
                                Spacer(minLength: 0)
                                Button {
                                    self.notice = nil
                                } label: {
                                    Image(.close)
                                        .frame(width: 44, height: 44)
                                        .contentShape(.rect)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Dismiss message")
                            }
                        }
                        if wearUndo != nil {
                            Button(undoingWear ? "Undoing wear…" : "Undo wear") {
                                Task { await undoWear() }
                            }
                            .disabled(undoingWear)
                            .frame(minHeight: 44)
                        }
                    }
                    .padding(.horizontal, CubbyTokens.Space.lg)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.bar)
                }
            }
        }

        private func prepareReview(_ model: WardrobeOutfitsModel) {
            guard hostedJob == nil, onPreview != nil, onSend != nil, !readingPhoto,
                enteredPrompt.utf16.count <= 1200, !enteredPrompt.isEmpty || inspirationPhoto != nil
            else { return }
            let candidates = model.hostedCandidates
            guard candidates.count >= 2 else {
                hostedMessage = "There aren’t enough eligible pieces for an AI pairing."
                return
            }
            let exclusions = Array(model.excludedProductIDs.map(\.rawValue).sorted().prefix(80))
            promptFocused = false
            hostedMessage = nil
            hostedJob = HostedJob(action: .preview(candidates, exclusions: exclusions))
        }

        private func run(_ job: HostedJob) async {
            defer { if hostedJob?.id == job.id { hostedJob = nil } }
            let active = ensureModel()
            do {
                switch job.action {
                case .preview(let candidates, let exclusions):
                    guard let onPreview else { return }
                    let preview = try await onPreview(
                        WardrobeHostedRequest(
                            request: "", photo: nil, candidates: candidates, anchorProductID: anchorProductID,
                            excludedProductIDs: exclusions))
                    try Task.checkCancellation()
                    guard hostedJob?.id == job.id else { return }
                    let requested = Dictionary(
                        uniqueKeysWithValues: candidates.map { ($0.productId.rawValue, $0) })
                    let reviewedIDs = preview.candidates.map(\.productID)
                    let reviewed = reviewedIDs.compactMap { requested[$0] }
                    guard
                        reviewed.count >= 2, reviewed.count == Set(reviewedIDs).count,
                        reviewed.count == preview.candidates.count,
                        anchorProductID.map(reviewedIDs.contains) ?? true, !preview.previewToken.isEmpty
                    else { throw WardrobeError.previewUnavailable }
                    sheet = .review(
                        WardrobePairingReview(
                            prompt: enteredPrompt, photo: inspirationPhoto, candidates: reviewed,
                            preview: preview,
                            anchorProductID: anchorProductID, excludedProductIDs: exclusions))
                case .send(let request):
                    guard let onSend else { return }
                    let proposed = try await onSend(request)
                    try Task.checkCancellation()
                    let latest = try await appModel.client.wardrobeOutfits(
                        active.input(prompt: request.request, photoColor: inspirationPhoto?.color))
                    try Task.checkCancellation()
                    guard hostedJob?.id == job.id else { return }
                    let applied = active.applyHostedOutfits(
                        proposed,
                        reviewedProductIDs: Set(request.candidates.map(\.productId)),
                        latestResult: latest)
                    if !applied {
                        hostedMessage = "AI didn’t return an available pairing."
                    }
                }
            } catch {
                guard !Task.isCancelled, hostedJob?.id == job.id else { return }
                if case .send = job.action {
                    await active.load(prompt: enteredPrompt, photoColor: inspirationPhoto?.color)
                    hostedMessage = error.userMessage
                } else {
                    hostedMessage = "Couldn’t prepare the AI review. \(error.userMessage)"
                }
            }
        }

        private func readPhoto() async {
            guard let item = pickedPhoto else {
                photoResult = nil
                return
            }
            var photo: WardrobePairingPhoto?
            do {
                let file = try await item.materialize()
                let data = try await Task.detached(priority: .userInitiated) {
                    try Data(contentsOf: file.url)
                }.value
                if !Task.isCancelled {
                    photo = WardrobePairingPhoto(sourceData: data)
                }
            } catch {
                // The picker row reports a failed import and offers another selection.
            }
            guard !Task.isCancelled, pickedPhoto?.id == item.id else { return }
            photoResult = PhotoResult(itemID: item.id, photo: photo)
        }

        private func save(_ draft: WardrobeLookDraft) async throws {
            guard let onSave else { return }
            try await onSave(draft)
            notice = "Saved \(draft.name) to Looks."
        }

        private func recordWear(_ productIDs: [String]) async throws {
            guard let onWear else { return }
            let receipt = try await onWear(productIDs)
            let count = receipt.recordedProductIDs.count
            wearUndo = count > 0 && onUndoWear != nil && receipt.undoToken != nil ? receipt : nil
            if count == 0 {
                notice = "The selected pieces were already logged today."
            } else {
                notice = count == 1 ? "Logged wear for 1 piece." : "Logged wear for \(count) pieces."
            }
        }

        private func undoWear() async {
            guard let wearUndo, let onUndoWear, !undoingWear else { return }
            undoingWear = true
            defer { undoingWear = false }
            do {
                try await onUndoWear(wearUndo)
                self.wearUndo = nil
                notice = "Wear entry undone."
            } catch {
                notice = "Couldn’t undo wear. \(error.userMessage)"
            }
        }

        private struct PhotoResult {
            let itemID: String
            let photo: WardrobePairingPhoto?
        }

        private struct HostedJob {
            enum Action {
                case preview([WardrobeOutfitPiece], exclusions: [String])
                case send(WardrobeHostedRequest)
            }

            let id = UUID()
            let action: Action

            var label: String {
                switch action {
                case .preview: "Preparing AI review…"
                case .send: "Getting AI pairings…"
                }
            }
        }

        private enum Sheet: Identifiable {
            case review(WardrobePairingReview)
            case save(DisplayedWardrobeOutfit)
            case wear(DisplayedWardrobeOutfit)

            var id: String {
                switch self {
                case .review: "review"
                case .save: "save"
                case .wear: "wear"
                }
            }
        }

        private enum WardrobeError: LocalizedError {
            case previewUnavailable

            var errorDescription: String? {
                switch self {
                case .previewUnavailable: "The wardrobe changed. Refresh it and preview the request again."
                }
            }
        }
    }
#endif
