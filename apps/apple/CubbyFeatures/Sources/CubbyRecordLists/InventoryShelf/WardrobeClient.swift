#if os(iOS)
    import CubbyAppCore
    import CubbyKit
    import Foundation
    import ImageIO

    struct WardrobeHostedRequest {
        let request: String
        let photo: Data?
        let candidates: [WardrobeOutfitPiece]
        let anchorProductID: String?
        var excludedProductIDs: [String] = []
        var previewToken: String?
    }

    struct WardrobeHostedCandidate: Identifiable {
        let productID: String
        let name: String
        let brand: String?
        let garmentType: String?
        let color: String?
        let cut: String?

        var id: String { productID }
    }

    struct WardrobeHostedPreview {
        let candidates: [WardrobeHostedCandidate]
        let previewToken: String
    }

    struct WardrobeLookDraft: Equatable {
        let name: String
        let productIDs: [String]
        let inspirationPhoto: Data?
    }

    struct WardrobeWearReceipt {
        let recordedProductIDs: [String]
        let undoToken: String?
    }

    struct WardrobeWriteAttempt<Intent: Equatable> {
        let intent: Intent
        let id: String

        init(_ intent: Intent, retrying pending: Self?) {
            if let pending, pending.intent == intent {
                self = pending
            } else {
                self.intent = intent
                id = UUID().uuidString
            }
        }
    }

    struct WardrobeFitIntent: Equatable {
        let productID: ProductCode
        let verdict: ProductFitVerdict?
    }

    /// Preserve the action identity and local day if a response is lost and the wearer retries.
    struct WardrobeWearAction {
        let productIDs: [String]
        let localDate: PlainDate
        let id: String

        init(
            productIDs: [String], retrying pending: Self? = nil, date: Date = .now,
            timeZone: TimeZone = .current
        ) {
            let selection = Array(Set(productIDs)).sorted()
            if let pending, pending.productIDs == selection {
                self = pending
                return
            }
            self.productIDs = selection
            localDate = PlainDate(date, in: timeZone)
            id = UUID().uuidString
        }
    }

    struct WardrobeLookSaveAction: Equatable {
        let lookID: String?
        let draft: WardrobeLookDraft
        let removeInspiration: Bool
        let id: String

        init(lookID: String?, draft: WardrobeLookDraft, removeInspiration: Bool) {
            self.lookID = lookID
            self.draft = draft
            self.removeInspiration = removeInspiration
            id = UUID().uuidString
        }

        mutating func prepare(lookID: String?, draft: WardrobeLookDraft, removeInspiration: Bool) {
            if self.lookID != lookID || self.draft != draft || self.removeInspiration != removeInspiration {
                self = Self(lookID: lookID, draft: draft, removeInspiration: removeInspiration)
            }
        }
    }

    /// Keeps an operation ID and any staged bytes across retries of the same save.
    @MainActor
    final class WardrobeLookSaveSession {
        private var pending: WardrobeLookSaveAction?
        private var stagedPhoto: Data?
        private var stagedImageID: ImageCode?

        func save(
            _ draft: WardrobeLookDraft, lookID: String? = nil,
            removeInspiration: Bool = false, app: AppModel
        ) async throws -> SaveWardrobeLookOut {
            var action =
                pending
                ?? WardrobeLookSaveAction(
                    lookID: lookID, draft: draft, removeInspiration: removeInspiration)
            action.prepare(lookID: lookID, draft: draft, removeInspiration: removeInspiration)
            pending = action

            var imageID: ImageCode?
            if let photo = draft.inspirationPhoto {
                if stagedPhoto != photo || stagedImageID == nil {
                    stagedImageID = try await WardrobeClient(app: app).uploadInspiration(photo)
                    stagedPhoto = photo
                }
                imageID = stagedImageID
            }
            let input = SaveWardrobeLookInput(
                actionId: action.id,
                id: lookID,
                name: draft.name,
                productIds: draft.productIDs.map { ProductCode($0) },
                inspirationImageId: .init(ifPresent: imageID),
                shareInspirationImage: imageID != nil ? true : removeInspiration ? false : nil
            )
            let result = try await app.client.saveWardrobeLook(input)
            pending = nil
            stagedPhoto = nil
            stagedImageID = nil
            app.recordEntityMutation(keys: [.inventorySet])
            return result
        }
    }

    enum WardrobeBrandName {
        static func matches(_ lhs: String, _ rhs: String) -> Bool {
            let left = normalized(lhs)
            return !left.isEmpty && left == normalized(rhs)
        }

        private static func normalized(_ name: String) -> String {
            name.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
                .filter { $0.isLetter || $0.isNumber }
        }
    }

    enum WardrobeFailure: LocalizedError {
        case previewRequired, invalidPhoto, undoUnavailable, incompleteCloset

        var errorDescription: String? {
            switch self {
            case .previewRequired: "Review what will be sent to AI and try again."
            case .invalidPhoto: "Cubby couldn’t prepare that photo. Choose a different photo and try again."
            case .undoUnavailable: "This change is no longer available to undo."
            case .incompleteCloset: "Cubby couldn’t load the full wardrobe. Try again."
            }
        }
    }

    @MainActor
    struct WardrobeClient {
        let app: AppModel

        private var client: CubbyClient { app.client }

        func preview(_ request: WardrobeHostedRequest) async throws -> WardrobeHostedPreview {
            let output = try await client.wardrobeStylePreview(
                .init(
                    anchorProductId: request.anchorProductID.map { ProductCode($0) },
                    candidateProductIds: request.candidates.map { ProductCode($0.productId) },
                    excludedProductIds: request.excludedProductIDs.map { ProductCode($0) }
                ))
            return WardrobeHostedPreview(
                candidates: output.candidates.map { candidate in
                    WardrobeHostedCandidate(
                        productID: candidate.productId.rawValue,
                        name: candidate.name,
                        brand: candidate.brand,
                        garmentType: candidate.garmentType,
                        color: candidate.color,
                        cut: candidate.cut)
                },
                previewToken: output.previewToken)
        }

        func style(_ request: WardrobeHostedRequest) async throws -> [WardrobeOutfit] {
            guard let token = request.previewToken else { throw WardrobeFailure.previewRequired }
            let image = request.photo.map {
                WardrobeInspirationImage(mediaType: .imageJpeg, base64: $0.base64EncodedString())
            }
            let output = try await client.styleWardrobe(
                .init(
                    anchorProductId: request.anchorProductID.map { ProductCode($0) },
                    candidateProductIds: request.candidates.map { ProductCode($0.productId) },
                    excludedProductIds: request.excludedProductIDs.map { ProductCode($0) },
                    request: request.request,
                    previewToken: token,
                    inspirationImage: image,
                    consent: true
                ))
            var byID: [String: WardrobeOutfitPiece] = [:]
            for candidate in request.candidates where byID[candidate.productId] == nil {
                byID[candidate.productId] = candidate
            }
            return output.options.enumerated().compactMap { index, option in
                let pieces = option.productIds.compactMap { byID[$0.rawValue] }
                guard pieces.count == option.productIds.count else { return nil }
                return WardrobeOutfit(
                    id: "hosted-\(index)", pieces: pieces, explanation: option.reason, gaps: option.gaps)
            }
        }

        func log(_ action: WardrobeWearAction) async throws -> WardrobeWearReceipt {
            let result = try await client.logProductUse(
                .init(
                    productIds: action.productIDs.map { ProductCode($0) },
                    localDate: action.localDate.rawValue,
                    actionId: action.id
                ))
            if !result.recordedProductIds.isEmpty { app.recordEntityMutation(keys: [.product]) }
            return WardrobeWearReceipt(
                recordedProductIDs: result.recordedProductIds.map(\.rawValue),
                undoToken: result.undoToken)
        }

        func undo(_ token: String, entity: EntityKey) async throws {
            let result = try await client.undoWardrobe(.init(undoToken: token))
            guard result.undone else { throw WardrobeFailure.undoUnavailable }
            app.recordEntityMutation(keys: [entity])
        }

        func uploadInspiration(_ data: Data) async throws -> ImageCode {
            let file = try Self.inspirationFile(data)
            let images = try await PendingImageUploader(entity: .inventorySet, service: client).upload([file])
            guard let image = images.first else { throw WardrobeFailure.invalidPhoto }
            return image
        }

        nonisolated static func strippedJPEGThumbnail(
            from photo: Data, maxPixelSize: Int, encoding: ImageEncoding.Format = .jpeg
        ) throws -> (image: CGImage, data: Data) {
            guard let source = CGImageSourceCreateWithData(photo as CFData, nil),
                let image = CGImageSourceCreateThumbnailAtIndex(
                    source, 0,
                    [
                        kCGImageSourceCreateThumbnailFromImageAlways: true,
                        kCGImageSourceCreateThumbnailWithTransform: true,
                        kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
                    ] as CFDictionary
                )
            else { throw WardrobeFailure.invalidPhoto }
            // Encode only the rendered pixels so the shared image carries no source metadata.
            return (image, try ImageEncoding.encode(image, as: encoding))
        }

        nonisolated private static func inspirationFile(_ photo: Data) throws -> PhotoFile {
            let (_, data) = try strippedJPEGThumbnail(from: photo, maxPixelSize: 1600)
            return try PhotoFile.materialize(
                data, filename: "look-inspiration.jpg", contentType: "image/jpeg")
        }

        func closet(scope: InventoryShelfScope = .me) async throws -> [InventoryShelfItem] {
            var items: [InventoryShelfItem] = []
            var offset = 0
            while true {
                try Task.checkCancellation()
                let page = try await client.inventoryShelf(
                    .init(savedViewId: "wardrobe", scope: scope, offset: offset, limit: 100))
                items.append(contentsOf: page.items)
                guard let next = page.nextOffset else { return items }
                guard next > offset else { throw WardrobeFailure.incompleteCloset }
                offset = next
            }
        }
    }
#endif
