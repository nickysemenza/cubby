import CoreGraphics
import CoreImage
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

/// Foreground-instance lifting with Vision, the same effect as pressing and
/// holding a subject in Photos. Every instance Vision finds is kept (a multi-pack is one product).
public enum SubjectLift {
    public enum Background: Sendable, Hashable {
        /// Composited over white: the catalog look, and what JPEG needs.
        case white
        /// Alpha kept: needs PNG on the wire.
        case transparent
    }

    /// One context for every lift; creating a `CIContext` per call is the expensive part.
    private static let context = CIContext(options: [.cacheIntermediates: false])

    @concurrent
    public static func lift(_ image: CGImage, background: Background = .white, cropToSubject: Bool = true)
        async throws -> LiftedImage
    {
        try Task.checkCancellation()
        // The Swift request reports requestCancelled for some uniform images with an uncancelled
        // parent. This API returns the actual empty observation instead; never reinterpret an error.
        let handler = VNImageRequestHandler(cgImage: image)
        let request = VNGenerateForegroundInstanceMaskRequest()
        try handler.perform([request])
        try Task.checkCancellation()
        guard let observation = request.results?.first,
            !observation.allInstances.isEmpty
        else {
            return LiftedImage(image: image, foundSubject: false, maskMetrics: nil)
        }
        let metrics = computeMaskMetrics(observation: observation, handler: handler)
        try Task.checkCancellation()
        let buffer = try observation.generateMaskedImage(
            ofInstances: observation.allInstances, from: handler, croppedToInstancesExtent: cropToSubject
        )
        var lifted = CIImage(cvPixelBuffer: buffer)
        let extent = lifted.extent
        if background == .white {
            lifted = lifted.composited(over: CIImage(color: .white).cropped(to: extent))
        }
        guard let result = context.createCGImage(lifted, from: extent) else {
            return LiftedImage(image: image, foundSubject: false, maskMetrics: metrics)
        }
        return LiftedImage(image: result, foundSubject: true, maskMetrics: metrics)
    }

    private static func computeMaskMetrics(
        observation: VNInstanceMaskObservation,
        handler: VNImageRequestHandler
    ) -> SubjectLiftMaskQuality? {
        guard
            let combined = try? observation.generateScaledMaskForImage(
                forInstances: observation.allInstances, from: handler)
        else { return nil }
        let combinedStats = sampleMaskBuffer(combined)
        guard combinedStats.totalSamples > 0 else { return nil }
        let foregroundShare = Double(combinedStats.foregroundSamples) / Double(combinedStats.totalSamples)
        let edgeContactShare =
            combinedStats.edgeSamples > 0
            ? Double(combinedStats.edgeForegroundSamples) / Double(combinedStats.edgeSamples)
            : 0
        let instanceCount = observation.allInstances.count
        let dominantInstanceShare: Double
        if instanceCount <= 1 {
            dominantInstanceShare = 1.0
        } else {
            var maxInstanceForeground = 0
            for index in observation.allInstances.prefix(16) {
                if let single = try? observation.generateScaledMaskForImage(
                    forInstances: IndexSet(integer: index), from: handler)
                {
                    let stats = sampleMaskBuffer(single)
                    if stats.foregroundSamples > maxInstanceForeground {
                        maxInstanceForeground = stats.foregroundSamples
                    }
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
