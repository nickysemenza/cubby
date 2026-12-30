import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Observation
import SwiftUI

/// The experiences, last undo and current matchup of one rated category.
@Observable
final class CategoryRatingsModel {
    enum Tab: String, CaseIterable {
        case recent = "Recent"
        case compare = "Compare"
        case rankings = "Rankings"
    }

    struct Undo {
        let message: String
        let run: () async throws -> Void
    }

    struct Member: Hashable {
        let id: String
        let name: String
    }

    /// What a save did: stored, or stored nothing because several Products fit.
    enum SaveResult {
        case saved
        case choose([RatedProduct])
        case failed
    }

    let scope: RatingScope
    let client: CubbyClient
    var tab = Tab.recent

    let recent = RetainedLoad<RankingExperiencesOut>(context: "ranking.experiences")
    let match = RetainedLoad<RankingNextMatchOut>(context: "ranking.nextMatch")
    private(set) var household: [Member] = []
    private(set) var undo: Undo?
    private(set) var actionError: String?
    private(set) var isSaving = false
    /// Counts writes that can create or change a Product, for lists elsewhere in the app.
    private(set) var productRevision = 0
    private(set) var refreshes = 0

    // Compare
    private(set) var focus: (id: String, name: String)?
    private(set) var answeredFocus = false
    private(set) var notes: [String: [ProductExperience]] = [:]
    private var skipped: [(voteId: String, pairKey: String)] = []
    private var lastVoteId: String?
    private var voteKey = UUID().uuidString

    private static let pageSize = 50

    init(scope: RatingScope, client: CubbyClient) {
        self.scope = scope
        self.client = client
    }

    var profile: ProductRatingProfile { scope.profile }
    var labels: ProductRatingProfileLabels { scope.profile.labels }
    var me: String? { recent.value?.ledgerPartyId }
    var experiences: [ProductExperience] { recent.value?.items ?? [] }

    func start() async {
        async let people: Void = loadHousehold()
        await loadRecent()
        await people
    }

    func refresh() async {
        await loadRecent()
        refreshes += 1
        if tab == .compare { await loadMatch() }
    }

    // MARK: Experiences

    /// Reloads everything already on screen, so a save on an older row keeps that row visible.
    func loadRecent() async {
        let depth = max(Self.pageSize, experiences.count)
        let categoryID = scope.categoryId
        await recent.refresh { [client] in
            let limit = min(200, depth)
            var result = try await client.rankingExperiences(.init(categoryId: categoryID, limit: limit))
            var seen = Set(result.items.map(\.id))
            while result.items.count < depth, let cursor = result.nextCursor {
                try Task.checkCancellation()
                let page = try await client.rankingExperiences(
                    .init(categoryId: categoryID, limit: min(200, depth - result.items.count), cursor: cursor)
                )
                result.items += page.items.filter { seen.insert($0.id).inserted }
                result.nextCursor = page.nextCursor
            }
            return result
        }
    }

    func loadEarlier() async {
        guard let shown = recent.value, let cursor = shown.nextCursor else { return }
        let input = RankingExperiencesInput(
            categoryId: scope.categoryId, limit: Self.pageSize, cursor: cursor)
        await recent.refresh { [client] in
            var next = try await client.rankingExperiences(input)
            let known = Set(shown.items.map(\.id))
            next.items = shown.items + next.items.filter { !known.contains($0.id) }
            return next
        }
    }

    private func loadHousehold() async {
        guard household.isEmpty else { return }
        do {
            household = try await client.list(
                EntityCatalog[.ledgerParty], sort: "name", filters: EntityFilterState(["kind": ["member"]])
            ).items.map { Member(id: $0.id, name: $0.title) }
        } catch  where !error.isCancellation {
            Diagnostics.report(error, context: "ratings.household")
        } catch {}
    }

    func log(_ input: RankingLogExperienceInput) async -> SaveResult {
        await change { model in
            let out = try await model.client.rankingLogExperience(input)
            guard out.status == .saved, let saved = out.experiences.first else {
                return .choose(out.candidates)
            }
            model.tab = .recent
            model.undo = Undo(message: "Logged \(saved.product.name)") {
                _ = try await model.client.rankingUpdateExperience(
                    .init(experienceId: saved.id, removed: true))
            }
            return .saved
        }
    }

