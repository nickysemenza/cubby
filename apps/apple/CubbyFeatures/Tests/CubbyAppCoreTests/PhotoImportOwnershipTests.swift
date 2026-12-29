import Foundation
import Testing

@testable import CubbyAppCore

@MainActor
struct PhotoImportOwnershipTests {
    @Test func claimsMissingOwnerButPreservesAnUnreadableOwner() throws {
        let directory = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let owners = PhotoImportOwners(directory: directory)
        let selection = directory.appendingPathComponent("batch.selection")
        let ownerFile = directory.appendingPathComponent("batch.owner")
        try Data().write(to: selection)

        try owners.claimUnowned(for: "first-account")
        #expect(try owners.owner(of: selection) == "first-account")

        let invalidUTF8 = Data([0xFF])
        try invalidUTF8.write(to: ownerFile)
        #expect(throws: (any Error).self) { try owners.claimUnowned(for: "another-account") }
        try owners.record("first-account", for: "valid-batch")
        #expect(throws: (any Error).self) { try owners.replace("first-account", with: "another-account") }
        #expect(try Data(contentsOf: ownerFile) == invalidUTF8)
        #expect(
            try owners.owner(of: directory.appendingPathComponent("valid-batch.json")) == "another-account")
    }
}
