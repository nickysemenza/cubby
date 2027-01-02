import CubbyTestSupport
import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

@Suite("Message intake filter")
struct MessageIntakeFilterTests {
    let filter = MessageIntakeFilter()

    private struct PrivacyVectors: Decodable {
        struct Case: Decodable {
            let text: String
            let blocked: Bool
        }
        let cases: [Case]
    }

    @Test func sharedPrivacyVectors() throws {
        let vectors = try GoldenVectors.decode(PrivacyVectors.self, named: "message-privacy")
        #expect(!vectors.cases.isEmpty)
        for vector in vectors.cases {
            let expected: MessageIntakeFilter.Decision =
                vector.blocked ? .drop(.verificationCode) : .forward(domain: "shipment")
            #expect(filter.evaluate(sender: "12345", content: vector.text) == expected, "\(vector.text)")
        }
    }

    @Test func lockerAndPickupCodesStillForward() {
        #expect(
            filter.evaluate(
                sender: "12345",
                content: "Your Amazon package is in locker 14. Pickup code 4821.")
                == .forward(domain: "shipment"))
        #expect(
            !MessageIntakeFilter.isVerificationCode("Use access code 7712 at the gate. Package delivered."))
    }

    @Test func contactNamesAndPhoneNumbersNeedAStructuredCue() {
        let casual = "Your package came today, I left it by the door"
        #expect(filter.evaluate(sender: "Synthetic Friend", content: casual) == .drop(.personalSender))
        #expect(filter.evaluate(sender: "Mom", content: casual) == .drop(.personalSender))
        #expect(filter.evaluate(sender: "+15555550100", content: casual) == .drop(.personalSender))
        #expect(
            filter.evaluate(
                sender: "Synthetic Friend",
                content: "Tracking 1Z999AA10123456784 shows delivered")
                == .forward(domain: "shipment"))
        #expect(
            filter.evaluate(
                sender: "+15555550100",
                content: "UPS: Your package will arrive today between 2pm-6pm")
                == .forward(domain: "shipment"))
    }

    @Test func shortcodesAndBusinessAgentsAreAutomated() {
        let text = "FedEx: Your package was delivered at 2:14 PM."
        #expect(filter.evaluate(sender: "463339", content: text) == .forward(domain: "shipment"))
        #expect(
            filter.evaluate(sender: "synthetic-carrier@rbm.goog", content: text)
                == .forward(domain: "shipment"))
        #expect(filter.evaluate(sender: "urn:biz:synthetic", content: text) == .forward(domain: "shipment"))
        #expect(filter.evaluate(sender: "463339", content: "Lunch at noon?") == .drop(.noCue))
    }

    @Test func toastReceiptLinksAreReceipts() {
        #expect(
            filter.evaluate(
                sender: "Synthetic Friend",
                content: "Thanks for dining! https://www.toasttab.com/receipts/synthetic-token-1")
                == .forward(domain: "receipt"))
    }

    @Test func serverRulesAddCuesButCannotRelaxTheDenyList() {
        let text = "Acme Courier: your box arrives Tuesday"
        #expect(filter.evaluate(sender: "22000", content: text) == .drop(.noCue))

        var rules = MessageIntakeFilter.Rules.defaults
        rules.version = 2
        rules.cues.append(
            .init(domain: "shipment", label: "Synthetic carrier", pattern: #"\bAcme Courier\b"#))
        rules.cues.append(.init(domain: "shipment", label: "Broken", pattern: "("))
        let updated = MessageIntakeFilter(rules: rules)
        #expect(updated.evaluate(sender: "22000", content: text) == .forward(domain: "shipment"))
        #expect(
            updated.evaluate(sender: "22000", content: "Acme Courier verification code: 5512")
                == .drop(.verificationCode))
    }

    @Test func rulesRoundTripThroughTheCache() throws {
        let defaults = try #require(UserDefaults(suiteName: "MessageIntakeFilterTests.\(UUID().uuidString)"))
        #expect(MessageIntakeRulesStore.load(from: defaults) == .defaults)
        var rules = MessageIntakeFilter.Rules.defaults
        rules.version = 7
        MessageIntakeRulesStore.save(rules, to: defaults)
        #expect(MessageIntakeRulesStore.load(from: defaults).version == 7)
    }
}

@Suite("Pending message intake store")
struct PendingMessageIntakeStoreTests {
    private func store() -> PendingMessageIntakeStore {
        PendingMessageIntakeStore(
            fileURL: FileManager.default.temporaryDirectory
                .appendingPathComponent("pending-message-intake-\(UUID().uuidString).json"))
    }

