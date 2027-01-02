import CoreGraphics
import Testing

@testable import CubbyKitPhoto

/// Drawn scenes with drawn segmentations, so the rules that decide what leaves a photo hold
/// without the system models.
@Suite("SubjectMatte")
struct SubjectMatteTests {
    /// A red square item on a green table.
    private static let side = 200
    private static let item = CGRect(x: 50, y: 50, width: 100, height: 100)

    private static func plane(_ value: (CGPoint) -> Float) -> MattePlane {
        var plane = MattePlane(width: side, height: side)
        plane.values.withUnsafeMutableBufferPointer { buffer in
            for y in 0..<side {
                let row = y * side
                for x in 0..<side { buffer[row + x] = value(CGPoint(x: x, y: y)) }
            }
        }
        return plane
    }

    private static func refine(
        vision: (CGPoint) -> Float, item: (CGPoint) -> Float, surroundings: (CGPoint) -> Float,
        green: (CGPoint) -> UInt8 = { Self.item.contains($0) ? 0 : 200 }
    ) -> SubjectMatte.Result {
        refine(vision: vision, item: item, surroundings: surroundings) { point -> (UInt8, UInt8, UInt8) in
            let g = green(point)
            return (200 - g, g, 0)
        }
    }

    private static func refine(
        vision: (CGPoint) -> Float, item: (CGPoint) -> Float, surroundings: (CGPoint) -> Float,
        color: (CGPoint) -> (UInt8, UInt8, UInt8)
    ) -> SubjectMatte.Result {
        var pixels = [UInt8](repeating: 255, count: side * side * 4)
        pixels.withUnsafeMutableBufferPointer { buffer in
            for y in 0..<side {
                let row = y * side
                for x in 0..<side {
                    let (r, g, b) = color(CGPoint(x: x, y: y))
                    let offset = (row + x) * 4
                    buffer[offset] = r
                    buffer[offset + 1] = g
                    buffer[offset + 2] = b
                }
            }
        }
        return SubjectMatte.refine(
            pixels: pixels, vision: plane(vision), item: plane(item),
            surroundings: plane(surroundings), maskCell: 2)
    }

    private static func alpha(_ result: SubjectMatte.Result, _ x: Int, _ y: Int) -> UInt8 {
        result.pixels[(y * side + x) * 4 + 3]
    }

    @Test func removesACastShadowVisionKept() {
        let shadow = CGRect(x: 150, y: 60, width: 20, height: 90)
        let result = Self.refine(
            vision: { Self.item.contains($0) || shadow.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : 0 },
            surroundings: { Self.item.contains($0) ? 0 : 1 })
        #expect(result.refined)
        #expect(Self.alpha(result, 160, 100) == 0)
        #expect(Self.alpha(result, 100, 100) == 255)
        #expect(result.bounds == Self.item)
    }

