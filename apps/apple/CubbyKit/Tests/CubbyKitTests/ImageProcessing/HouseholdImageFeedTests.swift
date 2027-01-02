import CubbyKitCore
import Foundation
import Testing

@testable import CubbyKitPhoto

@Suite("Household image changes")
struct HouseholdImageFeedTests {
    private func frame(_ json: String) throws -> HouseholdFrame {
        try HouseholdFrame(.string(json))
    }

    private func cursor(at revision: String) throws -> HouseholdImageCursor {
        var cursor = HouseholdImageCursor()
        _ = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"greeting","topic":"household.changed","revision":"\#(revision)"}
                """#))
        return cursor
    }

    @Test("The first greeting follows screens that loaded before anyone was listening")
    func firstGreeting() throws {
        var cursor = HouseholdImageCursor()
        let greeting = try frame(#"{"type":"greeting","topic":"household.changed","revision":"r1"}"#)
        #expect(cursor.receiveHousehold(greeting).images == .unknown)
        #expect(cursor.revision == "r1")
    }

    @Test("A ring names its images, and other writes are ignored")
    func namedRing() throws {
        var cursor = try cursor(at: "r1")
        let images = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r2","previous":"r1",
                "changes":{"imageStatus":["IMG-A"],"imagePicture":["IMG-B"]}}
                """#)
        ).images
        #expect(images == ImageChanges(status: ["IMG-A"], pictures: ["IMG-B"]))
        #expect(images?.concerns("IMG-A") == true)
        #expect(images?.concerns("IMG-C") == false)
        let other = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r3","previous":"r2",
                "changes":{"expense":["EXP-A"],"meal":null}}
                """#)
        ).images
        #expect(other == nil)
    }

    @Test("A category without names means any image of that kind")
    func unnamedCategory() throws {
        var cursor = try cursor(at: "r1")
        let images = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r2","previous":"r1",
                "changes":{"imagePicture":null}}
                """#)
        ).images
        #expect(images == ImageChanges(status: [], pictures: nil))
    }

    @Test("A skipped ring or an unexplained reconnect means any image")
    func gaps() throws {
        var skipped = try cursor(at: "r1")
        let ring = try frame(
            #"""
            {"type":"ring","revision":"r3","previous":"r2",
            "changes":{"expense":["EXP-A"]}}
            """#)
        #expect(skipped.receiveHousehold(ring).images == .unknown)
        #expect(skipped.revision == "r3")

        var reconnected = try cursor(at: "r1")
        #expect(
            reconnected.receiveHousehold(try frame(#"{"type":"greeting","revision":"r9"}"#)).images
                == .unknown)
    }

    @Test("A reconnect that missed nothing changes nothing")
    func quietReconnect() throws {
        var cursor = try cursor(at: "r1")
        #expect(
            cursor.receiveHousehold(try frame(#"{"type":"greeting","revision":"r1","changes":{}}"#)).images
                == nil)
    }

    @Test("Merging keeps every name, and any image wins over names")
    func merging() {
        var changes = ImageChanges(status: ["IMG-A"], pictures: [])
        changes.merge(ImageChanges(status: ["IMG-B"], pictures: ["IMG-B"]))
        #expect(changes == ImageChanges(status: ["IMG-A", "IMG-B"], pictures: ["IMG-B"]))
        changes.merge(.unknown)
        #expect(changes == .unknown)
    }

    @Test("First greeting sets revision baseline without invalidating entity screens")
    func firstGreetingLeavesEntitiesAlone() throws {
        var cursor = HouseholdImageCursor()
        let greeting = try frame(#"{"type":"greeting","topic":"household.changed","revision":"r1"}"#)
        let result = cursor.receiveHousehold(greeting, isInitialAttempt: true)
        #expect(result.images == .unknown)
        #expect(result.entities == nil)
        #expect(cursor.revision == "r1")
    }

    @Test("A retried first greeting before any baseline invalidates entity screens to close outage gaps")
    func retriedFirstGreetingInvalidatesEntities() throws {
        var cursor = HouseholdImageCursor()
        let greeting = try frame(#"{"type":"greeting","topic":"household.changed","revision":"r1"}"#)
        let result = cursor.receiveHousehold(greeting, isInitialAttempt: false)
        #expect(result.images == .unknown)
        #expect(result.entities == .unknown)
        #expect(cursor.revision == "r1")
    }

    @Test("Named entity rings deliver exact affected entity keys and distinguish image-only work")
    func namedEntityRings() throws {
        var cursor = try cursor(at: "r1")
        let entityRing = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r2","previous":"r1",
                "changes":{"expense":["EXP-A"],"meal":null,"imagePicture":["IMG-B"]}}
                """#))
        #expect(entityRing.images == ImageChanges(status: [], pictures: ["IMG-B"]))
        #expect(entityRing.entities?.affectedKeys == [.expense, .meal])
        #expect(entityRing.entities?.isImageProcessingOnly == false)

        let imageJobRing = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r3","previous":"r2",
                "changes":{"imageJob":["JOB-1"],"imageStatus":["IMG-A"]}}
                """#))
        #expect(imageJobRing.images == ImageChanges(status: ["IMG-A"], pictures: []))
        #expect(imageJobRing.entities?.affectedKeys == [.imageJob])
        #expect(imageJobRing.entities?.isImageProcessingOnly == true)

        let imageOnlyRing = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r4","previous":"r3",
                "changes":{"imageStatus":["IMG-A"]}}
                """#))
        #expect(imageOnlyRing.images == ImageChanges(status: ["IMG-A"], pictures: []))
        #expect(imageOnlyRing.entities == nil)
    }

    @Test("Skipped rings and reconnect gaps invalidate all entity keys; quiet reconnect does nothing")
    func entityGapsAndQuietReconnect() throws {
        var quiet = try cursor(at: "r1")
        let quietResult = quiet.receiveHousehold(
            try frame(#"{"type":"greeting","revision":"r1","changes":{}}"#))
        #expect(quietResult.images == nil)
        #expect(quietResult.entities == nil)

        var oneMissed = try cursor(at: "r1")
        let oneMissedResult = oneMissed.receiveHousehold(
            try frame(#"{"type":"greeting","revision":"r2","changes":{"product":["PRD-1"]}}"#))
        #expect(oneMissedResult.images == nil)
        #expect(oneMissedResult.entities?.affectedKeys == [.product])

        var unknownGap = try cursor(at: "r1")
        let gapResult = unknownGap.receiveHousehold(
            try frame(#"{"type":"greeting","revision":"r9"}"#))
        #expect(gapResult.images == .unknown)
        #expect(gapResult.entities == .unknown)
        #expect(gapResult.entities?.affectedKeys == Set(EntityKey.allCases))
    }

    @Test("Search-only household.changed rings preserve catalogSearchChanged even with zero EntityKeys")
    func searchOnlyRingPreservesCatalogWake() throws {
        var cursor = try cursor(at: "r1")
        let searchOnly = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r2","previous":"r1",
                "changes":{"search":null}}
                """#))
        #expect(searchOnly.images == nil)
        let entities = try #require(searchOnly.entities)
        #expect(entities.affectedKeys.isEmpty)
        #expect(entities.isImageProcessingOnly == false)
        #expect(entities.catalogSearchChanged == true)

        let projectionBundle = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r3","previous":"r2",
                "changes":{"search":null,"relatedData":null,"problems":null}}
                """#))
        #expect(projectionBundle.entities?.affectedKeys.isEmpty == true)
        #expect(projectionBundle.entities?.catalogSearchChanged == true)

        let nonSearchAuxOnly = cursor.receiveHousehold(
            try frame(
                #"""
                {"type":"ring","revision":"r4","previous":"r3",
                "changes":{"relatedData":null,"problems":null}}
                """#))
        #expect(nonSearchAuxOnly.entities == nil)
    }
}
