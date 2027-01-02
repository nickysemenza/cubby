import CubbyAPI
import Foundation

/// Each page is safe to resend after interruption. During a first import only the final envelope
/// marks a type caught up. Once its history is imported, every envelope keeps it marked.
public enum HealthUpload {
    enum Failure: Error { case rejected }
    /// Matches `healthBatchSampleLimit`. Fewer, larger commits dominate backfill speed: each
    /// commit is a network round trip plus one server transaction.
    static let maxSamples = 2000
    /// Keeps one commit's body to a few MB however large individual details are.
    static let maxInlineBytes = 3_000_000

    static func chunks(_ text: String, limit: Int = 96000) -> [String] {
        let scalars = text.unicodeScalars
        var start = scalars.startIndex
        var size = 0
        var parts: [String] = []
        for index in scalars.indices {
            let length = scalars[index].utf8.count
            if size > 0, size + length > limit {
                parts.append(String(scalars[start..<index]))
                start = index
                size = 0
            }
            size += length
        }
        parts.append(String(scalars[start...]))
        return parts
    }

    public static func send(
        _ page: HealthBatch, historyImported: Bool, to client: CubbyClient
    ) async throws {
        try await send(
            page, historyImported: historyImported,
            stage: { try await client.stageHealthPart($0).accepted },
            commit: { try await client.ingestHealth($0).accepted })
    }

    static func send(
        _ page: HealthBatch, historyImported: Bool, stage: (HealthPart) async throws -> Bool,
        commit: (HealthBatch) async throws -> Bool
    ) async throws {
        var pending = HealthBatch(
            generation: page.generation, type: page.type, samples: [], deleted: page.deleted,
            complete: historyImported)
        var bytes = 0
        for var sample in page.samples {
            try Task.checkCancellation()
            guard let detail = sample.detail else { throw Failure.rejected }
            let size = detail.utf8.count
            if size > 96000 {
                let parts = chunks(detail)
                guard parts.count <= 8192 else { throw Failure.rejected }
                for (index, data) in parts.enumerated() {
                    try Task.checkCancellation()
                    let part = HealthPart(
                        type: page.type, uuid: sample.uuid, generation: page.generation, index: index,
                        data: data)
                    guard try await stage(part) else { throw Failure.rejected }
                }
                sample.detail = nil
                sample.parts = parts.count
            }
            let inline = sample.detail?.utf8.count ?? 0
            if bytes + inline > maxInlineBytes || pending.samples.count == maxSamples {
                guard try await commit(pending) else { throw Failure.rejected }
                pending.samples.removeAll(keepingCapacity: true)
                pending.deleted = []
                bytes = 0
            }
            pending.samples.append(sample)
            bytes += inline
        }
        try Task.checkCancellation()
        pending.complete = historyImported || page.complete
        guard try await commit(pending) else { throw Failure.rejected }
    }
}
