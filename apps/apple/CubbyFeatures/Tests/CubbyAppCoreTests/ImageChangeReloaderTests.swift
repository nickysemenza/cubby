import CubbyKit
import CubbyTestSupport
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
        #expect(analysed.concerns(image, of: .image) && !analysed.concerns(product, of: .product))
        #expect(cutout.concerns(image, of: .image) && cutout.concerns(product, of: .product))
        #expect(!ImageChanges(status: ["IMG-B"], pictures: ["IMG-B"]).concerns(product, of: .product))
        // Not knowing which images changed still leaves records without one alone.
        let unknown = ImageChanges(status: nil, pictures: nil)
        #expect(unknown.concerns(product, of: .product))
        #expect(!unknown.concerns(row("EXP-A", .object([:])), of: .expense))
        #expect(!ImageChanges(status: nil, pictures: []).concerns(product, of: .product))

        // Filtered Images lists reread on any image change, even when currently empty.
        #expect(analysed.rowChange(for: .image, filtered: true).matches([]))
        #expect(!analysed.rowChange(for: .image, filtered: false).matches([]))
        #expect(analysed.rowChange(for: .image, filtered: false).matches(image))
        #expect(!analysed.rowChange(for: .product, filtered: true).matches([]))
        #expect(!analysed.rowChange(for: .product, filtered: false).matches(product))
        #expect(cutout.rowChange(for: .product, filtered: false).matches(product))
    }

    @Test("A change that arrives after the screen moved on rereads what it shows now")
    func latestScreen() async throws {
        let reloader = ImageChangeReloader()
        let first = Gate()
        let second = Gate()
        defer { first.open() }
        var reread: [String] = []
        let change = ImageChanges(status: nil, pictures: nil)
        reloader.receive(change, concerns: { _ in true }) {
            reread.append("first")
            try? await first.pass()
        }
        await first.arrivals()
        try #require(first.arrived == 1)
        reloader.receive(change, concerns: { _ in true }) {
            reread.append("second")
            second.signal()
        }
        first.open()
        await second.arrivals()
        #expect(reread == ["first", "second"])
    }

    @Test("Changes during a reread bring one more, judged afterwards")
    func singleFlight() async throws {
        let reloader = ImageChangeReloader()
        let first = Gate()
        let second = Gate()
        defer { first.open() }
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
                    if reloads == 1 {
                        try? await first.pass()
                    } else {
                        second.signal()
                    }
                })
        }
        ring("IMG-A")
        await first.arrivals()
        try #require(first.arrived == 1)
        ring("IMG-B")
        ring("IMG-C")
        #expect(judged.count == 1)
        first.open()
        await second.arrivals()
        #expect(judged.count == 2)
        #expect(judged.last == ImageChanges(status: [], pictures: ["IMG-B", "IMG-C"]))
    }

    @Test("Remote household.changed entity invalidations bump only affected entity revisions")
    func remoteEntityChangesBumpAffectedRevisions() {
        let model = AppModel.preview(signedIn: true)
        let beforeProducts = model.entityRevision(of: [.product])
        let beforeExpenses = model.entityRevision(of: [.expense])
        let beforeMutation = model.entityMutationRevision

        model.recordRemoteEntityChanges(HouseholdEntityChanges(entities: [:]))
        #expect(model.entityMutationRevision == beforeMutation)

        model.recordRemoteEntityChanges(
            HouseholdEntityChanges(entities: [.product: ["PRD-1"]]))
        #expect(model.entityRevision(of: [.product]) == beforeProducts + 1)
        #expect(model.entityRevision(of: [.expense]) == beforeExpenses)
        #expect(model.entityMutationRevision == beforeMutation + 1)

        model.recordRemoteEntityChanges(.unknown)
        #expect(model.entityRevision(of: [.product]) == beforeProducts + 2)
        #expect(model.entityRevision(of: [.expense]) == beforeExpenses + 1)
        #expect(model.entityMutationRevision == beforeMutation + 2)
    }
}
