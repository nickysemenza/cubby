import CubbyAPI
import CubbyFFI
import CubbyKitCore
import Foundation

/// UniFFI bridge for perceptual photo hashing and Multi-Index Hash lookup
/// (`crates/cubby-media/src/photo_hash.rs`). Kept inside `FFI/` so `Photo/` files never
/// import `CubbyFFI` directly.
enum PhotoHashFFI {
    static func perceptualHashRGBA32(_ rgba: [UInt8]) -> UInt64? {
        CubbyFFI.perceptualHashRgba32(rgba: Data(rgba))
    }

    static func evaluateMatch(
        distance: Int, leftAspectRatio: Double?, rightAspectRatio: Double?
    ) -> PhotoMatchVerdict {
        guard distance >= 0, let clamped = UInt32(exactly: distance) else {
            return PhotoMatchVerdict(confidence: .rejected, reason: .distanceTooLarge)
        }
        let verdict = CubbyFFI.evaluatePhotoMatch(
            distance: clamped,
            leftAspectRatio: leftAspectRatio,
            rightAspectRatio: rightAspectRatio)
        return PhotoMatchVerdict(verdict)
    }

    struct Index: Sendable {
        private let inner: CubbyFFI.PhotoHashIndex

        init(entries: [ImageHashEntry]) {
            let ffiEntries = entries.map { entry in
                CubbyFFI.PhotoHashIndexEntry(
                    id: entry.id.rawValue,
                    perceptualHash: entry.perceptualHash?.value,
                    sourceHash: entry.sourceFingerprint?.hash.value,
                    sourceAspectRatio: entry.sourceFingerprint?.aspectRatio,
                    width: entry.width.map(Int64.init),
                    height: entry.height.map(Int64.init))
            }
            self.inner = CubbyFFI.PhotoHashIndex(entries: ffiEntries)
        }

        func candidates(for query: HashQuery) -> [DedupCandidate] {
            inner.candidates(query: query.ffi).compactMap(DedupCandidate.init(ffi:))
        }

        func candidatesBatch(for queries: [HashQuery]) -> [[DedupCandidate]] {
            inner.candidatesBatch(queries: queries.map(\.ffi)).map { list in
                list.compactMap(DedupCandidate.init(ffi:))
            }
        }
    }
}

private extension HashQuery {
    var ffi: CubbyFFI.PhotoHashQuery {
        CubbyFFI.PhotoHashQuery(
            perceptualHash: perceptualHash.value,
            aspectRatio: aspectRatio,
            sourceHash: sourceFingerprint?.hash.value,
            sourceAspectRatio: sourceFingerprint?.aspectRatio)
    }
}

private extension PhotoMatchVerdict {
    init(_ ffi: CubbyFFI.PhotoMatchVerdict) {
        let confidence: Confidence =
            switch ffi.confidence {
            case .strong: .strong
            case .possible: .possible
            case .rejected: .rejected
            }
        let reason: Reason =
            switch ffi.reason {
            case .exactDistance: .exactDistance
            case .aspectRatiosAgree: .aspectRatiosAgree
            case .missingAspectRatio: .missingAspectRatio
            case .aspectRatiosDiffer: .aspectRatiosDiffer
            case .distanceTooLarge: .distanceTooLarge
            }
        self.init(confidence: confidence, reason: reason)
    }
}

private extension DedupCandidate {
    init?(ffi: CubbyFFI.PhotoDedupCandidate) {
        let basis: Basis =
            switch ffi.basis {
            case .content: .content
            case .source: .source
            }
        let confidence: Confidence
        switch ffi.confidence {
        case .strong: confidence = .strong
        case .possible: confidence = .possible
        case .rejected: return nil
        }
        self.init(
            id: ImageCode(ffi.id),
            basis: basis,
            confidence: confidence,
            distance: Int(ffi.distance))
    }
}
