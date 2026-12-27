import CubbyKit
import Testing

@testable import CubbyAppCore

@Suite("Image change reloads", .timeLimit(.minutes(1)))
@MainActor
struct ImageChangeReloaderTests {
    @Test("A late screen reads every change it missed")
    func log() {
        let log = ImageChangeLog()
        for image in ["IMG-A", "IMG-B", "IMG-C"] {
            log.append(ImageChanges(status: [], pictures: [image]))
        }
        #expect(log.changes(since: 1) == ImageChanges(status: [], pictures: ["IMG-B", "IMG-C"]))
        for _ in 0..<60 { log.append(ImageChanges(status: ["IMG-D"], pictures: [])) }
        #expect(log.changes(since: 1) == ImageChanges(status: nil, pictures: nil))
    }

    @Test("An image's row follows its status; a record that shows it follows its picture")
    func rows() {
        func row(_ id: String, _ raw: JSONValue) -> [EntityRow] {
            [EntityRow(id: id, title: id, subtitle: nil, imageURL: nil, raw: raw)]
        }
        let image = row("IMG-A", .object([:]))
        let product = row("PRD-A", .object(["imageIds": .array([.string("IMG-A")])]))
        let analysed = ImageChanges(status: ["IMG-A"], pictures: [])
        let cutout = ImageChanges(status: [], pictures: ["IMG-A"])
        #expect(analysed.concerns(image) && !analysed.concerns(product))
        #expect(cutout.concerns(image) && cutout.concerns(product))
        #expect(!ImageChanges(status: ["IMG-B"], pictures: ["IMG-B"]).concerns(product))
    }

    @Test("Changes during a reread bring one more, judged afterwards")
    func singleFlight() async {
        let reloader = ImageChangeReloader()
        var held: CheckedContinuation<Void, Never>?
        var judged: [ImageChanges] = []
        var reloads = 0
        func ring(_ image: String) {
            reloader.receive(
                ImageChanges(status: [], pictures: [image]),
                concerns: { change in
                    judged.append(change)
                    return true
                },
                reload: {
                    reloads += 1
                    if reloads == 1 { await withCheckedContinuation { held = $0 } }
                })
        }
        ring("IMG-A")
        while held == nil { await Task.yield() }
        ring("IMG-B")
        ring("IMG-C")
        #expect(judged.count == 1)
        held?.resume()
        while reloads < 2 { await Task.yield() }
        #expect(judged.count == 2)
        #expect(judged.last == ImageChanges(status: [], pictures: ["IMG-B", "IMG-C"]))
    }
}