    /// `inverse` restores what this update replaced; a member's own note needs none.
    func update(
        _ input: RankingUpdateExperienceInput, message: String = "",
        inverse: RankingUpdateExperienceInput? = nil
    ) async -> Bool {
        let result = await change { model in
            _ = try await model.client.rankingUpdateExperience(input)
            if let inverse {
                model.undo = Undo(message: message) {
                    _ = try await model.client.rankingUpdateExperience(inverse)
                }
            }
            return .saved
        }
        if case .saved = result { return true }
        return false
    }

    func remove(_ experience: ProductExperience) async {
        _ = await update(
            .init(experienceId: experience.id, removed: true),
            message: "Removed \(experience.product.name)",
            inverse: .init(experienceId: experience.id, removed: false))
    }

    /// Moves one experience to the Product it was really about; the others stay.
    func move(_ experience: ProductExperience, to target: ExperienceTarget) async -> SaveResult {
        await change { model in
            let out = try await model.client.rankingMoveExperiences(
                .init(experienceIds: [experience.id], fromProductId: experience.product.id, target: target))
            guard out.status == .saved, let moved = out.experiences.first else {
                return .choose(out.candidates)
            }
            model.undo = Undo(message: "Corrected to \(model.title(moved.product))") {
                _ = try await model.client.rankingMoveExperiences(
                    .init(
                        experienceIds: [experience.id], fromProductId: moved.product.id,
                        target: .init(productId: experience.product.id)))
            }
            return .saved
        }
    }

    /// Corrects the Product itself, so every experience of it follows.
    func correctAll(_ product: RatedProduct, attributes: [String: String]) async -> SaveResult {
        await change { model in
            try await model.save(attributes, on: product.id)
            model.undo = Undo(message: "Corrected \(product.name)") {
                try await model.save(product.attributes, on: product.id)
            }
            return .saved
        }
    }

    private func save(_ attributes: [String: String], on product: ProductCode) async throws {
        try await client.update(
            EntityCatalog[.product], id: product.rawValue,
            patch: EntityPatch(values: ["attributes": .object(attributes.mapValues(JSONValue.string))]))
    }

    func runUndo() async {
        guard let undo else { return }
        _ = await change { model in
            try await undo.run()
            model.undo = nil
            return .saved
        }
    }

    private func change(_ write: (CategoryRatingsModel) async throws -> SaveResult) async -> SaveResult {
        guard !isSaving else { return .failed }
        isSaving = true
        actionError = nil
        defer { isSaving = false }
        do {
            let result = try await write(self)
            guard case .saved = result else { return result }
            productRevision += 1
            // Eligible pairs, labels and personal context may all have changed.
            match.reset()
            // The last vote may no longer count here; the server finds the latest that does.
            lastVoteId = nil
            await loadRecent()
            return result
        } catch {
            fail(error, context: "ranking.experience.save")
            return .failed
        }
    }

    private func fail(_ error: any Error, context: String) {
        guard !error.isCancellation else { return }
        actionError = error.userMessage
        Diagnostics.report(error, context: context)
    }

    func clearError() { actionError = nil }

    // MARK: Compare

    var canUndoVote: Bool { lastVoteId != nil || (match.value?.stats.totalComparisons ?? 0) > 0 }
    var hasSkips: Bool { !skipped.isEmpty }

    func compare(_ experience: ProductExperience) {
        focus = (experience.targetId.rawValue, title(experience.product))
        answeredFocus = false
        skipped = []
        match.reset()
        tab = .compare
    }

    func compareAny() async {
        focus = nil
        skipped = []
        await loadMatch()
    }

    func loadMatch() async {
        answeredFocus = false
        notes = [:]
        let input = RankingNextMatchInput(
            scope: .products, categoryId: scope.categoryId, excludePairKeys: skipped.map(\.pairKey),
            focusTargetIds: focus.map { [$0.id] } ?? [])
        match.reset()
        if await match.refresh({ [client] in try await client.rankingNextMatch(input) }) {
            voteKey = UUID().uuidString
        }
    }

