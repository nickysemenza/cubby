import CoreGraphics
import CubbyKit
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers

@testable import CubbyPhotoServices

@MainActor
@Suite("Durable photo selection")
struct PhotoImportSelectionRecoveryTests {
    @Test func interruptedReplacementKeepsPriorJournalAndRetryUsesNewBytes() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = directory.appendingPathComponent("test.selection")
        let previous = try selection(id: "previous", width: 8)
        let validReplacement = try selection(id: "replacement", width: 12)
        let missing = try PhotoFile(
            url: directory.appendingPathComponent("missing.png"), filename: "missing.png",
            contentType: "image/png", size: 10, width: 8, height: 8)
        let missingItem = PhotoSelectionItem(file: missing, preview: previous.preview, id: "missing")

        let original = try prepare([previous], at: journal)
        #expect(throws: (any Error).self) {
            try prepare([validReplacement, missingItem], at: journal)
        }
        let reread = try JSONDecoder().decode(
            PhotoImportSelectionCheckpoint.self, from: Data(contentsOf: journal))
        #expect(reread.entries.map(\.id) == [previous.id])

        let replacement = try prepare([validReplacement], at: journal)
        let restored = await replacement.selection()
        #expect(restored.unavailable.isEmpty)
        let recovered = try #require(restored.items.first)
        #expect(recovered.id == validReplacement.id)
        guard case .file(let restoredFile) = recovered.source else {
            Issue.record("Expected a recovered local file")
            return
        }
        #expect(restoredFile.width == 12)
        #expect(original.entries.first?.fileURL != replacement.entries.first?.fileURL)
    }

    @Test func recoveryRestoresCaptureTimeAndReportsMissingLocator() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let time = Date(timeIntervalSince1970: 1_800_000_000)
        let item = try selection(id: "camera", width: 8, capturedAt: time)
        var checkpoint = try prepare([item], at: directory.appendingPathComponent("test.selection"))
        checkpoint.entries.append(.init(id: "invalid", filename: "lost.png", capturedAt: time))

        let restored = await checkpoint.selection()
        #expect(restored.items.map(\.id) == [item.id])
        #expect(restored.items.first?.capturedAt == time)
        #expect(restored.unavailable.map(\.id) == ["invalid"])
    }

    @Test func staleHandoffDoesNotAcquireOnlyTheStillPendingPhotos() async throws {
        let item = try selection(id: "pending", width: 8)
        let manifest = PhotoImportManifest(items: [item])
        manifest.markSelectedUnattached()
        let host = "test-photo-recovery.example.invalid"
        let client = CubbyClient(
            baseURL: try #require(URL(string: "https://\(host)")),
            credentials: CredentialProvider(host: host, store: InMemorySessionTokenStore()))

        // Both IDs must be acquired together. Nothing in this path should reach the client.
        do {
            _ = try await manifest.makePendingCommit(photoIDs: [item.id, "stale"], client: client)
            Issue.record("A handoff must reject the entire request when any ID is stale")
        } catch {
            #expect(
                (error as? any LocalizedError)?.errorDescription
                    == "Choose a destination for every photo before adding the batch.")
        }
        #expect(!manifest.isLocked(item.id))
        #expect(manifest.pendingPhotoIDs == [item.id])
    }

    private func prepare(
        _ items: [PhotoSelectionItem], at url: URL
    ) throws -> PhotoImportSelectionCheckpoint {
        try PhotoImportSelectionCheckpoint.prepare(
            items: items, runID: nil, createRun: nil, notificationsRequested: false, at: url)
    }

    private func temporaryDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }

    private func selection(id: String, width: Int, capturedAt: Date? = nil) throws -> PhotoSelectionItem {
        let image = try #require(
            CGContext(
                data: nil, width: width, height: 8, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let data = NSMutableData()
        let destination = try #require(
            CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, nil)
        try #require(CGImageDestinationFinalize(destination))
        let file = try PhotoFile.materialize(
            data as Data, filename: "\(id).png", capturedAt: capturedAt)
        return PhotoSelectionItem(file: file, preview: image, id: id)
    }
}
