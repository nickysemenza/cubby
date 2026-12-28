#if os(iOS)
    import Testing

    @testable import CubbyRecordLists

    @Suite("Wardrobe browsing and garment markers")
    struct WardrobeStateTests {
        @Test func correctionKeepsVisibleGarmentOrMovesToItsNextMatch() {
            let before = ["first", "corrected", "next", "last"]

            #expect(
                WardrobeBrowserModel.replacementAnchor("corrected", before: before, after: before)
                    == "corrected")
            #expect(
                WardrobeBrowserModel.replacementAnchor(
                    "corrected", before: before, after: ["first", "next", "last"])
                    == "next")
            #expect(
                WardrobeBrowserModel.replacementAnchor("corrected", before: before, after: ["first"])
                    == "first")
            #expect(WardrobeBrowserModel.replacementAnchor("corrected", before: before, after: []) == nil)
        }

        @Test func clearingFiltersRetainsSearchAndOwnerScope() {
            var query = WardrobeQuery(
                scope: .household, text: "linen", maker: "@unknown", color: "Blue", type: "Shirt",
                action: .tailoring, includeNearbyColors: true)

            query.clearFilters()

            #expect(query == WardrobeQuery(scope: .household, text: "linen"))
        }

        @Test func markerOverlapReflectsHowManyPhysicalPiecesCanCarryBothMarkers() {
            var markers = WardrobeMarkerSelection(tailoring: 3, discard: 2, both: 0)
            #expect(markers.overlapRange(stock: 4) == 1...2)
            #expect(!markers.isValid(stock: 4))

            markers.constrainOverlap(stock: 4)
            #expect(markers.both == 1)
            #expect(markers.isValid(stock: 4))

            markers.discard = 0
            markers.constrainOverlap(stock: 4)
            #expect(markers.both == 0)
            #expect(markers.isValid(stock: 4))
            #expect(!markers.isValid(stock: 2))
        }
    }
#endif
