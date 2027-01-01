import CoreGraphics
import CubbyAppCore
import CubbyKit
import CubbyPhotoServices
import CubbyTestSupport
import Foundation
import SwiftUI
import Synchronization
import Testing

@testable import CubbyRecordWorkflows

private typealias PhotoSelectionStub = StubURLProtocol<EntityPhotoSelectionTests>

@Suite("Editor photo selections", .serialized)
@MainActor
struct EntityPhotoSelectionTests {
    private func item(_ id: String, imageID: String) throws -> PhotoSelectionItem {
        let image = try #require(
            CGContext(
                data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 8,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let file = try PhotoFile(
            url: URL(fileURLWithPath: "/unused"), filename: "photo.jpg", contentType: "image/jpeg",
            size: 1, width: 2, height: 2)
        var item = PhotoSelectionItem(file: file, preview: image, id: id)
        item.existingImageID = ImageCode(imageID)
        return item
    }

    @Test func limitedPickerKeepsIdentityAcrossRetries() {
        let bytes = Data([1, 2])
        #expect(PhotoSelectionItem.pickerID(identifier: "asset", data: bytes) == "asset")
        let first = PhotoSelectionItem.pickerID(identifier: nil, data: bytes)
        #expect(PhotoSelectionItem.pickerID(identifier: nil, data: Data([1, 2])) == first)
        #expect(PhotoSelectionItem.pickerID(identifier: nil, data: Data([2, 1])) != first)
    }

    @Test func removingLastSelectionAfterStaleSaveDoesNotSubmitIt() async throws {
        defer { PhotoSelectionStub.handler.withLock { $0 = nil } }
        let writes = Mutex<[JSONValue]>([])
        let reads = Mutex(0)
        PhotoSelectionStub.handler.withLock { handler in
            handler = { request in
                let body = StubNetworking.operationInput(of: request) ?? .null
                let response: JSONValue
                let status: Int
                if request.url?.path.hasSuffix("entity.mutate") == true {
                    let count = writes.withLock {
                        $0.append(body); return $0.count
                    }
                    status = count == 1 ? 409 : 200
                    response =
                        count == 1
                        ? ["code": "CONFLICT", "reason": "RECORD_EDIT_STALE", "message": "Changed"]
                        : ["action": "update", "item": ["id": "PUR-2345"]]
                } else {
                    let first = reads.withLock {
                        $0 += 1; return $0 == 1
                    }
                    status = 200
                    response = [
                        "id": "PUR-2345", "notes": first ? "Opening" : "Other note", "attachments": [],
                        "presentation": [
                            "version": 1, "surface": "native", "actions": ["edit"], "sections": [],
                            "revision": first ? "1.opening.gallery" : "1.reviewed.gallery",
                            "editor": ["intents": ["full": ["notes", "pendingImageIds"]]],
                        ],
                    ]
                }
                return (status, (try? JSONEncoder().encode(response)) ?? Data())
            }
        }
        let app = AppModel.preview(signedIn: true, protocolClass: PhotoSelectionStub.self)
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.purchase], mode: .update(id: "PUR-2345"),
            client: app.client, nativePresentation: true)
        await model.load()
        #expect(model.stage(["notes": "My notes"]))
        var selected: [PhotoSelectionItem] = []
        let binding = EntityEditorSheet.photoSelectionBinding(
            Binding(get: { selected }, set: { selected = $0 }), model: model)
        var photo = try item("one", imageID: "IMG-5678")
        photo.existingImageID = nil
        binding.wrappedValue.append(photo)
        binding.wrappedValue.append(photo)
        var uploads = 0
        func upload(_: PhotoSelectionItem, _: Int, _: Int) async throws -> ImageCode? {
            uploads += 1
            return ImageCode("IMG-5678")
        }
        try await EntityEditorSheet.uploadSelections(binding, upload: upload)
        #expect(model.pendingUploads == [ImageCode("IMG-5678")])
        #expect(await model.save() == false)
        await model.readLatestAfterConflict()
        #expect(model.canKeepEditsOnLatest)
        model.keepEditsOnLatest()
        binding.wrappedValue.append(photo)
        try await EntityEditorSheet.uploadSelections(binding, upload: upload)
        #expect(selected.count == 1)
        #expect(uploads == 1)
        binding.wrappedValue.removeAll()
        #expect(model.pendingUploads.isEmpty)
        #expect(await model.save())
        let sent = writes.withLock { $0 }
        #expect(sent.last?["data"] == ["notes": "My notes"])
    }
    @Test func partialRemovalKeepsUploadedIDsAndLastRemovalClearsDirty() async throws {
        let app = AppModel.preview(signedIn: true)
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.purchase], mode: .update(id: "PUR-2345"),
            client: app.client, original: ["id": "PUR-2345", "notes": "Opening", "attachments": []])
        var selected: [PhotoSelectionItem] = []
        let binding = EntityEditorSheet.photoSelectionBinding(
            Binding(get: { selected }, set: { selected = $0 }), model: model)
        var first = try item("one", imageID: "IMG-5678")
        var second = try item("two", imageID: "IMG-6789")
        first.existingImageID = nil
        second.existingImageID = nil
        binding.wrappedValue = [first, second]
        var uploads: [String] = []
        func upload(_ item: PhotoSelectionItem, _: Int, _: Int) async throws -> ImageCode? {
            uploads.append(item.id)
            return ImageCode(item.id == "one" ? "IMG-5678" : "IMG-6789")
        }
        try await EntityEditorSheet.uploadSelections(binding, upload: upload)
        #expect(uploads == ["one", "two"])
        binding.wrappedValue.removeAll { $0.id == "one" }
        try await EntityEditorSheet.uploadSelections(binding, upload: upload)
        #expect(uploads == ["one", "two"])
        #expect(model.pendingUploads == [ImageCode("IMG-6789")])
        #expect(try model.patch().values["pendingImageIds"] == ["IMG-6789"])
        binding.wrappedValue.removeAll()
        #expect(model.pendingUploads.isEmpty)
        #expect(!model.isDirty)
        #expect(!model.canSave)
        #expect(try model.patch().isEmpty)
    }

}
