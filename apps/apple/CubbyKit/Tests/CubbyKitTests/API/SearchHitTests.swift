import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

@Suite("SearchHit")
struct SearchHitTests {
    @Test func decodesHitsAndResolvesKinds() throws {
        let hits = try Fixtures.decode([SearchHit].self, from: "search-find.json")
        #expect(hits.count == 3)
        #expect(hits[0].key == .product)
        #expect(hits[0].imageURL?.host() == "images.example")
        #expect(hits[1].key == .location)
        #expect(hits[0].facts == ["Home › Garage › Shelf A", "2 on hand"])
        #expect(hits[1].facts == ["Home › Garage › Shelf A › Bin 1"])
        #expect(hits[1].typeHint == "box")
    }

    /// `entityKind` is a raw string on the wire, so a kind the catalog has not declared still
    /// decodes; it surfaces as `key == nil` and `SearchModel` drops it instead of failing the page.
    @Test func unknownKindIsNil() throws {
        let hits = try Fixtures.decode([SearchHit].self, from: "search-find.json")
        #expect(hits[2].entityKind == "widget")
        #expect(hits[2].key == nil)
    }
}