    private func item(_ content: String, at date: Date) -> PendingMessageIntake {
        PendingMessageIntake(sender: "12345", content: content, receivedAt: date, enqueuedAt: date)
    }

    private func status(_ code: Int) -> CubbyAPIError {
        CubbyAPIError(status: code, operationID: "imports.ingestMessage", detail: nil)
    }

    @Test func flushSendsInOrderAndStopsAtTheFirstTransientFailure() async throws {
        let store = store()
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        try await store.enqueue(item("first", at: now))
        try await store.enqueue(item("second", at: now.addingTimeInterval(1)))
        try await store.enqueue(item("third", at: now.addingTimeInterval(2)))

        let sent = Sent()
        let result = try await store.flush(now: now.addingTimeInterval(60)) { pending in
            if pending.content == "second" { throw URLError(.notConnectedToInternet) }
            await sent.append(pending.content)
        }
        #expect(await sent.values == ["first"])
        #expect(result == .init(delivered: 1, dropped: 0, remaining: 2))

        let retry = try await store.flush(now: now.addingTimeInterval(120)) { _ in }
        #expect(retry == .init(delivered: 2, dropped: 0, remaining: 0))
    }

    @Test func clientErrorsAndExpiredTextsAreDropped() async throws {
        let store = store()
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        try await store.enqueue(item("stale", at: now))
        try await store.enqueue(item("bad request", at: now.addingTimeInterval(7 * 24 * 60 * 60 - 10)))
        try await store.enqueue(item("signed out", at: now.addingTimeInterval(7 * 24 * 60 * 60 - 5)))

        let attempted = Sent()
        let result = try await store.flush(now: now.addingTimeInterval(7 * 24 * 60 * 60 + 1)) { pending in
            await attempted.append(pending.content)
            throw pending.content == "bad request" ? status(400) : status(401)
        }
        #expect(await attempted.values == ["bad request", "signed out"])
        #expect(result == .init(delivered: 0, dropped: 3, remaining: 0))
        #expect(PendingMessageIntakeStore.disposition(for: status(503)) == .retryLater)
        #expect(PendingMessageIntakeStore.disposition(for: status(429)) == .retryLater)
        #expect(PendingMessageIntakeStore.disposition(for: status(401)) == .drop)
    }

    @Test func overlappingFlushDoesNotSendTwice() async throws {
        let store = store()
        try await store.enqueue(item("one", at: .now))
        let gate = Gate()
        let sent = Sent()
        let first = Task {
            try await store.flush { pending in
                await sent.append(pending.content)
                try await gate.pass()
            }
        }
        await gate.arrivals(1)
        do {
            _ = try await store.flush { pending in await sent.append(pending.content) }
            Issue.record("Expected concurrent flush to be rejected")
        } catch PendingMessageIntakeStore.StoreError.flushInProgress {} catch {
            Issue.record("Unexpected error: \(error)")
        }
        gate.open()
        let result = try await first.value
        #expect(result.delivered == 1)
        #expect(await sent.values == ["one"])
    }

    @Test func corruptJournalIsNeverOverwrittenByEnqueue() async throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("pending-message-intake-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: url) }
        let original = Data("{broken".utf8)
        try original.write(to: url)
        let store = PendingMessageIntakeStore(fileURL: url)
        do {
            try await store.enqueue(item("new", at: .now))
            Issue.record("Expected corrupt journal to reject enqueue")
        } catch is DecodingError {
        } catch {
            Issue.record("Expected DecodingError for corrupt journal, got \(error)")
        }
        #expect(try Data(contentsOf: url) == original)
    }

    @Test func enqueueKeepsTheNewestFiftyAcrossReloads() async throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("pending-message-intake-\(UUID().uuidString).json")
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let first = PendingMessageIntakeStore(fileURL: url)
        for index in 0..<55 {
            try await first.enqueue(item("text \(index)", at: now.addingTimeInterval(Double(index))))
        }
        let reloaded = try await PendingMessageIntakeStore(fileURL: url).pending(now: now)
        #expect(reloaded.count == PendingMessageIntakeStore.capacity)
        #expect(reloaded.first?.content == "text 5")
        #expect(reloaded.last?.content == "text 54")
        let values = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
        #expect(values.isExcludedFromBackup == true)
    }
}

private actor Sent {
    var values: [String] = []
    func append(_ value: String) { values.append(value) }
}
