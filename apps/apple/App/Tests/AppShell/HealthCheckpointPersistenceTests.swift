#if os(iOS)
    import Foundation
    import Testing

    @testable import Cubby

    struct HealthCheckpointPersistenceTests {
        @Test func failedWriteCanBeRetriedWithSameCheckpoint() throws {
            let base = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            // A regular file at the requested directory makes the initial write fail.
            try Data().write(to: base)
            defer { try? FileManager.default.removeItem(at: base) }
            let store = HealthCheckpointStore(baseDirectory: base)
            let scope = HealthSyncScope(
                origin: "https://unit-test.invalid", loginID: "member", installationID: "test-install",
                generation: "test-generation")
            let identifier = "test-type"
            var checkpoint = HealthTypeCheckpoint()
            checkpoint.anchorData = Data([1, 2, 3])
            checkpoint.totalUploadedSampleCount = 12

            #expect(throws: (any Error).self) {
                try store.save(checkpoint, scope: scope, identifier: identifier)
            }
            #expect(store.load(scope: scope, identifier: identifier).anchorData == nil)

            try FileManager.default.removeItem(at: base)
            try store.save(checkpoint, scope: scope, identifier: identifier)
            #expect(store.load(scope: scope, identifier: identifier) == checkpoint)
        }
    }
#endif
