import CubbyKitPhoto
import Testing

@Suite("Photo upload meter")
struct PhotoUploadMeterTests {
    private func meter(_ events: PhotoUploadEvent...) -> PhotoUploadMeter {
        events.reduce(into: PhotoUploadMeter()) { $0.apply($1) }
    }

    @Test func weighsPhotosByTheirBytesOnceEverySizeIsKnown() {
        var meter = meter(.began("big", total: 900), .sent("big", 450))
        #expect(meter.fraction(of: ["big", "small"]) == nil)
        meter.apply(.began("small", total: 100))
        #expect(meter.fraction(of: ["big", "small"]) == 0.45)
        meter.apply(.finished("small"))
        #expect(meter.fraction(of: ["big", "small"]) == 0.55)
    }

    @Test func aRetryOrLateEventNeverMovesItBack() {
        var meter = meter(.began("a", total: 100), .sent("a", 80))
        meter.apply(.sent("a", 20))
        meter.apply(.began("a", total: 100))
        #expect(meter.fraction(of: ["a"]) == 0.8)
        meter.apply(.finished("a"))
        meter.apply(.sent("a", 10))
        #expect(meter.fraction(of: ["a"]) == 1)
    }

    @Test func allBytesSentIsNotDoneUntilEveryUploadIsAccepted() {
        var meter = meter(.began("a", total: 100), .sent("a", 100))
        #expect(meter.fraction(of: ["a"]) == 0.99)
        meter.apply(.finished("a"))
        #expect(meter.fraction(of: ["a"]) == 1)
    }

    @Test func aPhotoCubbyAlreadyHasCountsAsDoneWithoutSkewingTheRest() {
        let meter = meter(.reused("known"), .began("new", total: 100), .sent("new", 50))
        #expect(meter.fraction(of: ["known", "new"]) == 0.5)
        #expect(meter.fraction(of: ["known"]) == 1)
    }
}
