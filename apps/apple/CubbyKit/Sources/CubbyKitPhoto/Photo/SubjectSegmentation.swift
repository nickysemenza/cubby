import CoreGraphics
import CoreVideo
import Foundation
import Vision

/// Full-resolution segmentations of a subject and of the surface around it, both seeded from
/// Vision's coarse foreground mask. `SubjectMatte` combines them.
enum SubjectSegmentation {
    struct Masks: Sendable {
        var item: MattePlane
        var surroundings: MattePlane
    }

    /// The model sees a fixed-size input, so a cord a few pixels wide vanishes in the whole
    /// frame. A last pass over tiles this large, enlarged to `tileInput`, resolves it.
    private static let tileSide = 640
    private static let tileInput = 1024

    /// Downloads the system's segmentation model on first use, once for all concurrent lifts.
    static func prepare() async throws { try await preparation.run() }

    private static let preparation = SharedPreparation(downloadAssets)

    private static func downloadAssets() async throws {
        let request = GenerateIterativeSegmentationRequest(
            seedScribbleBuffer: try seedBuffer(MattePlane(width: 16, height: 16)) { _ in true })
        if case .ready = await request.assetStatus { return }
        do {
            try await request.downloadAssets(
                progress: ProgressManager(totalCount: 1).subprogress(assigningCount: 1))
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw SubjectLift.Failure.modelUnavailable
        }
    }

    /// - Parameters:
    ///   - image: the subject with some margin, at `vision`'s size or larger.
    ///   - frame: `image` rendered onto an opaque white canvas at `vision`'s dimensions.
    ///   - vision: Vision's foreground mask over the same area, at the output size.
    ///   - maskCell: output pixels covered by one native pixel of Vision's mask.
    static func segment(
        _ image: CGImage, frame: CGImage, vision: MattePlane, maskCell: Double
    ) async throws -> Masks {
        let width = vision.width
        let height = vision.height
        // Well inside and well outside the coarse outline, where it can be trusted.
        let inside = vision.boxMinimum(radius: max(2, subjectShortSide(vision) * 3 / 100))
        let outside = vision.boxMaximum(radius: max(2, Int((maskCell * 4).rounded(.up))))
        let empty = MattePlane(width: width, height: height)
        async let firstItem = perform(on: frame, seededFrom: vision) { inside.values[$0] > 0.9 }
        async let firstSurroundings = perform(on: frame, seededFrom: vision) {
            outside.values[$0] < 0.02
        }
        let first = Masks(
            item: try await firstItem ?? empty,
            surroundings: try await firstSurroundings ?? empty)
        let nearby = vision.boxMaximum(radius: max(2, Int((maskCell * 2.5).rounded(.up))))
        // Seeding again from what each found reaches parts that lie apart from the main shape.
        // Whatever Vision kept and the surface does not claim at all is still item.
        async let coarseItem = perform(on: frame, seededFrom: vision) {
            first.item.values[$0] > 0.8
                || (vision.values[$0] > 0.9 && first.surroundings.values[$0] < 0.1)
        }
        async let coarseSurroundings = perform(on: frame, seededFrom: vision) {
            (first.surroundings.values[$0] > 0.6 && first.item.values[$0] < 0.2)
                || nearby.values[$0] < 0.02
        }
        let coarse = Masks(
            item: try await coarseItem ?? first.item,
            surroundings: try await coarseSurroundings ?? first.surroundings)

        var item = MattePlane(width: width, height: height)
        var surroundings = item
        var weights = item
        for tileY in tileOrigins(height) {
            for tileX in tileOrigins(width) {
                try Task.checkCancellation()
                let tile = try await segmentTile(
                    image, x: tileX, y: tileY, vision: vision, coarse: coarse)
                for y in 0..<tile.item.height {
                    let rowWeight = feather(y, of: tile.item.height)
                    for x in 0..<tile.item.width {
                        let from = y * tile.item.width + x
                        let to = (tileY + y) * width + tileX + x
                        let weight = rowWeight * feather(x, of: tile.item.width)
                        item.values[to] += tile.item.values[from] * weight
                        surroundings.values[to] += tile.surroundings.values[from] * weight
                        weights.values[to] += weight
                    }
                }
            }
        }
        for i in weights.values.indices {
            // A tile resolves cords the whole frame cannot, but lacks the context to recognize
            // a shadow or a strap that matches the table. So it only shares the decision, and
            // never takes away what the whole frame found.
            let wholeItem = max(0, coarse.item.values[i])
            let wholeSurroundings = max(0, coarse.surroundings.values[i])
            let sharedItem = (wholeItem + item.values[i] / weights.values[i]) / 2
            let sharedSurroundings =
                (wholeSurroundings + surroundings.values[i] / weights.values[i]) / 2
            let keepsWhole = wholeItem * sharedSurroundings > sharedItem * wholeSurroundings
            item.values[i] = keepsWhole ? wholeItem : sharedItem
            surroundings.values[i] = keepsWhole ? wholeSurroundings : sharedSurroundings
        }
        return Masks(item: item, surroundings: surroundings)
    }

