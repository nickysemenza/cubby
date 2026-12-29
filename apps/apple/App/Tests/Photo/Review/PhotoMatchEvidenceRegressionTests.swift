import CoreGraphics
import CubbyKit
import Foundation
import Testing

@testable import CubbyPhotoServices

@MainActor
@Suite("Photo match evidence regressions", .timeLimit(.minutes(1)))
struct PhotoMatchEvidenceRegressionTests {
    @Test func aChangedFingerprintDropsOldReviewEvidenceAndEditsInvalidateStoredMatches() async throws {
        let matches = PhotoMatchStore()
        let host = "photos-evidence.example.invalid"
        let credentials = InMemorySessionTokenStore()
        try credentials.save(.bearer("test-photos-token"), for: host)
        StubURLProtocol<Self>.handler.withLock {
            $0 = { _ in (200, Data(#"{"algorithmRevision":1,"items":[],"repair":[]}"#.utf8)) }
        }
        defer { StubURLProtocol<Self>.handler.withLock { $0 = nil } }
        let client = CubbyClient(
            baseURL: try #require(URL(string: "https://\(host)")),
            credentials: CredentialProvider(host: host, store: credentials),
            session: StubURLProtocol<Self>.session())
        let preview = try #require(
            CGContext(
                data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 8,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let file = try PhotoFile(
            url: URL(fileURLWithPath: "/unused-test-photo.png"), filename: "fixture.png",
            contentType: "image/png", size: 1, width: 2, height: 2)
        let original = HashQuery(perceptualHash: .init(value: 0), aspectRatio: 1)
        var first = PhotoSelectionItem(file: file, preview: preview, query: original, id: "first")
        let existingImage = ImageCode("IMG-0001")
        first.existingImageID = existingImage
        let second = PhotoSelectionItem(file: file, preview: preview, query: original, id: "second")

        try await matches.check([first, second], client: client)

        #expect(matches.candidates[second.id]?.map(\.id) == [existingImage])
        #expect(matches.sightingCandidates[second.id]?.isEmpty == true)
        let edited = HashQuery(perceptualHash: .init(value: .max), aspectRatio: 1)
        await matches.registerBatch([second.id: edited])
        #expect(matches.candidates[second.id]?.isEmpty == true)
        #expect(matches.hasKnownResult(for: second.id))

        matches.invalidateMatches(for: [second.id])
        #expect(!matches.hasKnownResult(for: second.id))
        #expect(matches.inspectorSnapshot(for: second.id).registeredQuery == nil)
        #expect(matches.hasKnownResult(for: first.id))
    }

    @Test func timestampCaptureWindowIncludesTheLastMillisecond() throws {
        let descriptor = EntityCatalog[.inventory]
        let key = try #require(PhotoEntityChooserModel.semanticDateKey(for: descriptor))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(secondsFromGMT: 0))
        let day = Date(timeIntervalSince1970: 0)
        let filters = PhotoEntityChooserModel.captureWindowFilters(
            descriptor: descriptor, key: key, first: day, last: day,
            before: 0, after: 0, calendar: calendar)
        #expect(filters["verifiedTo"]?.first == "1970-01-01T23:59:59.999Z")
    }
}
