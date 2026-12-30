import CubbyAPI
import CubbyKitCore
import Foundation

extension PhotoLocalAnalysis {
    /// Reconstructs the analysis from the wire payload the server persisted at import time
    /// (`image.analysis`), so the R2 image detail's "server (at import)" Diagnostics column can be
    /// built by the same `PhotoDiagnostics.report` the device's own fresh run uses — one report
    /// shape either side of the wire, not a bespoke comparison renderer.
    public init?(payload: ImageAnalysisOutputValue) {
        guard let data = Data(base64Encoded: payload.featurePrint.data),
            let source = PhotoAnalysisProvenance.Source(rawValue: payload.provenance.source.rawValue)
        else { return nil }
        self.init(
            id: payload.sha256,
            analysisVersion: payload.analysisVersion,
            analyzedAt: payload.analyzedAt,
            sha256: payload.sha256,
            capturedAt: payload.capturedAt,
            contentType: payload.contentType,
            width: payload.width,
            height: payload.height,
            classifications: payload.classifications.map {
                PhotoClassification(identifier: $0.identifier, confidence: $0.confidence)
            },
            recognizedText: payload.recognizedText.map {
                PhotoRecognizedText(text: $0.text, confidence: $0.confidence)
            },
            featurePrint: PhotoFeaturePrint(
                revision: payload.featurePrint.revision,
                data: data),
            provenance: PhotoAnalysisProvenance(
                source: source,
                localIdentifier: payload.provenance.localIdentifier,
                filename: payload.provenance.filename))
    }
}

extension ImageAnalysisOutputValue {
    /// The wire payload for `recordImageAnalysis`, built from a device-run `PhotoLocalAnalysis` —
    /// the inverse of `PhotoLocalAnalysis.init(payload:)` above. Shared by
    /// `PhotoImportRunUploader`'s post-finalize analysis phase and (via that same shape) the
    /// Diagnostics backfill path, so the two never drift into slightly different field mappings.
    public init(_ analysis: PhotoLocalAnalysis) {
        self.init(
            analysisVersion: analysis.analysisVersion, analyzedAt: analysis.analyzedAt,
            sha256: analysis.sha256, capturedAt: analysis.capturedAt,
            contentType: analysis.contentType, width: analysis.width, height: analysis.height,
            classifications: analysis.classifications.map {
                .init(identifier: $0.identifier, confidence: $0.confidence)
            },
            recognizedText: analysis.recognizedText.map {
                .init(text: $0.text, confidence: $0.confidence)
            },
            featurePrint: .init(
                revision: analysis.featurePrint.revision,
                data: analysis.featurePrint.data.base64EncodedString()),
            provenance: .init(
                source: .init(rawValue: analysis.provenance.source.rawValue),
                localIdentifier: analysis.provenance.localIdentifier,
                filename: analysis.provenance.filename))
    }
}
