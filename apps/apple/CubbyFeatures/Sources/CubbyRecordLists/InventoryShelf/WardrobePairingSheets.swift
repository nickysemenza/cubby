#if os(iOS)
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    struct WardrobePairingPieceRow: View {
        let piece: WardrobeOutfitPiece

        private var subtitle: String? {
            let parts = [piece.color, piece.secondaryColor]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .map(\.capitalized)
            return parts.isEmpty ? nil : parts.joined(separator: " / ")
        }

        var body: some View {
            HStack(spacing: CubbyTokens.Space.md) {
                MediaCover(
                    url: piece.photoUrl.flatMap(URL.init(string:)), size: 44, symbol: .apparel)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(piece.title).font(.subheadline.weight(.semibold))
                    if let subtitle {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .frame(minHeight: 44, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
    }

    struct WardrobePairingPhotoView: View {
        let photo: WardrobePairingPhoto

        var body: some View {
            Image(photo.image, scale: 1, label: Text("Inspiration photo"))
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity, maxHeight: 180)
                .clipShape(.rect(cornerRadius: CubbyTokens.Radius.control))
        }
    }

    struct WardrobePairingReview {
        static let photoPrompt = "Suggest what I could wear using this inspiration photo."

        let prompt: String
        let photo: WardrobePairingPhoto?
        let candidates: [WardrobeOutfitPiece]
        let preview: WardrobeHostedPreview
        let anchorProductID: String?
        let excludedProductIDs: [String]

        var displayedPrompt: String { prompt.isEmpty ? Self.photoPrompt : prompt }
    }

    struct WardrobePairingReviewSheet: View {
        @Environment(\.dismiss) private var dismiss
        @State private var removePhoto = false

        let review: WardrobePairingReview
        let onSend: (WardrobeHostedRequest) -> Void

        private var photo: WardrobePairingPhoto? { removePhoto ? nil : review.photo }

        var body: some View {
            Form {
                Section {
                    Text("Only the details below are shared with the AI provider.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .sunroomRow()
                }
                if let photo {
                    Section("Inspiration photo") {
                        WardrobePairingPhotoView(photo: photo).sunroomRow()
                        Button("Remove photo from request", role: .destructive) { removePhoto = true }
                            .sunroomRow()
                    }
                }
                Section("Request") {
                    if review.prompt.isEmpty && photo == nil {
                        Text("To send an AI request, enter a request or include a photo.")
                            .foregroundStyle(.secondary)
                            .sunroomRow()
                    } else {
                        Text(review.displayedPrompt).sunroomRow()
                    }
                }
                Section("Garment descriptions") {
                    ForEach(review.preview.candidates) { candidate in
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(candidate.name).font(.subheadline.weight(.semibold))
                            let details = [
                                candidate.brand, candidate.garmentType, candidate.color, candidate.cut,
                            ]
                            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                            if !details.isEmpty {
                                Text(details).font(.caption).foregroundStyle(.secondary)
                            }
                            if candidate.productID == review.anchorProductID {
                                Text("Starting piece").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .sunroomRow()
                    }
                }
            }
            .sunroomListCanvas()
            .navigationTitle("Review AI request")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send to AI", action: send)
                        .disabled(review.prompt.isEmpty && photo == nil)
                }
            }
        }

        private func send() {
            guard !review.prompt.isEmpty || photo != nil else { return }
            onSend(
                WardrobeHostedRequest(
                    request: review.displayedPrompt, photo: photo?.data, candidates: review.candidates,
                    anchorProductID: review.anchorProductID, excludedProductIDs: review.excludedProductIDs,
                    previewToken: review.preview.previewToken))
            dismiss()
        }
    }

    struct WardrobePairingSaveSheet: View {
        @Environment(\.dismiss) private var dismiss
        @State private var name = "Wardrobe look"
        @State private var includePhoto = false
        @State private var saving = false
        @State private var failure: String?

        let outfit: DisplayedWardrobeOutfit
        let photo: WardrobePairingPhoto?
        let onSave: @MainActor (WardrobeLookDraft) async throws -> Void

        private var enteredName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var isValidName: Bool { !enteredName.isEmpty && enteredName.utf16.count <= 120 }

        var body: some View {
            Form {
                Section {
                    TextField("Look name", text: $name)
                        .textInputAutocapitalization(.words)
                        .sunroomRow()
                    ForEach(outfit.pieces, id: \.id) { piece in
                        WardrobePairingPieceRow(piece: piece).sunroomRow()
                    }
                } header: {
                    Text("Visible to the household")
                } footer: {
                    if enteredName.utf16.count > 120 {
                        Text("Use 120 characters or fewer for the look name.")
                    } else {
                        Text("The look appears under your name. Your styling request stays private.")
                    }
                }
                if let photo {
                    Section("Inspiration photo") {
                        Toggle("Include inspiration photo", isOn: $includePhoto).sunroomRow()
                        if includePhoto {
                            WardrobePairingPhotoView(photo: photo).sunroomRow()
                        }
                    }
                }
                if saving {
                    Section { LoadingIndicator(label: "Saving look…").sunroomRow() }
                }
                if let failure {
                    Section {
                        ActionFailureNotice(title: "Couldn’t save look", message: failure).sunroomRow()
                    }
                }
            }
            .sunroomListCanvas()
            .navigationTitle("Save look")
            .navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(saving)
            .disabled(saving)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }.disabled(!isValidName || saving)
                }
            }
        }

        private func save() async {
            guard !saving, isValidName else { return }
            let draft = WardrobeLookDraft(
                name: enteredName, productIDs: outfit.pieces.map(\.productId.rawValue),
                inspirationPhoto: includePhoto ? photo?.data : nil)
            saving = true
            failure = nil
            defer { saving = false }
            do {
                try await onSave(draft)
                dismiss()
            } catch {
                failure = error.userMessage
            }
        }
    }

    struct WardrobePairingWearSheet: View {
        @Environment(\.dismiss) private var dismiss
        @State private var deselected: Set<String> = []
        @State private var logging = false
        @State private var failure: String?

        let outfit: DisplayedWardrobeOutfit
        let onWear: @MainActor ([String]) async throws -> Void

        private var selected: [String] {
            outfit.pieces.map(\.productId.rawValue).filter { !deselected.contains($0) }
        }

        var body: some View {
            Form {
                Section {
                    ForEach(outfit.pieces, id: \.id) { piece in
                        Toggle(
                            isOn: Binding(
                                get: { !deselected.contains(piece.productId.rawValue) },
                                set: { checked in
                                    if checked {
                                        deselected.remove(piece.productId.rawValue)
                                    } else {
                                        deselected.insert(piece.productId.rawValue)
                                    }
                                })
                        ) {
                            WardrobePairingPieceRow(piece: piece)
                        }
                        .sunroomRow()
                    }
                } header: {
                    Text("What did you wear?")
                } footer: {
                    Text("Wear entries appear under your name and are visible to the household.")
                }
                if logging {
                    Section { LoadingIndicator(label: "Logging wear…").sunroomRow() }
                }
                if let failure {
                    Section {
                        ActionFailureNotice(title: "Couldn’t log wear", message: failure).sunroomRow()
                    }
                }
            }
            .sunroomListCanvas()
            .navigationTitle("Wore today")
            .navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(logging)
            .disabled(logging)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(logging)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Log wear") { Task { await log() } }.disabled(selected.isEmpty || logging)
                }
            }
        }

        private func log() async {
            guard !logging, !selected.isEmpty else { return }
            let ids = selected
            logging = true
            failure = nil
            defer { logging = false }
            do {
                try await onWear(ids)
                dismiss()
            } catch {
                failure = error.userMessage
            }
        }
    }
#endif
