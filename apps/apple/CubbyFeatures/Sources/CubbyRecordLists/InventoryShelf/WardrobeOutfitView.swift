#if os(iOS)
    import CoreImage
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import PhotosUI
    import SwiftUI
    import UIKit

    /// A local experiment: the photo stays on the device and only its average color is used.
    package struct WardrobeOutfitView: View {
        @Environment(AppModel.self) private var appModel
        @FocusState private var promptFocused: Bool
        @State private var prompt = ""
        @State private var photo: PhotosPickerItem?
        @State private var photoColor: String?
        @State private var photoMessage: String?
        @State private var pieces: [WardrobeOutfitPiece] = []
        @State private var outfits: [WardrobeOutfit] = []
        @State private var openedRecord: RecordSelection?
        @State private var excludedProductIDs: Set<String> = []
        @State private var submittedPhotoColor: String?
        @State private var submittedPrompt = ""
        @State private var loading = false
        @State private var failure: String?
        @State private var generated = false

        package init() {}

        package var body: some View {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
                    Text("Try two looks from your wardrobe")
                        .font(.title2.bold())
                    Text(
                        "Describe an occasion or choose one inspiration photo. Suggestions use available items in your wardrobe."
                    )
                    .foregroundStyle(.secondary)
                    TextField("e.g. casual dinner, flat shoes", text: $prompt, axis: .vertical)
                        .textFieldStyle(.roundedBorder)
                        .lineLimit(2...4)
                        .focused($promptFocused)
                    let photoLabel = photo == nil ? "Choose inspiration photo" : "Change inspiration photo"
                    let icon = CubbyIcon.image
                    PhotosPicker(selection: $photo, matching: .images) {
                        Label(photoLabel, systemImage: icon.systemName)
                    }
                    if let photoMessage {
                        HStack {
                            Text(photoMessage).font(.footnote).foregroundStyle(.secondary)
                            Spacer()
                            Button("Remove") {
                                photo = nil; photoColor = nil; self.photoMessage = nil
                            }
                        }
                    }
                    Text(
                        "A photo provides a rough color cue, not garment recognition. It stays on this device."
                    )
                    .font(.footnote).foregroundStyle(.secondary)
                    Button("Find looks") { Task { await findLooks() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(
                            loading
                                || (prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                    && photoColor == nil)
                        )
                    if loading { ProgressView("Checking your wardrobe…") }
                    if let failure {
                        Text(failure).foregroundStyle(.secondary)
                        Button("Try again") { Task { await findLooks() } }
                    } else if generated {
                        if !excludedProductIDs.isEmpty {
                            Button("Include excluded items again") {
                                excludedProductIDs.removeAll()
                                rebuildLooks()
                            }
                            .font(.footnote)
                        }
                        if outfits.isEmpty {
                            ContentUnavailableView(
                                "Not enough available pieces", systemImage: CubbyIcon.apparel.systemName,
                                description: Text(
                                    "A look needs shoes and either a dress or a top and bottom. Items marked for tailoring or discard are excluded; items without a recognized type cannot be matched."
                                ))
                        } else {
                            if outfits.count == 1 {
                                Text("Only one distinct combination is available with these constraints.")
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                            ForEach(outfits) { outfit in
                                outfitCard(outfit)
                            }
                            Text(
                                "Matching uses recorded garment types, color labels, simple occasion and flat-shoe terms, and individual words after “no” or “without.” It cannot understand every request or assess fit, weather or style; check each look yourself."
                            )
                            .font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                }
                .padding(CubbyTokens.Space.lg)
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Outfit ideas")
            .navigationDestination(item: $openedRecord) { record in
                RouteDestinationView(route: .entityDetail(record.key, id: record.id))
            }
            .task(id: photo) { await readPhoto() }
        }

        private func outfitCard(_ outfit: WardrobeOutfit) -> some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text(outfits.first?.id == outfit.id ? "Look 1" : "Look 2").font(.headline)
                Text(outfit.explanation).font(.subheadline).foregroundStyle(.secondary)
                ForEach(outfit.pieces) { piece in
                    HStack {
                        Button {
                            openedRecord = RecordSelection(key: .inventory, id: piece.id)
                        } label: {
                            HStack {
                                Thumb(url: piece.imageURL, size: 54, symbol: .product, contentMode: .fit)
                                VStack(alignment: .leading) {
                                    Text(piece.title)
                                    if let color = piece.color {
                                        Text(color.capitalized).font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                        Spacer()
                        let alternatives = WardrobeOutfitMatching.alternatives(
                            for: piece, in: outfit,
                            pieces: pieces.filter { !excludedProductIDs.contains($0.productId) },
                            prompt: submittedPrompt
                        ).filter { candidate in
                            let newProducts = outfit.productIDs.subtracting([piece.productId])
                                .union([candidate.productId])
                            return !outfits.contains { $0.id != outfit.id && $0.productIDs == newProducts }
                        }
                        if !alternatives.isEmpty {
                            Menu("Swap") {
                                ForEach(alternatives) { alternative in
                                    Button(alternative.title) { swap(piece, for: alternative, in: outfit) }
                                }
                            }
                        }
                        Menu {
                            Button("Exclude from these looks", role: .destructive) {
                                excludedProductIDs.insert(piece.productId)
                                rebuildLooks()
                            }
                        } label: {
                            Image(.other)
                        }
                        .accessibilityLabel("Options for \(piece.title)")
                    }
                }
            }
            .padding(CubbyTokens.Space.lg)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.quaternary, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet))
        }

        private func swap(
            _ piece: WardrobeOutfitPiece, for alternative: WardrobeOutfitPiece, in outfit: WardrobeOutfit
        ) {
            guard let lookIndex = outfits.firstIndex(where: { $0.id == outfit.id }),
                let pieceIndex = outfits[lookIndex].pieces.firstIndex(of: piece)
            else { return }
            outfits[lookIndex].pieces[pieceIndex] = alternative
            // The original explanation may no longer describe the selected combination.
            outfits[lookIndex] = WardrobeOutfit(
                id: outfit.id, pieces: outfits[lookIndex].pieces,
                explanation: "You chose this swap from available pieces of the same type.")
        }

        private func rebuildLooks() {
            outfits = WardrobeOutfitMatching.make(
                pieces: pieces.filter { !excludedProductIDs.contains($0.productId) }, prompt: submittedPrompt,
                photoColor: submittedPhotoColor)
        }

        private func readPhoto() async {
            guard let photo else { photoColor = nil; return }
            photoColor = nil
            photoMessage = "Reading photo…"
            do {
                guard let data = try await photo.loadTransferable(type: Data.self),
                    let image = CIImage(data: data), !image.extent.isEmpty,
                    let filter = CIFilter(name: "CIAreaAverage")
                else { throw PhotoError.unreadable }
                filter.setValue(image, forKey: kCIInputImageKey)
                filter.setValue(CIVector(cgRect: image.extent), forKey: kCIInputExtentKey)
                guard let output = filter.outputImage else { throw PhotoError.unreadable }
                var rgba = [UInt8](repeating: 0, count: 4)
                CIContext().render(
                    output, toBitmap: &rgba, rowBytes: 4, bounds: CGRect(x: 0, y: 0, width: 1, height: 1),
                    format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
                guard !Task.isCancelled else { return }
                photoColor = Self.colorName(red: rgba[0], green: rgba[1], blue: rgba[2])
                photoMessage =
                    "Approximate photo color: \(photoColor ?? "unknown"). Lighting and backgrounds affect this."
            } catch {
                guard !Task.isCancelled else { return }
                photoMessage = "Couldn’t read this photo. Choose another or use a sentence."
            }
        }

        private enum PhotoError: Error { case unreadable }

        private static func colorName(red: UInt8, green: UInt8, blue: UInt8) -> String {
            var hue: CGFloat = 0, saturation: CGFloat = 0, brightness: CGFloat = 0, alpha: CGFloat = 0
            // token-ok: Convert the sampled photo pixel to HSV for matching, independent of UI colors.
            UIColor(red: CGFloat(red) / 255, green: CGFloat(green) / 255, blue: CGFloat(blue) / 255, alpha: 1)
                .getHue(&hue, saturation: &saturation, brightness: &brightness, alpha: &alpha)
            if brightness < 0.18 { return "black" }
            if saturation < 0.14 { return brightness > 0.83 ? "white" : "gray" }
            if brightness < 0.45 && hue > 0.53 && hue < 0.72 { return "navy" }
            if brightness < 0.55 && hue < 0.15 { return "brown" }
            switch hue {
            case ..<0.04, 0.96...: return "red"
            case ..<0.10: return "orange"
            case ..<0.18: return "yellow"
            case ..<0.48: return "green"
            case ..<0.72: return "blue"
            case ..<0.86: return "purple"
            default: return "pink"
            }
        }

        private func findLooks() async {
            promptFocused = false
            loading = true; failure = nil; generated = false
            defer { loading = false }
            do {
                var offset = 0
                var all: [WardrobeOutfitPiece] = []
                while true {
                    let page = try await appModel.client.inventoryShelf(
                        .init(savedViewId: "wardrobe", scope: .me, offset: offset, limit: 100))
                    all.append(
                        contentsOf: page.items.map { item in
                            let pendingDiscard = inventoryShelfTaggedQuantity(
                                in: item.care.groups, tag: "To discard")
                            return WardrobeOutfitPiece(
                                id: item.id.rawValue, productId: item.productId.rawValue, title: item.title,
                                type: item.type?.rawValue,
                                color: item.colorFamily?.rawValue,
                                secondaryColor: item.secondaryColorFamily?.rawValue,
                                imageURL: item.cover.flatMap { URL(string: $0.url) },
                                availableQuantity: max(0, item.quantity - pendingDiscard))
                        })
                    guard let next = page.nextOffset else { break }
                    guard next > offset else { throw LoadError.invalidPage }
                    offset = next
                }
                pieces = all
                submittedPrompt = prompt
                submittedPhotoColor = photoColor
                excludedProductIDs.removeAll()
                rebuildLooks()
                generated = true
            } catch {
                failure = "Couldn’t load your wardrobe. Check your connection and try again."
            }
        }

        private enum LoadError: Error { case invalidPage }
    }
#endif
