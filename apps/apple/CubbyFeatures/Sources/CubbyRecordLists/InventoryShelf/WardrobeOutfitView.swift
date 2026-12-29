#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import Foundation
    import PhotosUI
    import SwiftUI

    struct WardrobeOutfitView: View {
        @Environment(AppModel.self) private var appModel
        @FocusState private var promptFocused: Bool

        private let anchorProductID: String?
        private let onPreview: (@MainActor (WardrobeHostedRequest) async throws -> WardrobeHostedPreview)?
        private let onSend: (@MainActor (WardrobeHostedRequest) async throws -> [WardrobeOutfit])?
        private let onSave: (@MainActor (WardrobeLookDraft) async throws -> Void)?
        private let onWear: (@MainActor ([String]) async throws -> WardrobeWearReceipt)?
        private let onUndoWear: (@MainActor (WardrobeWearReceipt) async throws -> Void)?

        @State private var closet: Closet = .loading
        @State private var loadAttempt = 0
        @State private var prompt = ""
        @State private var pickedPhoto: PhotosPickerItem?
        @State private var photoResult: PhotoResult?
        @State private var outfits: [WardrobeOutfit] = []
        @State private var usingHosted = false
        @State private var excludedProductIDs: Set<String> = []
        @State private var hostedJob: HostedJob?
        @State private var hostedMessage: String?
        @State private var sheet: Sheet?
        @State private var openedRecord: RecordSelection?
        @State private var notice: String?
        @State private var wearUndo: WardrobeWearReceipt?
        @State private var undoingWear = false

        init(
            anchorProductID: String? = nil,
            onPreview: (@MainActor (WardrobeHostedRequest) async throws -> WardrobeHostedPreview)? = nil,
            onSend: (@MainActor (WardrobeHostedRequest) async throws -> [WardrobeOutfit])? = nil,
            onSave: (@MainActor (WardrobeLookDraft) async throws -> Void)? = nil,
            onWear: (@MainActor ([String]) async throws -> WardrobeWearReceipt)? = nil,
            onUndoWear: (@MainActor (WardrobeWearReceipt) async throws -> Void)? = nil
        ) {
            self.anchorProductID = anchorProductID
            self.onPreview = onPreview
            self.onSend = onSend
            self.onSave = onSave
            self.onWear = onWear
            self.onUndoWear = onUndoWear
        }

        var body: some View {
            Group {
                switch closet {
                case .loading:
                    ProgressView("Opening your closet…")
                case .failed(let error):
                    ContentUnavailableView {
                        Label("Couldn’t open your closet", icon: .apparel)
                    } description: {
                        Text(error)
                    } actions: {
                        Button("Try again") { loadAttempt += 1 }
                    }
                case .ready:
                    pairingForm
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
            .safeAreaInset(edge: .bottom, spacing: 0) { resultNotice }
            .task(id: loadAttempt) { await loadCloset(showProgress: true) }
            .task(id: pickedPhoto) { await readPhoto() }
            .task(id: hostedJob?.id) {
                if let hostedJob { await run(hostedJob) }
            }
            .onChange(of: prompt) { resetToLocal() }
            .onChange(of: pickedPhoto) { resetToLocal() }
            .onChange(of: photoResult?.item) { resetToLocal() }
        }

        private var pieces: [WardrobeOutfitPiece] {
            guard case .ready(let pieces) = closet else { return [] }
            return pieces
        }

        private var anchor: WardrobeOutfitPiece? {
            let matching = pieces.filter { $0.productId == anchorProductID }
            return matching.first { $0.availableQuantity >= 1 } ?? matching.first
        }

        private var anchorProblem: String? {
            guard anchorProductID != nil else { return nil }
            guard let anchor, anchor.availableQuantity >= 1 else {
                return "This piece is unavailable in your closet. Choose another starting piece."
            }
            guard anchor.slot != nil else {
                return "This garment type doesn’t have pairing suggestions."
            }
            if WardrobeOutfitMatching.isExcluded(anchor, by: prompt) {
                return
                    "Your request excludes the starting piece. Change the request to keep it in the pairing."
            }
            return nil
        }

        private var enteredPrompt: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var currentPhotoResult: PhotoResult? {
            photoResult?.item == pickedPhoto ? photoResult : nil
        }
        private var inspirationPhoto: WardrobePairingPhoto? { currentPhotoResult?.photo }
        private var readingPhoto: Bool { pickedPhoto != nil && currentPhotoResult == nil }

        private var pairingForm: some View {
            Form {
                if let anchor {
                    Section("Starting piece") {
                        WardrobePairingPieceRow(piece: anchor).sunroomRow()
                    }
                }
                if anchorProductID == nil || anchor != nil {
                    requestSection
                }
                if !excludedProductIDs.isEmpty { exclusionsSection }
                if let hostedMessage {
                    Section {
                        Label(hostedMessage, icon: .info)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .sunroomRow()
                    }
                }
                if outfits.isEmpty {
                    Section("From your closet") {
                        Label(
                            anchorProblem ?? "There aren’t enough eligible pieces to make a pairing.",
                            icon: .info
                        )
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .sunroomRow()
                    }
                } else {
                    ForEach(Array(outfits.enumerated()), id: \.element.id) { index, outfit in
                        outfitSection(outfit, number: index + 1)
                    }
                    if usingHosted {
                        Section {
                            Button("Use closet pairings", action: resetToLocal).sunroomRow()
                        }
                    }
                }
            }
            .sunroomListCanvas()
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await loadCloset(showProgress: false) }
        }

        private var requestSection: some View {
            Section {
                TextField(
                    "Occasion or preferences", text: $prompt, prompt: Text("e.g. Dinner outside, no heels"),
                    axis: .vertical
                )
                .lineLimit(1...4)
                .focused($promptFocused)
                .sunroomRow()
                PhotosPicker(selection: $pickedPhoto, matching: .images) {
                    Label(
                        pickedPhoto == nil ? "Add inspiration photo" : "Change inspiration photo",
                        systemImage: CubbyIcon.image.systemName)
                }
                .sunroomRow()
                if let inspirationPhoto {
                    WardrobePairingPhotoView(photo: inspirationPhoto).sunroomRow()
                }
                if readingPhoto {
                    ProgressView("Reading photo…").sunroomRow()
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
                    ProgressView(hostedJob.label).sunroomRow()
                    Button("Cancel AI request") { self.hostedJob = nil }.sunroomRow()
                } else if onPreview != nil && onSend != nil {
                    Button(action: prepareReview) {
                        Label("Preview what’s sent", icon: .send)
                    }
                    .disabled(
                        readingPhoto || anchorProblem != nil || enteredPrompt.utf16.count > 1200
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
                    Text("Closet pairings use a rough color cue from the photo.")
                }
            }
        }

        private var exclusionsSection: some View {
            Section {
                let excludedPieces = pieces.filter { excludedProductIDs.contains($0.productId) }
                DisclosureGroup("Excluded pieces (\(excludedProductIDs.count))") {
                    ForEach(excludedProductIDs.sorted(), id: \.self) { productID in
                        if let piece = excludedPieces.first(where: { $0.productId == productID }) {
                            Button {
                                excludedProductIDs.remove(productID)
                                resetToLocal()
                            } label: {
                                Label("Include \(piece.title)", icon: .add)
                            }
                        }
                    }
                    Button("Clear exclusions") {
                        excludedProductIDs.removeAll()
                        resetToLocal()
                    }
                }
                .sunroomRow()
            }
        }

        private func outfitSection(_ outfit: WardrobeOutfit, number: Int) -> some View {
            Section {
                ForEach(outfit.pieces) { piece in
                    pieceRow(piece, in: outfit).sunroomRow()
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
                if usingHosted && !outfit.explanation.isEmpty {
                    Text("AI pairing \(number)")
                } else if usingHosted {
                    Text("Edited pairing \(number)")
                } else {
                    Text("Closet pairing \(number)")
                }
            }
        }

        private func pieceRow(_ piece: WardrobeOutfitPiece, in outfit: WardrobeOutfit) -> some View {
            HStack(spacing: CubbyTokens.Space.xs) {
                Button {
                    openedRecord = RecordSelection(key: .inventory, id: piece.id)
                } label: {
                    WardrobePairingPieceRow(piece: piece)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                if piece.productId == anchorProductID {
                    Image(.lock)
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Starting piece")
                } else {
                    let alternatives = replacements(for: piece, in: outfit)
                    Menu {
                        if !alternatives.isEmpty {
                            Menu("Swap piece") {
                                ForEach(alternatives) { alternative in
                                    Button(alternative.title) { swap(piece, for: alternative, in: outfit) }
                                }
                            }
                        }
                        Button("Exclude from pairings", role: .destructive) {
                            excludedProductIDs.insert(piece.productId)
                            resetToLocal()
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

        private func resetToLocal() {
            hostedJob = nil
            hostedMessage = nil
            usingHosted = false
            outfits = WardrobeOutfitMatching.make(
                pieces: pieces, prompt: enteredPrompt, photoColor: inspirationPhoto?.color,
                anchorProductID: anchorProductID, excludedProductIDs: excludedProductIDs)
        }

        private func replacements(for piece: WardrobeOutfitPiece, in outfit: WardrobeOutfit)
            -> [WardrobeOutfitPiece]
        {
            WardrobeOutfitMatching.alternatives(
                for: piece, in: outfit, pieces: pieces, prompt: enteredPrompt,
                anchorProductID: anchorProductID, excludedProductIDs: excludedProductIDs
            ).filter { candidate in
                let replacement = outfit.productIDs.subtracting([piece.productId]).union([candidate.productId]
                )
                return !outfits.contains { $0.id != outfit.id && $0.productIDs == replacement }
            }
        }

        private func swap(
            _ piece: WardrobeOutfitPiece, for alternative: WardrobeOutfitPiece, in outfit: WardrobeOutfit
        ) {
            guard let index = outfits.firstIndex(where: { $0.id == outfit.id }),
                outfits[index].productIDs.contains(piece.productId),
                replacements(for: piece, in: outfits[index]).contains(alternative)
            else { return }
            let swapped = outfits[index].pieces.map { $0.productId == piece.productId ? alternative : $0 }
            outfits[index] = WardrobeOutfit(
                id: outfit.id, pieces: swapped, explanation: "",
                gaps: WardrobeOutfitMatching.gaps(for: swapped))
        }

        private func prepareReview() {
            guard hostedJob == nil, onPreview != nil, onSend != nil, !readingPhoto,
                enteredPrompt.utf16.count <= 1200, !enteredPrompt.isEmpty || inspirationPhoto != nil
            else { return }
            let candidates = WardrobeOutfitMatching.hostedCandidates(
                from: pieces, prompt: enteredPrompt, photoColor: inspirationPhoto?.color,
                anchorProductID: anchorProductID, excludedProductIDs: excludedProductIDs)
            guard candidates.count >= 2 else {
                hostedMessage = "There aren’t enough eligible pieces for an AI pairing."
                return
            }

            let promptExclusions = pieces.filter { WardrobeOutfitMatching.isExcluded($0, by: enteredPrompt) }
                .map(\.productId)
            // Candidates already honor every exclusion. The API accepts up to 80 separate exclusion IDs.
            let exclusions = Array(excludedProductIDs.union(promptExclusions).sorted().prefix(80))
            promptFocused = false
            hostedMessage = nil
            hostedJob = HostedJob(action: .preview(candidates, exclusions: exclusions))
        }

        private func run(_ job: HostedJob) async {
            defer { if hostedJob?.id == job.id { hostedJob = nil } }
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
                    let requested = Dictionary(uniqueKeysWithValues: candidates.map { ($0.productId, $0) })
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
                    let latest = try await readCloset()
                    try Task.checkCancellation()
                    guard hostedJob?.id == job.id else { return }
                    let verified = WardrobeOutfitMatching.validatedHostedOutfits(
                        proposed, reviewedProductIDs: Set(request.candidates.map(\.productId)),
                        currentPieces: latest, prompt: request.request,
                        anchorProductID: request.anchorProductID,
                        excludedProductIDs: Set(request.excludedProductIDs))
                    closet = .ready(latest)
                    if verified.isEmpty {
                        showHostedFallback("AI didn’t return an available pairing.")
                    } else {
                        usingHosted = true
                        outfits = verified
                    }
                }
            } catch {
                guard !Task.isCancelled, hostedJob?.id == job.id else { return }
                if case .send = job.action {
                    let latest = try? await readCloset()
                    guard !Task.isCancelled, hostedJob?.id == job.id else { return }
                    if let latest { closet = .ready(latest) }
                    showHostedFallback(error.userMessage)
                } else {
                    hostedMessage = "Couldn’t prepare the AI review. \(error.userMessage)"
                }
            }
        }

        private func showHostedFallback(_ message: String) {
            resetToLocal()
            hostedMessage = message
        }

        private func readPhoto() async {
            guard let item = pickedPhoto else {
                photoResult = nil
                return
            }
            var photo: WardrobePairingPhoto?
            do {
                if let data = try await item.loadTransferable(type: Data.self), !Task.isCancelled {
                    photo = WardrobePairingPhoto(sourceData: data)
                }
            } catch {
                // The picker row reports a failed import and offers another selection.
            }
            guard !Task.isCancelled, pickedPhoto == item else { return }
            photoResult = PhotoResult(item: item, photo: photo)
        }

        private func loadCloset(showProgress: Bool) async {
            if showProgress { closet = .loading }
            do {
                let latest = try await readCloset()
                try Task.checkCancellation()
                closet = .ready(latest)
                resetToLocal()
            } catch {
                guard !Task.isCancelled else { return }
                if showProgress {
                    closet = .failed(error.userMessage)
                } else {
                    notice = "Couldn’t refresh your closet. \(error.userMessage)"
                }
            }
        }

        private func readCloset() async throws -> [WardrobeOutfitPiece] {
            let items = try await WardrobeClient(app: appModel).closet()
            return items.filter(\.isApparel).map { item in
                WardrobeOutfitPiece(
                    id: item.id.rawValue, productId: item.productId.rawValue, title: item.title,
                    type: item.type?.rawValue, color: item.colorFamily?.rawValue,
                    secondaryColor: item.secondaryColorFamily?.rawValue,
                    imageURL: item.cover.flatMap { URL(string: $0.url) },
                    availableQuantity: WardrobeOutfitMatching.availableQuantity(
                        stock: item.quantity, groups: item.care.groups))
            }
        }

        private func checkAvailability(of productIDs: [String]) async throws {
            let latest = try await readCloset()
            let available = Set(latest.filter { $0.availableQuantity >= 1 }.map(\.productId))
            guard Set(productIDs).isSubset(of: available) else {
                closet = .ready(latest)
                resetToLocal()
                throw WardrobeError.pieceUnavailable
            }
        }

        private func save(_ draft: WardrobeLookDraft) async throws {
            guard let onSave else { return }
            try await checkAvailability(of: draft.productIDs)
            try await onSave(draft)
            notice = "Saved \(draft.name) to Looks."
        }

        private func recordWear(_ productIDs: [String]) async throws {
            guard let onWear else { return }
            try await checkAvailability(of: productIDs)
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

        private enum Closet {
            case loading
            case ready([WardrobeOutfitPiece])
            case failed(String)
        }

        private struct PhotoResult {
            let item: PhotosPickerItem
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
            case save(WardrobeOutfit)
            case wear(WardrobeOutfit)

            var id: String {
                switch self {
                case .review: "review"
                case .save: "save"
                case .wear: "wear"
                }
            }
        }

        private enum WardrobeError: LocalizedError {
            case previewUnavailable, pieceUnavailable

            var errorDescription: String? {
                switch self {
                case .previewUnavailable: "The closet changed. Refresh it and preview the request again."
                case .pieceUnavailable:
                    "A selected piece is unavailable. Go back to choose from the refreshed pairings."
                }
            }
        }
    }
#endif