    private static func segmentTile(
        _ image: CGImage, x: Int, y: Int, vision: MattePlane, coarse: Masks
    ) async throws -> Masks {
        let width = min(tileSide, vision.width)
        let height = min(tileSide, vision.height)
        let mask = vision.cropped(x: x, y: y, width: width, height: height)
        let item = coarse.item.cropped(x: x, y: y, width: width, height: height)
        let surroundings = coarse.surroundings.cropped(x: x, y: y, width: width, height: height)
        // Nothing to sharpen where the tile holds only item or only surface.
        guard mask.values.contains(where: { $0 > 0.5 }),
            surroundings.values.contains(where: { $0 > 0.1 })
        else { return Masks(item: item, surroundings: surroundings) }

        let scaleX = Double(image.width) / Double(vision.width)
        let scaleY = Double(image.height) / Double(vision.height)
        guard
            let crop = image.cropping(
                to: CGRect(
                    x: Double(x) * scaleX, y: Double(y) * scaleY, width: Double(width) * scaleX,
                    height: Double(height) * scaleY))
        else { throw ImageEncoding.Failure.cannotDraw }
        let enlargement = Double(tileInput) / Double(max(width, height))
        let inputWidth = Int((Double(width) * enlargement).rounded())
        let inputHeight = Int((Double(height) * enlargement).rounded())
        let input = try SubjectLift.resized(crop, width: inputWidth, height: inputHeight)
        let seeds = (
            item: item.scaled(width: inputWidth, height: inputHeight),
            surroundings: surroundings.scaled(width: inputWidth, height: inputHeight)
        )
        async let sharpItem = perform(on: input, seededFrom: seeds.item) {
            seeds.item.values[$0] > 0.8 && seeds.surroundings.values[$0] < 0.25
        }
        async let sharpSurroundings = perform(on: input, seededFrom: seeds.surroundings) {
            seeds.surroundings.values[$0] > 0.9 && seeds.item.values[$0] < 0.1
        }
        return Masks(
            item: try await sharpItem?.scaled(width: width, height: height) ?? item,
            surroundings: try await sharpSurroundings?.scaled(width: width, height: height)
                ?? surroundings)
    }

    /// Evenly spaced tile positions that overlap by at least a fifth of a tile.
    private static func tileOrigins(_ length: Int) -> [Int] {
        guard length > tileSide else { return [0] }
        let steps = Int((Double(length - tileSide) / Double(tileSide * 4 / 5)).rounded(.up))
        return (0...steps).map { $0 * (length - tileSide) / steps }
    }

    /// Fades a tile out toward its edges so neighboring tiles blend.
    private static func feather(_ position: Int, of length: Int) -> Float {
        let edge = min(position, length - 1 - position) + 1
        return min(1, Float(edge) / Float(tileSide / 5))
    }

    private static func subjectShortSide(_ mask: MattePlane) -> Int {
        guard let bounds = mask.bounds(above: 0.5) else { return 0 }
        return Int(min(bounds.width, bounds.height))
    }

    /// Nil when no pixel qualifies as a seed or the model finds nothing.
    private static func perform(
        on image: CGImage, seededFrom plane: MattePlane, where isSeed: (Int) -> Bool
    ) async throws -> MattePlane? {
        guard plane.values.indices.contains(where: isSeed) else { return nil }
        let request = GenerateIterativeSegmentationRequest(
            seedScribbleBuffer: try seedBuffer(plane, where: isSeed))
        request.qualityLevel = .accurate
        guard let observation = try await request.perform(on: image) else { return nil }
        return observation.pixelBuffer.withUnsafeBuffer { MattePlane($0) }
            .scaled(width: plane.width, height: plane.height)
    }

    private static func seedBuffer(
        _ plane: MattePlane, where isSeed: (Int) -> Bool
    ) throws -> CVReadOnlyPixelBuffer {
        var created: CVPixelBuffer?
        CVPixelBufferCreate(
            nil, plane.width, plane.height, kCVPixelFormatType_OneComponent8,
            [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &created)
        guard let buffer = created else { throw ImageEncoding.Failure.cannotDraw }
        do {
            CVPixelBufferLockBaseAddress(buffer, [])
            defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
            let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
            guard let base = CVPixelBufferGetBaseAddress(buffer) else {
                throw ImageEncoding.Failure.cannotDraw
            }
            for y in 0..<plane.height {
                let row = (base + y * bytesPerRow).assumingMemoryBound(to: UInt8.self)
                for x in 0..<plane.width { row[x] = isSeed(y * plane.width + x) ? 255 : 0 }
            }
        }
        return CVReadOnlyPixelBuffer(unsafeBuffer: buffer)
    }
}
