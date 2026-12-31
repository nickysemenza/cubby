import Foundation
import Testing

@testable import CubbyDesignSystem

@Suite("Person avatar golden vectors")
struct PeopleMarkTests {
    private struct GoldenVector: Decodable {
        struct ToneCase: Decodable {
            let id: String
            let toneIndex: Int
        }
        struct InitialsCase: Decodable {
            let name: String
            let initials: String
        }
        let toneCount: Int
        let tones: [ToneCase]
        let initials: [InitialsCase]
    }

    private static func loadVectors(filePath: StaticString = #filePath) throws -> GoldenVector {
        // #filePath: .../apps/apple/CubbyFeatures/Tests/CubbyDesignSystemTests/PeopleMarkTests.swift
        let repoRoot = URL(fileURLWithPath: "\(filePath)")
            .deletingLastPathComponent()  // CubbyDesignSystemTests
            .deletingLastPathComponent()  // Tests
            .deletingLastPathComponent()  // CubbyFeatures
            .deletingLastPathComponent()  // apple
            .deletingLastPathComponent()  // apps
            .deletingLastPathComponent()  // repo root
        let url = repoRoot.appending(path: "packages/schemas/golden-vectors/person-avatar-tone.json")
        return try JSONDecoder().decode(GoldenVector.self, from: Data(contentsOf: url))
    }

    @Test func toneIndexMatchesGoldenVector() throws {
        let vector = try Self.loadVectors()
        #expect(CubbyTokens.categoryRamp.count == vector.toneCount)
        for item in vector.tones {
            #expect(
                PeopleMark.toneIndex(for: item.id) == item.toneIndex,
                "Expected toneIndex(\(item.id)) == \(item.toneIndex)")
        }
    }

    @Test func initialsMatchGoldenVector() throws {
        let vector = try Self.loadVectors()
        for item in vector.initials {
            #expect(
                PeopleMark.initials(for: item.name) == item.initials,
                "Expected initials(\(item.name)) == \(item.initials)")
        }
    }

    @Test func bareTransferTitleCarriesNoStableID() {
        let people = PeopleMark.inTransferTitle("Avery Lane → Blake Moss")
        #expect(people.count == 2)
        #expect(people.allSatisfy { $0.id == nil })
        let same = PeopleMark.inTransferTitle("Avery Lane → Avery Lane")
        #expect(same.count == 1)
    }
}
