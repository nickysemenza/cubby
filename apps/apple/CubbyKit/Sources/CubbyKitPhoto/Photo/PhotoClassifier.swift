import CoreGraphics
import Vision

public struct PhotoClassification: Codable, Hashable, Sendable {
    public let identifier: String
    public let confidence: Double

    public init(identifier: String, confidence: Double) {
        self.identifier = identifier
        self.confidence = confidence
    }
}

/// The one scene and object classification every photo surface runs, best labels first. Callers
/// take a `PhotoVisionGate` permit themselves. It throws in the iOS simulator, and forcing the CPU
/// there returns the same wrong labels for every photo, so check matching by content on a Mac.
public enum PhotoClassifier {
    @concurrent
    public static func classify(_ image: CGImage) async throws -> [PhotoClassification] {
        var request = ClassifyImageRequest(.revision2)
        request.cropAndScaleAction = .scaleToFit
        return try await request.perform(on: image).map {
            PhotoClassification(identifier: $0.identifier, confidence: Double($0.confidence))
        }
    }
}