    func vote(_ outcome: RankingOutcome) async {
        guard !isSaving, let pair = match.value?.match else { return }
        isSaving = true
        actionError = nil
        defer { isSaving = false }
        do {
            let vote = try await client.rankingRecordComparison(
                .init(
                    scope: .products, categoryId: scope.categoryId, targetAId: pair.targetA.id,
                    targetBId: pair.targetB.id, outcome: outcome, isRecheck: pair.isRecheck,
                    idempotencyKey: voteKey))
            let isSkip = outcome == .skip
            lastVoteId = vote.id
            if isSkip { skipped.append((vote.id, pair.pairKey)) }
            if focus != nil, !isSkip {
                match.reset()
                answeredFocus = true
            } else {
                await loadMatch()
            }
        } catch {
            fail(error, context: "ranking.recordComparison")
        }
    }

    func undoVote() async {
        guard !isSaving, canUndoVote else { return }
        isSaving = true
        actionError = nil
        defer { isSaving = false }
        do {
            let undone = try await client.rankingUndoComparison(
                .init(scope: .products, categoryId: scope.categoryId, comparisonId: lastVoteId))
            skipped.removeAll { $0.voteId == undone.id }
            lastVoteId = nil
            await loadMatch()
        } catch {
            // Refused for good: voided, or not counted here any more. The next Undo asks for the latest.
            let reason = (error as? CubbyAPIError)?.reason
            if reason == "INVALID_INPUT" || reason == "CONSTRAINT_VIOLATION" { lastVoteId = nil }
            fail(error, context: "ranking.undoComparison")
        }
    }

    /// The signed-in member's own notes only. Scores stay hidden while comparing.
    func revealNotes(_ targets: [RankingTargetSummary]) async {
        guard let me else { return }
        do {
            var found: [String: [ProductExperience]] = [:]
            for target in targets {
                let out = try await client.rankingExperiences(
                    .init(categoryId: scope.categoryId, productId: ProductCode(target.id)))
                found[target.id] = out.items.filter { $0.participant(me)?.note?.isEmpty == false }
            }
            guard match.value?.match.map({ [$0.targetA.id, $0.targetB.id] }) == targets.map(\.id)
            else { return }
            notes = found
        } catch {
            fail(error, context: "ranking.experiences.notes")
        }
    }

    // MARK: Wording

    /// Stated facts in profile order. One that decides rank is called unknown rather than left out.
    func identity(_ product: RatedProduct) -> [String] {
        profile.fields.compactMap { field in
            if let value = product.attributes[field.key] {
                return field.kind == .number ? "\(field.label) \(value)" : value
            }
            return profile.sameRank?.contains(field.key) == true
                ? "Unknown \(field.label.lowercased())" : nil
        }
    }

    /// The name with the stated facts that keep it apart from its siblings, for messages.
    func title(_ product: RatedProduct) -> String {
        let stated = profile.fields.filter { profile.sameRank?.contains($0.key) == true }
            .compactMap { product.attributes[$0.key] }
        return ([product.name] + stated).joined(separator: " ")
    }
}

extension ProductExperience {
    func participant(_ id: String?) -> ExperienceParticipant? {
        participants.first { $0.ledgerPartyId == id }
    }

    var photoURL: URL? { (photo?.url ?? product.photoUrl).flatMap(URL.init(string:)) }

    /// "Today · Juniper"; nil when neither is known.
    var context: String? { ratingContext(date: date, place: place?.name) }
}

func ratingContext(date: PlainDate?, place: String?) -> String? {
    let day = date.map { date -> String in
        guard let shown = DatePresentation.plainDate(date.rawValue) else { return date.rawValue }
        return ["today", "yesterday"].contains(shown.relative)
            ? shown.relative.capitalized : shown.absolute
    }
    let parts = [day, place].compactMap(\.self)
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
}

func ratingScore(_ score: Double) -> String {
    "\(score.formatted(.number.precision(.fractionLength(0...1))))/10"
}
