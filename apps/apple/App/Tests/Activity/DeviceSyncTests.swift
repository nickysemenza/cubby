#if os(iOS)
    import CubbyAppServices
    import Foundation
    import Testing

    @testable import Cubby

    @MainActor
    @Suite("Device sync")
    struct DeviceSyncTests {
        private func job(
            _ id: String, progress: Double? = nil, detail: String? = nil, userInitiated: Bool = false,
            startedAt: Date = .now
        ) -> BackgroundActivity {
            BackgroundActivity(
                id: id, kind: .libraryScan, title: id, phase: .running, progress: progress, detail: detail,
                startedAt: startedAt, link: .localActivity(id), isUserInitiated: userInitiated,
                isCancellable: false)
        }

        /// iOS ends a task whose completed units go backwards or stand still.
        @Test func completedUnitsNeverDropAsJobsJoinRestartAndFinish() {
            let unit = DeviceSyncProgress.unitsPerJob
            var sync = DeviceSyncProgress()
            sync.record([job("scan", progress: 0.4)])
            #expect(sync.completed == unit * 4 / 10)
            #expect(sync.total == unit)
            sync.record([job("scan", progress: 0.1), job("health", progress: 0.5)])
            #expect(sync.completed == unit * 9 / 10)
            #expect(sync.total == 2 * unit)
            sync.record([job("health", progress: 0.5)])
            #expect(sync.completed == unit * 3 / 2)
            sync.record([job("scan", progress: 0.2), job("health", progress: 0.5)])
            #expect(sync.completed == unit * 17 / 10)
            #expect(sync.total == 3 * unit)
            sync.record([])
            #expect(sync.completed == sync.total)
        }

        @Test func workWithNoKnownTotalAdvancesOnlyWhenItReportsSomething() {
            var sync = DeviceSyncProgress()
            sync.record([job("images", detail: "1 running · 0 done")])
            sync.record([job("images", detail: "1 running · 0 done")])
            #expect(sync.completed == 0)
            sync.record([job("images", detail: "1 running · 1 done")])
            let first = sync.completed
            #expect(first > 0)
            for done in 2..<500 { sync.record([job("images", detail: "1 running · \(done) done")]) }
            #expect(sync.completed > first)
            #expect(sync.completed < sync.total)
        }

        @Test func automaticWorkWaitsAndMemberWorkDoesNot() {
            let start = Date(timeIntervalSinceReferenceDate: 0)
            #expect(DeviceSyncCoordinator.startDate(for: []) == nil)
            let scan = job("scan", startedAt: start)
            #expect(DeviceSyncCoordinator.startDate(for: [scan]) == start.addingTimeInterval(10))
            let health = job("health", userInitiated: true, startedAt: start.addingTimeInterval(1))
            #expect(
                DeviceSyncCoordinator.startDate(for: [scan, health]) == start.addingTimeInterval(1))
        }
    }
#endif
