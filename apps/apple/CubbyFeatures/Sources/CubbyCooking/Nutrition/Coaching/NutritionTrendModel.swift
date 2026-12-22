import CubbyAppCore
import CubbyKit
import Foundation
import Observation

/// Observable state for `NutritionTrendView` and its coaching drilldowns.
/// Strictly segregates member state across member switches and account/host changes.
@MainActor
@Observable
package final class NutritionTrendModel {
    package let load = RetainedLoad<CoachingOverviewOut>(context: "coaching.overview")
    package private(set) var members: [LedgerPartyRefOut] = []
    package private(set) var programHistory: [CoachingProgramOut] = []
    package private(set) var checkInsHistory: [CoachingCheckInOut] = []
    package var isRecomputing: Bool { recomputeID != nil }
    package private(set) var recomputeNotice: String?
    package private(set) var recomputeError: String?

    package private(set) var selectedMemberId: String?
    package var range: CoachingRange = .days30

    private var client: CubbyClient
    /// Bumped by every refresh and switch, so slower side reads for the last one are dropped.
    private var generation = 0
    private var recomputeID: UUID?

    package init(client: CubbyClient, initialMemberId: String? = nil) {
        self.client = client
        self.selectedMemberId = initialMemberId
    }

    package var loadedOverview: CoachingOverviewOut? { load.value }

    /// Discards all cached coaching data on host change, sign-out, or account switch.
    package func resetForAccountChange(client: CubbyClient) {
        self.client = client
        selectedMemberId = nil
        members = []
        clearMember()
    }

    package func selectMember(_ memberId: String?) async {
        guard selectedMemberId != memberId else { return }
        selectedMemberId = memberId
        clearMember()
        await refresh()
    }

    /// Never display the previous member's coaching figures while switching.
    private func clearMember() {
        generation += 1
        load.reset()
        programHistory = []
        checkInsHistory = []
        recomputeID = nil
        recomputeNotice = nil
        recomputeError = nil
    }

    package func selectRange(_ newRange: CoachingRange) async {
        guard range != newRange else { return }
        range = newRange
        await refresh()
    }

    package func refresh() async {
        generation += 1
        let memberId = selectedMemberId
        let rangeDays = range.rawValue
        await load.refresh { [self, client] in
            async let overviewTask = client.coachingOverview(
                GetCoachingOverviewInput(memberId: memberId, rangeDays: rangeDays)
            )
            async let healthTask: HealthStatus? = try? client.healthStatus(
                HealthScope(member: memberId)
            )
            let (overview, health) = try await (overviewTask, healthTask)
            try Task.checkCancellation()
            if let health, !health.members.isEmpty { members = health.members }
            if selectedMemberId == nil { selectedMemberId = overview.member.id }
            checkInsHistory = overview.recentCheckIns
            return overview
        }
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
