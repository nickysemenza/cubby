import CoreGraphics
import CoreVideo
import CubbyKitCore
import Foundation
import Vision

/// Uncropped Vision foreground-instance mask quality metrics computed before cropping.
public struct SubjectLiftMaskQuality: Sendable, Hashable {
    public let foregroundShare: Double
    public let dominantInstanceShare: Double
    public let edgeContactShare: Double
    public let instanceCount: Int
    public let rejectionReason: String?

    public init(
        foregroundShare: Double,
        dominantInstanceShare: Double,
        edgeContactShare: Double,
        instanceCount: Int,
        rejectionReason: String? = nil
    ) {
        self.foregroundShare = foregroundShare
        self.dominantInstanceShare = dominantInstanceShare
        self.edgeContactShare = edgeContactShare
        self.instanceCount = instanceCount
        self.rejectionReason = rejectionReason
    }

    /// Pure quality gate rejecting tiny specks, full-frame scenes, border-heavy scenes,
    /// and fragmented multi-subject clutter while allowing clean single items and multipacks.
    public static func evaluateRejection(
        foregroundShare: Double,
        dominantInstanceShare: Double,
        edgeContactShare: Double,
        instanceCount: Int
    ) -> String? {
        if foregroundShare < 0.025 { return "subject_too_small" }
        if foregroundShare > 0.92 { return "subject_fills_frame" }
        if edgeContactShare > 0.48 { return "excessive_edge_contact" }
        if instanceCount > 4 && dominantInstanceShare < 0.35 {
            return "fragmented_multi_subject"
        }
        return nil
    }
}

/// The result of lifting a subject: the image to upload, whether Vision found anything to
/// lift, and uncropped mask quality metrics when a subject was detected.
public struct LiftedImage: Sendable {
    public let image: CGImage
    public let foundSubject: Bool
    public let maskMetrics: SubjectLiftMaskQuality?

    public init(
        image: CGImage,
        foundSubject: Bool,
        maskMetrics: SubjectLiftMaskQuality? = nil
    ) {
        self.image = image
        self.foundSubject = foundSubject
        self.maskMetrics = maskMetrics
    }
}

/// Foreground-instance lifting with Vision, the same effect as pressing and holding a subject in
/// Photos, with cast shadows, openings and the edge halo cleaned up. Every instance Vision finds
/// is kept (a multi-pack is one product).
public enum SubjectLift {
    public enum Failure: Error, Sendable {
        /// The system segmentation model is not on this device and could not be downloaded.
        case modelUnavailable
    }

    /// Longer side of a cutout, and of every buffer the lift works in. The server decodes the
    /// cutout to verify transparency and rejects more than 64 MB of RGBA
    /// (`image-transparency.ts`).
    static let maximumPixelSize = 2048

    /// Target buffer size when capping a cropped subject's longer side to `maximumPixelSize`.
    static func cappedPixelSize(
        width: Int, height: Int, maximumPixelSize: Int = Self.maximumPixelSize
    ) -> (width: Int, height: Int) {
        let longerSide = max(width, height)
        guard longerSide > 0 else { return (1, 1) }
        let scale = min(1, Double(maximumPixelSize) / Double(longerSide))
        return (
            width: max(1, Int((Double(width) * scale).rounded())),
            height: max(1, Int((Double(height) * scale).rounded()))
        )
    }

    /// The subject on a transparent background, cropped to its extent. A larger source than
    /// `maximumPixelSize` gives a small subject in a wide frame its own detail.
    @concurrent
    public static func lift(_ image: CGImage) async throws -> LiftedImage {
        try await lift(image, maximumPixelSize: Self.maximumPixelSize)
    }

