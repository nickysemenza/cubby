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
        _ = cursor.receive(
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
        #expect(cursor.receive(greeting) == .unknown)
        #expect(cursor.revision == "r1")
    }

    @Test("A ring names its images, and other writes are ignored")
    func namedRing() throws {
        var cursor = try cursor(at: "r1")
        let images = cursor.receive(
            try frame(
                #"""
                {"type":"ring","revision":"r2","previous":"r1",
                "changes":{"imageStatus":["IMG-A"],"imagePicture":["IMG-B"]}}
                """#))
        #expect(images == ImageChanges(status: ["IMG-A"], pictures: ["IMG-B"]))
        #expect(images?.concerns("IMG-A") == true)
        #expect(images?.concerns("IMG-C") == false)
        let other = cursor.receive(
            try frame(
                #"""
                {"type":"ring","revision":"r3","previous":"r2",
                "changes":{"expense":["EXP-A"],"meal":null}}
                """#))
        #expect(other == nil)
    }

    @Test("A category without names means any image of that kind")
    func unnamedCategory() throws {
        var cursor = try cursor(at: "r1")
        let images = cursor.receive(
            try frame(
                #"""
                {"type":"ring","revision":"r2","previous":"r1",
                "changes":{"imagePicture":null}}
                """#))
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
        #expect(skipped.receive(ring) == .unknown)
        #expect(skipped.revision == "r3")

        var reconnected = try cursor(at: "r1")
        #expect(reconnected.receive(try frame(#"{"type":"greeting","revision":"r9"}"#)) == .unknown)
    }

    @Test("A reconnect that missed nothing changes nothing")
    func quietReconnect() throws {
        var cursor = try cursor(at: "r1")
        #expect(cursor.receive(try frame(#"{"type":"greeting","revision":"r1","changes":{}}"#)) == nil)
    }

    @Test("Merging keeps every name, and any image wins over names")
    func merging() {
        var changes = ImageChanges(status: ["IMG-A"], pictures: [])
        changes.merge(ImageChanges(status: ["IMG-B"], pictures: ["IMG-B"]))
        #expect(changes == ImageChanges(status: ["IMG-A", "IMG-B"], pictures: ["IMG-B"]))
        changes.merge(.unknown)
        #expect(changes == .unknown)
    }
}
