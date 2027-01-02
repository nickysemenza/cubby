import CubbyAppCore
import CubbyKit
import Foundation
import Testing

@testable import CubbyPhoto

@MainActor
@Suite("Image entity detail loading", .timeLimit(.minutes(1)))
struct ImageEntityDetailLoadTests {
    @Test func cancellationErrorsDoNotSetErrorOrReportDiagnostics() async {
        let client = AppModel.preview(signedIn: true).client
        var reported = 0
        let loader = ImageEntityDetailLoader { _ in reported += 1 }

        await loader.load(client: client, loadRow: { throw CancellationError() })
        #expect(loader.error == nil)
        #expect(reported == 0)

        await loader.load(client: client, loadRow: { throw URLError(.cancelled) })
        #expect(loader.error == nil)
        #expect(reported == 0)
    }

    @Test func staleLoadErrorIsIgnoredAfterNewerLoadStarts() async {
        let client = AppModel.preview(signedIn: true).client
        let firstStarted = Gate()
        let releaseFirst = Gate()
        defer { releaseFirst.open() }

        var reported = 0
        let loader = ImageEntityDetailLoader { _ in reported += 1 }

        let first = Task {
            await loader.load(
                client: client,
                loadRow: {
                    firstStarted.signal()
                    await releaseFirst.hold()
                    throw URLError(.timedOut)
                })
        }
        await firstStarted.arrivals(1)

        // A newer load starts (and cancels cleanly) before the older timed-out load returns.
        await loader.load(client: client, loadRow: { throw CancellationError() })
        releaseFirst.open()
        await first.value

        #expect(loader.error == nil)
        #expect(reported == 0)
    }

    @Test func currentLoadFailureSetsErrorAndReportsDiagnostics() async {
        let client = AppModel.preview(signedIn: true).client
        var reported = 0
        let loader = ImageEntityDetailLoader { _ in reported += 1 }

        await loader.load(client: client, loadRow: { throw URLError(.timedOut) })

        #expect(loader.error != nil)
        #expect(reported == 1)
    }
}
