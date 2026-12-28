import CoreGraphics
import Testing

@testable import CubbyKitPhoto

/// Drawn scenes with drawn segmentations, so the rules that decide what leaves a photo hold
/// without the system models.
@Suite("SubjectMatte")
struct SubjectMatteTests {
    /// A red square item on a green table.
    private static let side = 400
    private static let item = CGRect(x: 100, y: 100, width: 200, height: 200)

    private static func plane(_ value: (CGPoint) -> Float) -> MattePlane {
        var plane = MattePlane(width: side, height: side)
        for y in 0..<side {
            for x in 0..<side { plane.values[y * side + x] = value(CGPoint(x: x, y: y)) }
        }
        return plane
    }

    private static func refine(
        vision: (CGPoint) -> Float, item: (CGPoint) -> Float, surroundings: (CGPoint) -> Float,
        green: (CGPoint) -> UInt8 = { Self.item.contains($0) ? 0 : 200 }
    ) -> SubjectMatte.Result {
        var pixels: [UInt8] = []
        for y in 0..<side {
            for x in 0..<side {
                let value = green(CGPoint(x: x, y: y))
                pixels += [200 - value, value, 0, 255]
            }
        }
        return SubjectMatte.refine(
            pixels: pixels, vision: plane(vision), item: plane(item),
            surroundings: plane(surroundings), maskCell: 4)
    }

    private static func alpha(_ result: SubjectMatte.Result, _ x: Int, _ y: Int) -> UInt8 {
        result.pixels[(y * side + x) * 4 + 3]
    }

    @Test func removesACastShadowVisionKept() {
        let shadow = CGRect(x: 300, y: 120, width: 40, height: 180)
        let result = Self.refine(
            vision: { Self.item.contains($0) || shadow.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : 0 },
            surroundings: { Self.item.contains($0) ? 0 : 1 })
        #expect(result.refined)
        #expect(Self.alpha(result, 320, 200) == 0)
        #expect(Self.alpha(result, 200, 200) == 255)
        #expect(result.bounds == Self.item)
    }

    @Test func opensAnEnclosedHole() {
        let hole = CGRect(x: 160, y: 160, width: 80, height: 80)
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) && !hole.contains($0) ? 1 : 0 },
            surroundings: { !Self.item.contains($0) || hole.contains($0) ? 1 : 0 })
        #expect(result.refined)
        #expect(Self.alpha(result, 200, 200) == 0)
        #expect(Self.alpha(result, 130, 200) == 255)
    }

    /// A pale garment on a pale table: neither segmentation is sure of part of it.
    @Test(arguments: [(item: Float(0), surroundings: Float(0)), (0.3, 0.3), (0.5, 0.6)])
    func keepsFabricTheSurfaceOnlyHalfClaims(item: Float, surroundings: Float) {
        let pale = CGRect(x: 100, y: 100, width: 200, height: 90)
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 },
            item: { pale.contains($0) ? item : Self.item.contains($0) ? 1 : 0 },
            surroundings: { pale.contains($0) ? surroundings : Self.item.contains($0) ? 0 : 1 },
            green: { _ in 100 })
        #expect(Self.alpha(result, 200, 140) > 200)
        #expect(Self.alpha(result, 200, 250) == 255)
    }

    @Test func keepsVisionsMaskWhenTheSurfaceClaimsNearlyEverything() {
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 }, item: { _ in 0 }, surroundings: { _ in 1 })
        #expect(!result.refined)
        #expect(result.removedShare > SubjectMatte.maximumRemovedShare)
        #expect(Self.alpha(result, 200, 200) == 255)
        #expect(Self.alpha(result, 50, 50) == 0)
    }

    @Test func keepsVisionsMaskWhenNeitherSegmentationFindsAnything() {
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 }, item: { _ in 0 }, surroundings: { _ in 0 })
        #expect(Self.alpha(result, 200, 200) == 255)
        #expect(Self.alpha(result, 50, 50) == 0)
    }

    @Test func repaintsEdgePixelsThatMixInTheTable() {
        let core = Self.item.insetBy(dx: 1, dy: 1)
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : 0 },
            surroundings: { Self.item.contains($0) ? 0 : 1 },
            green: { core.contains($0) ? 0 : Self.item.contains($0) ? 100 : 200 })
        let edge = (200 * Self.side + 100) * 4
        #expect(result.pixels[edge + 3] == 255)
        #expect(result.pixels[edge] > 190)
        #expect(result.pixels[edge + 1] < 10)
    }

    /// Something small that the surface claims without conviction is a cord, not table.
    @Test(arguments: [(claim: Float(0.6), kept: true), (1, false)])
    func keepsASmallPatchTheSurfaceDoubts(claim: Float, kept: Bool) {
        let loop = CGRect(x: 300, y: 200, width: 12, height: 12)
        let result = Self.refine(
            vision: { Self.item.contains($0) || loop.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : 0 },
            surroundings: { loop.contains($0) ? claim : Self.item.contains($0) ? 0 : 1 })
        #expect(Self.alpha(result, 306, 206) == (kept ? 255 : 0))
    }
}
