import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("Health archive transport")
struct HealthUploadTests {
    private func page() -> HealthBatch {
        let instant = Date(timeIntervalSince1970: 1700000000)
        let samples = (0...40).map { index in
            HealthBatchSamplesItem(
                uuid: UUID().uuidString, start: instant, end: instant, source: "Fixture", unit: nil,
                value: nil,
                detail: String(repeating: "🫀e\u{301}", count: index == 0 ? 29000 : 12000), parts: 0)
        }
        return HealthBatch(
            generation: UUID().uuidString, type: "Example", samples: samples, deleted: [UUID().uuidString],
            complete: true)
    }

    @Test(arguments: [(false, [false, true]), (true, [true, true])])
    func preservesBytesAndCompletion(historyImported: Bool, completion: [Bool]) async throws {
        let input = page()
        var parts: [HealthPart] = []
        var batches: [HealthBatch] = []
        try await HealthUpload.send(
            input, historyImported: historyImported,
            stage: {
                parts.append($0); return true
            },
            commit: {
                batches.append($0); return true
            })
        #expect(parts.map(\.index) == [0, 1, 2])
        #expect(parts.allSatisfy { $0.data.utf8.count <= 96000 })
        #expect(parts.map(\.data).joined().utf8.elementsEqual(input.samples[0].detail?.utf8 ?? "".utf8))
        #expect(batches.map(\.complete) == completion)
        #expect(batches.flatMap(\.deleted) == input.deleted)
        #expect(batches.flatMap(\.samples).map(\.uuid) == input.samples.map(\.uuid))
        #expect(batches.first?.samples.first?.parts == 3)
        #expect(batches.first?.samples.first?.detail == nil)
    }

    @Test func stopsAtFirstUnacknowledgedPart() async {
        do {
            try await HealthUpload.send(
                page(), historyImported: false, stage: { $0.index == 0 },
                commit: { _ in
                    Issue.record("Committed a partial series")
                    return true
                })
            Issue.record("Ignored a failed stage")
        } catch HealthUpload.Failure.rejected {
        } catch { Issue.record(error) }
    }

    @Test func chunksDoesNotEmitLeadingEmptyPartWhenFirstScalarExceedsLimit() {
        #expect(HealthUpload.chunks("😀a", limit: 2) == ["😀", "a"])
    }
}
