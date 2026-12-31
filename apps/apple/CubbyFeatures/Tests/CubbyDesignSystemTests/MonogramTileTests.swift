import Foundation
import Testing

@testable import CubbyDesignSystem

@Suite("Monogram letters")
struct MonogramTileTests {
    @Test(arguments: [
        ("Olive oil", "OO"),
        ("   ", "·"),
        ("", "·"),
        ("3M tape", "3T"),
        ("co-op", "CO"),
        ("東京 タワー", "東タ"),
        ("Flour", "F"),
        ("Job #3", "J3"),
        ("  leading space", "LS"),
        ("— Dash first word", "DF"),
    ])
    func letters(title: String, expected: String) {
        #expect(MonogramTile.letters(title) == expected)
    }
}