    @concurrent
    static func lift(_ image: CGImage, maximumPixelSize: Int) async throws -> LiftedImage {
        try Task.checkCancellation()
        let frame = try ImageEncoding.downscaled(image, maxPixelSize: maximumPixelSize)
        // The Swift request reports requestCancelled for some uniform images with an uncancelled
        // parent. This API returns the actual empty observation instead; never reinterpret an error.
        let handler = VNImageRequestHandler(cgImage: frame)
        let request = VNGenerateForegroundInstanceMaskRequest()
        try handler.perform([request])
        try Task.checkCancellation()
        guard let observation = request.results?.first,
            !observation.allInstances.isEmpty
        else {
            return LiftedImage(image: image, foundSubject: false, maskMetrics: nil)
        }
        let combined = try observation.generateScaledMaskForImage(
            forInstances: observation.allInstances, from: handler)
        let metrics = computeMaskMetrics(combined: combined, observation: observation, handler: handler)
        if metrics?.rejectionReason != nil {
            return LiftedImage(image: image, foundSubject: true, maskMetrics: metrics)
        }
        let mask = MattePlane(combined)
        guard let subject = mask.bounds(above: 0.5) else {
            return LiftedImage(image: image, foundSubject: false, maskMetrics: metrics)
        }

        // Work on the subject alone, with enough margin to learn the surface around it.
        let margin = max(subject.width, subject.height) * 0.06
        let area = subject.insetBy(dx: -margin, dy: -margin).integral
            .intersection(CGRect(x: 0, y: 0, width: mask.width, height: mask.height))
        let scaleX = Double(image.width) / Double(mask.width)
        let scaleY = Double(image.height) / Double(mask.height)
        guard
            let source = image.cropping(
                to: CGRect(
                    x: area.minX * scaleX, y: area.minY * scaleY, width: area.width * scaleX,
                    height: area.height * scaleY))
        else { throw ImageEncoding.Failure.cannotDraw }
        let (width, height) = cappedPixelSize(
            width: source.width, height: source.height, maximumPixelSize: maximumPixelSize)
        let vision = mask.cropped(
            x: Int(area.minX), y: Int(area.minY), width: Int(area.width), height: Int(area.height)
        ).scaled(width: width, height: height)
        // Vision's mask is square whatever the photo's shape, so its longer side is the coarser.
        let nativeMask = observation.instanceMask
        let maskCell =
            max(
                Double(mask.width) / Double(CVPixelBufferGetWidth(nativeMask)),
                Double(mask.height) / Double(CVPixelBufferGetHeight(nativeMask)))
            * Double(width) / area.width

        try await SubjectSegmentation.prepare()
        let opaque = try context(width: width, height: height, alpha: .noneSkipLast)
        opaque.setFillColor(gray: 1, alpha: 1)
        opaque.fill(CGRect(x: 0, y: 0, width: width, height: height))
        opaque.draw(source, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let frame = opaque.makeImage() else { throw ImageEncoding.Failure.cannotDraw }
        let masks = try await SubjectSegmentation.segment(
            source, frame: frame, vision: vision, maskCell: maskCell)
        try Task.checkCancellation()
        let matte = SubjectMatte.refine(
            pixels: pixels(of: opaque), vision: vision, item: masks.item,
            surroundings: masks.surroundings, maskCell: maskCell)
        guard let bounds = matte.bounds,
            let cutout = try cutout(matte.pixels, source: source, width: width, height: height)
                .cropping(to: bounds)
        else {
            return LiftedImage(image: image, foundSubject: false, maskMetrics: metrics)
        }
        return LiftedImage(image: cutout, foundSubject: true, maskMetrics: metrics)
    }

    static func resized(_ image: CGImage, width: Int, height: Int) throws -> CGImage {
        let context = try context(width: width, height: height, alpha: .noneSkipLast)
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let result = context.makeImage() else { throw ImageEncoding.Failure.cannotDraw }
        return result
    }

    private static func context(
        width: Int, height: Int, alpha: CGImageAlphaInfo
    ) throws -> CGContext {
        guard
            let context = CGContext(
                data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: alpha.rawValue)
        else { throw ImageEncoding.Failure.cannotDraw }
        context.interpolationQuality = .high
        return context
    }

    private static func pixels(of context: CGContext) -> [UInt8] {
        guard let data = context.data else { return [] }
        return [UInt8](UnsafeRawBufferPointer(start: data, count: context.bytesPerRow * context.height))
    }

    private static func cutout(
        _ pixels: [UInt8], source: CGImage, width: Int, height: Int
    ) throws -> CGImage {
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
            let image = CGImage(
                width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32,
                bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue),
                provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
        else { throw ImageEncoding.Failure.cannotDraw }
        switch source.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast: return image
        default: break
        }
        // A photo padded onto a transparent canvas stays transparent there.
        let context = try context(width: width, height: height, alpha: .premultipliedLast)
        let frame = CGRect(x: 0, y: 0, width: width, height: height)
        context.draw(image, in: frame)
        context.setBlendMode(.destinationIn)
        context.draw(source, in: frame)
        guard let result = context.makeImage() else { throw ImageEncoding.Failure.cannotDraw }
        return result
    }

