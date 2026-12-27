import CubbyKit
import CubbyPhotoServices
import Testing

struct StagedPhotoDuplicateTests {
    @Test func suggestsOnlyOtherStagedImagesWithSimilarHashes() async {
        let original = ImageCode("IMG-ORIGINAL")
        let reused = ImageCode("IMG-REUSED")
        let matches = await PhotoImportManifest.stagedDuplicateCandidates(
            queries: [
                "original": HashQuery(perceptualHash: .init(value: 0), aspectRatio: 1.5),
                "export": HashQuery(perceptualHash: .init(value: 0b111), aspectRatio: 1.5),
                "unrelated": HashQuery(perceptualHash: .init(value: .max), aspectRatio: 1.5),
                "reused": HashQuery(perceptualHash: .init(value: 0b111), aspectRatio: 1.5),
            ],
            staged: [
                "original": PhotoStagedImage(imageID: original, reusedExisting: false),
                "reused": PhotoStagedImage(imageID: reused, reusedExisting: true),
            ],
            dimensions: ["original": (600, 400), "reused": (600, 400)])

        #expect(matches["original"] == [])
        #expect(matches["export"] == [original])
        #expect(matches["unrelated"] == [])
    }
}
