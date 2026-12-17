import CubbyDesignSystem
import CubbyKit
import SwiftUI
import Testing

@testable import CubbyRecordWorkflows

/// Headless checks for the actual SwiftUI rows. No session, records or device required.
@MainActor
struct CheckOutcomeTests {
    @Test func publishedMarksUseTheScoreBarVocabulary() throws {
        for (code, state) in [("pass", ScoreSegment.State.pass), ("gap", .gap), ("excepted", .exempt)] {
            let outcome = try #require(CheckOutcome(published: code))
            #expect(outcome.symbol == state.symbol)
            #expect(outcome.label == state.label)
        }
        let skipped = try #require(CheckOutcome(published: "not_applicable"))
        #expect(skipped.symbol == .decrement)
        #expect(skipped.label == "Not applicable")
        #expect(CheckOutcome(published: "unrecognized") == nil)
    }

    @Test func narrowRowsWrapAndKeepTheirValues() throws {
        func height(_ width: CGFloat, _ size: DynamicTypeSize) throws -> Int {
            let row = CheckOutcomeRow(
                label: "Acquisition evidence recorded", outcome: .result(.pass), points: "+14.3"
            )
            .environment(\.dynamicTypeSize, size)
            .frame(width: width)
            let image = try #require(ImageRenderer(content: row).cgImage)
            #expect(image.width == Int(width))
            return image.height
        }
        let wide = try height(480, .large)
        let narrow = try height(208, .large)
        #expect(wide > 0)
        #expect(narrow > wide)
    }
}