    private static func computeMaskMetrics(
        combined: CVPixelBuffer,
        observation: VNInstanceMaskObservation,
        handler: VNImageRequestHandler
    ) -> SubjectLiftMaskQuality? {
        let combinedStats = sampleMaskBuffer(combined)
        guard combinedStats.totalSamples > 0 else { return nil }
        let foregroundShare = Double(combinedStats.foregroundSamples) / Double(combinedStats.totalSamples)
        let edgeContactShare =
            Double(combinedStats.edgeForegroundSamples) / Double(combinedStats.edgeSamples)
        let instanceCount = observation.allInstances.count
        let dominantInstanceShare: Double
        if instanceCount <= 1 {
            dominantInstanceShare = 1.0
        } else {
            var maxInstanceForeground = 0
            for index in observation.allInstances {
                guard
                    let single = try? observation.generateScaledMaskForImage(
                        forInstances: IndexSet(integer: index), from: handler)
                else { return nil }
                let stats = sampleMaskBuffer(single)
                if stats.foregroundSamples > maxInstanceForeground {
                    maxInstanceForeground = stats.foregroundSamples
                }
            }
            dominantInstanceShare =
                combinedStats.foregroundSamples > 0
                ? min(1.0, Double(maxInstanceForeground) / Double(combinedStats.foregroundSamples))
                : 0
        }
        let rejection = SubjectLiftMaskQuality.evaluateRejection(
            foregroundShare: foregroundShare,
            dominantInstanceShare: dominantInstanceShare,
            edgeContactShare: edgeContactShare,
            instanceCount: instanceCount)
        return SubjectLiftMaskQuality(
            foregroundShare: foregroundShare,
            dominantInstanceShare: dominantInstanceShare,
            edgeContactShare: edgeContactShare,
            instanceCount: instanceCount,
            rejectionReason: rejection)
    }

    private struct MaskSampleStats {
        let totalSamples: Int
        let foregroundSamples: Int
        let edgeSamples: Int
        let edgeForegroundSamples: Int
    }

    private static func sampleMaskBuffer(_ buffer: CVPixelBuffer) -> MaskSampleStats {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else {
            return MaskSampleStats(
                totalSamples: 0,
                foregroundSamples: 0,
                edgeSamples: 0,
                edgeForegroundSamples: 0)
        }
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
        let format = CVPixelBufferGetPixelFormatType(buffer)
        let step = max(1, max(width, height) / 256)

        var total = 0
        var foreground = 0
        var edge = 0
        var edgeForeground = 0

        let isFloat32 = format == kCVPixelFormatType_OneComponent32Float
        var y = 0
        while y < height {
            let isEdgeY = y == 0 || y + step >= height
            let rowPtr = base.advanced(by: y * bytesPerRow)
            var x = 0
            while x < width {
                let isEdge = isEdgeY || x == 0 || x + step >= width
                let isFg: Bool
                if isFloat32 {
                    isFg = rowPtr.assumingMemoryBound(to: Float32.self)[x] > 0.5
                } else {
                    isFg = rowPtr.assumingMemoryBound(to: UInt8.self)[x] > 127
                }
                total += 1
                if isFg { foreground += 1 }
                if isEdge {
                    edge += 1
                    if isFg { edgeForeground += 1 }
                }
                x += step
            }
            y += step
        }
        return MaskSampleStats(
            totalSamples: total,
            foregroundSamples: foreground,
            edgeSamples: edge,
            edgeForegroundSamples: edgeForeground)
    }
}
