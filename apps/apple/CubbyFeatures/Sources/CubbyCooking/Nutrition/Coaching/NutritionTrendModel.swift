import CubbyAppCore
import CubbyKit
import Foundation
import Observation

/// Observable state for `NutritionTrendView` and its coaching drilldowns.
/// Strictly segregates member state across member switches and account/host changes.
@MainActor
@Observable
package final class NutritionTrendModel {
    package private(set) var state: TodaySectionState<CoachingOverviewOut> = .loading
    package private(set) var isLoading = false
    package private(set) var refreshError: String?
    package private(set) var members: [LedgerPartyRefOut] = []
    package private(set) var healthStatus: HealthStatus?
    package private(set) var programHistory: [CoachingProgramOut] = []
    package private(set) var checkInsHistory: [CoachingCheckInOut] = []
    package var isRecomputing: Bool { recomputeID != nil }
    package private(set) var recomputeNotice: String?
    package private(set) var recomputeError: String?

    package var selectedMemberId: String?
    package var range: CoachingRange = .days30

    private var client: CubbyClient
    private var generation = 0
    private var request: Task<Void, Never>?
    private var recomputeID: UUID?

    package init(client: CubbyClient, initialMemberId: String? = nil) {
        self.client = client
        self.selectedMemberId = initialMemberId
    }

    package var loadedOverview: CoachingOverviewOut? {
        if case .loaded(let value) = state { return value }
        return nil
    }

    /// Discards all cached coaching data on host change, sign-out, or account switch.
    package func resetForAccountChange(client: CubbyClient) {
        request?.cancel()
        request = nil
        generation += 1
        self.client = client
        selectedMemberId = nil
        members = []
        healthStatus = nil
        programHistory = []
        checkInsHistory = []
        state = .loading
        isLoading = false
        refreshError = nil
        recomputeID = nil
        recomputeNotice = nil
        recomputeError = nil
    }

    package func selectMember(_ memberId: String?) async {
        guard selectedMemberId != memberId else { return }
        request?.cancel()
        request = nil
        generation += 1
        selectedMemberId = memberId
        // Never display the previous member's health or coaching figures while switching.
        state = .loading
        healthStatus = nil
        programHistory = []
        checkInsHistory = []
        refreshError = nil
        recomputeID = nil
        recomputeNotice = nil
        recomputeError = nil
        await refresh()
    }

    package func selectRange(_ newRange: CoachingRange) async {
        guard range != newRange else { return }
        range = newRange
        await refresh()
    }

    package func refresh() async {
        request?.cancel()
        generation += 1
        let activeGeneration = generation
        isLoading = true
        refreshError = nil
        let retained = loadedOverview
        let memberId = selectedMemberId
        let rangeDays = range.rawValue
        let activeClient = client

        let task = Task { [weak self] in
            do {
                async let overviewTask = activeClient.coachingOverview(
                    GetCoachingOverviewInput(memberId: memberId, rangeDays: rangeDays)
                )
                async let healthTask: HealthStatus? = try? activeClient.healthStatus(
                    HealthScope(member: memberId)
                )
                let (overview, health) = try await (overviewTask, healthTask)
                try Task.checkCancellation()
                guard let self, activeGeneration == self.generation else { return }
                self.state = .loaded(overview)
                self.healthStatus = health
                if let health, !health.members.isEmpty {
                    self.members = health.members
                }
                if self.selectedMemberId == nil {
                    self.selectedMemberId = overview.member.id
                }
                self.checkInsHistory = overview.recentCheckIns
            } catch is CancellationError {
                // Superseded by a newer refresh or member switch.
            } catch {
                guard let self, activeGeneration == self.generation else { return }
                let message = error.userMessage
                if let retained, retained.member.id == memberId || memberId == nil {
                    self.state = .loaded(retained)
                    self.refreshError = message
                } else {
                    self.state = .failed(message)
                }
            }
        }
        request = task
        await task.value
        guard activeGeneration == generation else { return }
        request = nil
        isLoading = false
    }

    package func loadProgramHistory() async {
        let memberId = selectedMemberId ?? loadedOverview?.member.id
        let activeGeneration = generation
        let activeClient = client
        do {
            let result = try await activeClient.coachingProgram(
                GetCoachingProgramInput(memberId: memberId, includeHistory: true)
            )
            guard activeGeneration == generation, !Task.isCancelled else { return }
            programHistory = result.history
        } catch {
            // Version history is supplementary; leave existing rows intact on transient errors.
        }
    }

    package func loadCheckInHistory() async {
        let memberId = selectedMemberId ?? loadedOverview?.member.id
        let activeGeneration = generation
        let activeClient = client
        do {
            let result = try await activeClient.coachingCheckIns(
                ListCoachingCheckInsInput(memberId: memberId, limit: 24)
            )
            guard activeGeneration == generation, !Task.isCancelled else { return }
            checkInsHistory = result.items
        } catch {
            // Keep overview's recentCheckIns if extended history fetch fails.
        }
    }

    package func recomputeHistory() async {
        guard !isRecomputing, let overview = loadedOverview, overview.member.isOwner else { return }
        let id = UUID()
        recomputeID = id
        recomputeNotice = nil
        recomputeError = nil
        let memberId = overview.member.id
        let activeClient = client
        defer {
            if recomputeID == id {
                recomputeID = nil
            }
        }
        do {
            let result = try await activeClient.recomputeCoaching(
                RecomputeCoachingInput(memberId: memberId)
            )
            guard recomputeID == id, !Task.isCancelled else { return }
            recomputeNotice =
                "Recomputed \(result.recomputedDays) day\(result.recomputedDays == 1 ? "" : "s") (\(CoachingFormat.dateRange(from: result.from, to: result.to))). Accepted check-in targets were preserved."
            await refresh()
        } catch {
            guard recomputeID == id, !Task.isCancelled else { return }
            recomputeError = error.userMessage
        }
    }
}