    @Test func opensAnEnclosedHole() {
        let hole = CGRect(x: 80, y: 80, width: 40, height: 40)
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) && !hole.contains($0) ? 1 : 0 },
            surroundings: { !Self.item.contains($0) || hole.contains($0) ? 1 : 0 },
            green: { Self.item.contains($0) && !hole.contains($0) ? 0 : 200 })
        #expect(result.refined)
        #expect(Self.alpha(result, 100, 100) == 0)
        #expect(Self.alpha(result, 65, 100) == 255)
    }

    /// Vision leaves a hole over the middle of a shoe that the item's segmentation claims. The
    /// same claim on something beside the shoe does not bring it in, even one that touches it.
    @Test(arguments: [20, 42])
    func fillsAPanelVisionMissedOnlyInsideTheItem(neighborWidth: Int) {
        let panel = CGRect(x: 75, y: 75, width: 50, height: 50)
        let neighbor = CGRect(x: 10, y: 75, width: neighborWidth, height: 50)
        let result = Self.refine(
            vision: { Self.item.contains($0) && !panel.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) || neighbor.contains($0) ? 1 : 0 },
            surroundings: { Self.item.contains($0) || neighbor.contains($0) ? 0 : 1 })
        #expect(Self.alpha(result, 100, 100) == 255)
        #expect(Self.alpha(result, 20, 100) == 0)
    }

    /// Something lying on the table inside a coiled belt is enclosed too, but table shows around it.
    @Test func leavesOutAThingLyingInsideALoop() {
        let opening = CGRect(x: 60, y: 60, width: 80, height: 80)
        let thing = CGRect(x: 60, y: 60, width: 55, height: 80)
        let result = Self.refine(
            vision: { Self.item.contains($0) && !opening.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) && !opening.contains($0) || thing.contains($0) ? 1 : 0 },
            surroundings: {
                !Self.item.contains($0) || opening.contains($0) && !thing.contains($0) ? 1 : 0
            })
        #expect(Self.alpha(result, 90, 100) == 0)
        #expect(Self.alpha(result, 52, 100) == 255)
    }

    /// A pale garment on a pale table: neither segmentation is sure of part of it.
    @Test(arguments: [(item: Float(0), surroundings: Float(0)), (0.3, 0.3), (0.5, 0.6)])
    func keepsFabricTheSurfaceOnlyHalfClaims(item: Float, surroundings: Float) {
        let pale = CGRect(x: 50, y: 50, width: 100, height: 45)
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 },
            item: { pale.contains($0) ? item : Self.item.contains($0) ? 1 : 0 },
            surroundings: { pale.contains($0) ? surroundings : Self.item.contains($0) ? 0 : 1 },
            green: { _ in 100 })
        #expect(Self.alpha(result, 100, 70) > 200)
        #expect(Self.alpha(result, 100, 125) == 255)
    }

    @Test func keepsVisionsMaskWhenTheSurfaceClaimsNearlyEverything() {
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 }, item: { _ in 0 }, surroundings: { _ in 1 },
            green: { _ in 100 })
        #expect(!result.refined)
        #expect(result.removedShare > SubjectMatte.maximumRemovedShare)
        #expect(Self.alpha(result, 100, 100) == 255)
        #expect(Self.alpha(result, 25, 25) == 0)
    }

    @Test func keepsVisionsMaskWhenNeitherSegmentationFindsAnything() {
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 }, item: { _ in 0 }, surroundings: { _ in 0 })
        #expect(Self.alpha(result, 100, 100) == 255)
        #expect(Self.alpha(result, 25, 25) == 0)
    }

    @Test func repaintsEdgePixelsThatMixInTheTable() {
        let core = Self.item.insetBy(dx: 1, dy: 1)
        let result = Self.refine(
            vision: { Self.item.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : 0 },
            surroundings: { Self.item.contains($0) ? 0 : 1 },
            green: { core.contains($0) ? 0 : Self.item.contains($0) ? 100 : 200 })
        let edge = (100 * Self.side + 50) * 4
        #expect(result.pixels[edge + 3] == 255)
        #expect(result.pixels[edge] > 190)
        #expect(result.pixels[edge + 1] < 10)
    }

    private static let table: (UInt8, UInt8, UInt8) = (150, 130, 100)
    private static let shadedTable: (UInt8, UInt8, UInt8) = (75, 65, 50)
    private static let fabric: (UInt8, UInt8, UInt8) = (140, 20, 20)

    /// Only Vision vouches for the patch, and the surface half claims it. Beside the item that is
    /// what is left of a shadow. Inside the item it is a label or a sheer panel.
    @Test(arguments: [(x: 150, kept: false), (90, true)])
    func dropsAFaintPatchOnlyBesideTheItem(x: Int, kept: Bool) {
        let patch = CGRect(x: x, y: 75, width: 20, height: 50)
        let result = Self.refine(
            vision: { Self.item.contains($0) || patch.contains($0) ? 1 : 0 },
            item: { patch.contains($0) ? 0.1 : Self.item.contains($0) ? 1 : 0 },
            surroundings: { patch.contains($0) ? 0.3 : Self.item.contains($0) ? 0 : 1 },
            color: {
                patch.contains($0)
                    ? Self.shadedTable : Self.item.contains($0) ? Self.fabric : Self.table
            })
        #expect(kept ? Self.alpha(result, x + 10, 100) > 180 : Self.alpha(result, x + 10, 100) == 0)
        #expect(Self.alpha(result, 60, 60) == 255)
    }

    enum Patch: CaseIterable {
        case shadow, brim, hangerLoop
    }

    /// The segmentations mistake the patch for table. Its color tells whether it can be.
    @Test(arguments: Patch.allCases)
    func givesBackAPatchThatCannotBeShadow(patch: Patch) {
        let area = CGRect(x: 150, y: 75, width: 25, height: 50)
        let loop = CGRect(x: 160, y: 75, width: 4, height: 50)
        let result = Self.refine(
            vision: { Self.item.contains($0) || area.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : 0 },
            surroundings: { area.contains($0) ? 0.5 : Self.item.contains($0) ? 0 : 1 },
            color: {
                if Self.item.contains($0) { return Self.fabric }
                guard area.contains($0) else { return Self.table }
                return switch patch {
                case .shadow: Self.shadedTable
                case .brim: (20, 30, 90)
                case .hangerLoop: loop.contains($0) ? (240, 240, 240) : Self.shadedTable
                }
            })
        #expect(Self.alpha(result, 162, 100) == (patch == .shadow ? 0 : 255))
    }

    /// Threads and table grain can draw the same undecided claims. Only threads show in the photo.
    @Test(arguments: [true, false])
    func keepsUndecidedThreadsButNotGrain(visible: Bool) {
        let fringe = CGRect(x: 150, y: 50, width: 20, height: 100)
        let isThread: (CGPoint) -> Bool = { fringe.contains($0) && Int($0.y) % 8 < 2 }
        let result = Self.refine(
            vision: { Self.item.contains($0) || fringe.contains($0) ? 1 : 0 },
            item: { Self.item.contains($0) ? 1 : isThread($0) ? 0.35 : 0 },
            surroundings: { fringe.contains($0) ? 0.5 : Self.item.contains($0) ? 0 : 1 },
            color: {
                Self.item.contains($0)
                    ? Self.fabric : visible && isThread($0) ? (30, 26, 20) : Self.table
            })
        #expect(
            visible ? Self.alpha(result, 160, 96) > 180 : Self.alpha(result, 160, 96) < 40)
        #expect(Self.alpha(result, 160, 100) < 40)
    }
}
