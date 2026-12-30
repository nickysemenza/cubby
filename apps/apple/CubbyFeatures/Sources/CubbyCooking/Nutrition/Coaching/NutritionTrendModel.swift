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
    package let membersLoad = RetainedLoad<[LedgerPartyRefOut]>(context: "coaching.members")
    package var members: [LedgerPartyRefOut] { membersLoad.value ?? [] }
    package var isRecomputing: Bool { recomputeID != nil }
    package private(set) var recomputeNotice: String?
    package private(set) var recomputeError: String?

    package private(set) var selectedMemberId: String?
    package var range: CoachingRange = .days30

    private var client: CubbyClient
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
        membersLoad.reset()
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
        load.reset()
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
        let memberId = selectedMemberId
        let rangeDays = range.rawValue
        async let memberRead: Void = refreshMembers()
        await load.refresh { [self, client] in
            let overview = try await client.coachingOverview(
                GetCoachingOverviewInput(memberId: memberId, rangeDays: rangeDays)
            )
            try Task.checkCancellation()
            if selectedMemberId == nil { selectedMemberId = overview.member.id }
            return overview
        }
        await memberRead
    }

    package func refreshMembers() async {
        let memberId = selectedMemberId
        await membersLoad.refresh { [client] in
            try await client.healthStatus(HealthScope(member: memberId)).members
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
