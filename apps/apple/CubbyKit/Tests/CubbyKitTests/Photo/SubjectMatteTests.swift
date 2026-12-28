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
        refine(vision: vision, item: item, surroundings: surroundings) { point -> [UInt8] in
            [200 - green(point), green(point), 0]
        }
    }

    private static func refine(
        vision: (CGPoint) -> Float, item: (CGPoint) -> Float, surroundings: (CGPoint) -> Float,
        color: (CGPoint) -> [UInt8]
    ) -> SubjectMatte.Result {
        var pixels: [UInt8] = []
        for y in 0..<side {
            for x in 0..<side {
                pixels += color(CGPoint(x: x, y: y)) + [255]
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
            surroundings: { !Self.item.contains($0) || hole.contains($0) ? 1 : 0 },
            green: { Self.item.contains($0) && !hole.contains($0) ? 0 : 200 })
        #expect(result.refined)
        #expect(Self.alpha(result, 200, 200) == 0)
        #expect(Self.alpha(result, 130, 200) == 255)
    }

    /// Vision leaves a hole over the middle of a shoe that the item's segmentation claims. The
    /// same claim on something beside the shoe does not bring it in, even one that touches it.
    @Test(arguments: [40, 85])
    func fillsAPanelVisionMissedOnlyInsideTheItem(neighborWidth: Int) {
        let panel = CGRect(x: 150, y: 150, width: 100, height: 100)
        let neighbor = CGRect(x: 20, y: 150, width: neighborWidth, height: 100)
        let result = Self.refine(
            vision: { Self.item.contains($0) && !panel.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) || neighbor.contains($0) ? 1 : 0 },
            surroundings: { Self.item.contains($0) || neighbor.contains($0) ? 0 : 1 })
        #expect(Self.alpha(result, 200, 200) == 255)
        #expect(Self.alpha(result, 40, 200) == 0)
    }

    /// Something lying on the table inside a coiled belt is enclosed too, but table shows around it.
    @Test func leavesOutAThingLyingInsideALoop() {
        let opening = CGRect(x: 120, y: 120, width: 160, height: 160)
        let thing = CGRect(x: 120, y: 120, width: 110, height: 160)
        let result = Self.refine(
            vision: { Self.item.contains($0) && !opening.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) && !opening.contains($0) || thing.contains($0) ? 1 : 0 },
            surroundings: {
                !Self.item.contains($0) || opening.contains($0) && !thing.contains($0) ? 1 : 0
            })
        #expect(Self.alpha(result, 180, 200) == 0)
        #expect(Self.alpha(result, 105, 200) == 255)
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
            vision: { Self.item.contains($0) ? 1 : 0 }, item: { _ in 0 }, surroundings: { _ in 1 },
            green: { _ in 100 })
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

    private static let table: [UInt8] = [150, 130, 100]
    private static let shadedTable: [UInt8] = [75, 65, 50]
    private static let fabric: [UInt8] = [140, 20, 20]

    /// Only Vision vouches for the patch, and the surface half claims it. Beside the item that is
    /// what is left of a shadow. Inside the item it is a label or a sheer panel.
    @Test(arguments: [(x: 300, kept: false), (180, true)])
    func dropsAFaintPatchOnlyBesideTheItem(x: Int, kept: Bool) {
        let patch = CGRect(x: x, y: 150, width: 40, height: 100)
        let result = Self.refine(
            vision: { Self.item.contains($0) || patch.contains($0) ? 1 : 0 },
            item: { patch.contains($0) ? 0.1 : Self.item.contains($0) ? 1 : 0 },
            surroundings: { patch.contains($0) ? 0.3 : Self.item.contains($0) ? 0 : 1 },
            color: {
                patch.contains($0)
                    ? Self.shadedTable : Self.item.contains($0) ? Self.fabric : Self.table
            })
        #expect(kept ? Self.alpha(result, x + 20, 200) > 180 : Self.alpha(result, x + 20, 200) == 0)
        #expect(Self.alpha(result, 120, 120) == 255)
    }

    enum Patch: CaseIterable {
        case shadow, brim, hangerLoop
    }

    /// The segmentations mistake the patch for table. Its color tells whether it can be.
    @Test(arguments: Patch.allCases)
    func givesBackAPatchThatCannotBeShadow(patch: Patch) {
        let area = CGRect(x: 300, y: 150, width: 50, height: 100)
        let loop = CGRect(x: 320, y: 150, width: 5, height: 100)
        let result = Self.refine(
            vision: { Self.item.contains($0) || area.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : 0 },
            surroundings: { area.contains($0) ? 0.5 : Self.item.contains($0) ? 0 : 1 },
            color: {
                if Self.item.contains($0) { return Self.fabric }
                guard area.contains($0) else { return Self.table }
                return switch patch {
                case .shadow: Self.shadedTable
                case .brim: [20, 30, 90]
                case .hangerLoop: loop.contains($0) ? [240, 240, 240] : Self.shadedTable
                }
            })
        #expect(Self.alpha(result, 322, 200) == (patch == .shadow ? 0 : 255))
    }

    /// Threads and table grain can draw the same undecided claims. Only threads show in the photo.
    @Test(arguments: [true, false])
    func keepsUndecidedThreadsButNotGrain(visible: Bool) {
        let fringe = CGRect(x: 300, y: 100, width: 40, height: 200)
        let isThread: (CGPoint) -> Bool = { fringe.contains($0) && Int($0.y) % 8 < 2 }
        let result = Self.refine(
            vision: { Self.item.contains($0) || fringe.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : isThread($0) ? 0.35 : 0 },
            surroundings: { fringe.contains($0) ? 0.5 : Self.item.contains($0) ? 0 : 1 },
            color: {
                Self.item.contains($0)
                    ? Self.fabric : visible && isThread($0) ? [30, 26, 20] : Self.table
            })
        #expect(
            visible ? Self.alpha(result, 320, 200) > 180 : Self.alpha(result, 320, 200) < 40)
        #expect(Self.alpha(result, 320, 204) < 40)
    }
}
