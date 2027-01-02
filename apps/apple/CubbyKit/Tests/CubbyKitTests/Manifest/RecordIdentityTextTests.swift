import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("Record identity text")
struct RecordIdentityTextTests {
    @Test func titleDropsARepeatedQualifierPrefix() {
        #expect(
            RecordIdentityText.titleWithoutQualifier("Northwind Air round-trip", qualifier: "Northwind Air")
                == "Round-trip")
        #expect(
            RecordIdentityText.titleWithoutQualifier("Synthetic Co: refill", qualifier: "synthetic co")
                == "Refill")
        #expect(RecordIdentityText.titleWithoutQualifier("Amazon", qualifier: "Amazon") == "Amazon")
        #expect(RecordIdentityText.titleWithoutQualifier("Amazonas", qualifier: "Amazon") == "Amazonas")
        #expect(
            RecordIdentityText.titleWithoutQualifier("Pantry shelf", qualifier: "Garage") == "Pantry shelf")
        #expect(RecordIdentityText.titleWithoutQualifier("Pantry shelf", qualifier: nil) == "Pantry shelf")
    }

    @Test func qualifierIsDroppedWhenTheTitleAlreadySaysIt() {
        #expect(RecordIdentityText.distinctQualifier("Amazon", title: "Amazon") == nil)
        #expect(RecordIdentityText.distinctQualifier("Synthetic", title: "Vault · Synthetic") == nil)
        #expect(RecordIdentityText.distinctQualifier("  ", title: "Vault") == nil)
        #expect(RecordIdentityText.distinctQualifier("Garage", title: "Pantry shelf") == "Garage")
    }
}
