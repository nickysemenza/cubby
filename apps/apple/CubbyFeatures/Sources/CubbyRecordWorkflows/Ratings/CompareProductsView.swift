import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// One pair at a time, without scores or ranks. The member's own notes show on request.
struct CompareProductsView: View {
    let model: CategoryRatingsModel
    let onLog: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var notesVisible = false

    private var product: String { model.labels.product.lowercased() }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
            if model.answeredFocus {
                EmptyState("Comparison saved", icon: .approve, style: .page) {
                    adaptiveActions {
                        CubbyButton("Keep comparing", role: .primary) { Task { await model.compareAny() } }
                            .accessibilityIdentifier("ratings.compare.continue")
                        undoButton
                        CubbyButton("Done", role: .quiet) { model.tab = .recent }
                    }
                }
            } else if let out = model.match.value {
                if let pair = out.match {
                    matchup(pair)
                } else {
                    nothingLeft(tried: out.stats.totalItems)
                }
            } else if let failure = model.match.failure {
                LoadFailureView(title: "a comparison", message: failure) {
                    await model.loadMatch()
                }
            } else {
                LoadingIndicator.screen(label: "Finding a pair")
            }
        }
        .disabled(model.isSaving)
        // Every saved change drops the pair, so find one again.
        .task(id: model.productRevision) {
            notesVisible = false
            if model.match.value == nil, !model.answeredFocus { await model.loadMatch() }
        }
        .onChange(of: model.notes.isEmpty) { _, isEmpty in
            if isEmpty { notesVisible = false }
        }
    }

    @ViewBuilder
    private func adaptiveActions<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) { content() }
        } else {
            HStack(spacing: CubbyTokens.Space.sm) { content() }
        }
    }

    @ViewBuilder private func matchup(_ pair: RankingNextMatchOutMatch) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text("Which did you prefer?").font(.cubbyHeadline)
            if let focus = model.focus {
                HStack {
                    Text("Comparing \(focus.name)")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Spacer()
                    CubbyButton("Compare any", role: .quiet) { Task { await model.compareAny() } }
                }
            }
        }
        choice(pair.targetA, outcome: .a)
        choice(pair.targetB, outcome: .b)
        adaptiveActions {
            CubbyButton("Draw", icon: .equals, role: .secondary, fullWidth: true) {
                Task { await model.vote(.draw) }
            }
            .accessibilityIdentifier("ratings.compare.draw")
            CubbyButton("Skip", icon: .forward, role: .secondary, fullWidth: true) {
                Task { await model.vote(.skip) }
            }
            .accessibilityIdentifier("ratings.compare.skip")
            undoButton
        }
        CubbyButton(
            notesVisible ? "Hide my notes" : "Show my notes",
            icon: notesVisible ? .hide : .show, role: .quiet, fullWidth: true
        ) {
            if notesVisible {
                notesVisible = false
                AccessibilityNotification.Announcement("Notes hidden").post()
            } else {
                Task {
                    if model.notes.isEmpty {
                        await model.revealNotes([pair.targetA, pair.targetB])
                    }
                    if !model.notes.isEmpty {
                        notesVisible = true
                        AccessibilityNotification.Announcement("Notes shown").post()
                    }
                }
            }
        }
        .accessibilityIdentifier("ratings.compare.notes")
    }

    private var undoButton: some View {
        CubbyButton("Undo", icon: .undo, role: .quiet) { Task { await model.undoVote() } }
            .disabled(!model.canUndoVote)
            .accessibilityIdentifier("ratings.compare.undo")
    }

    private func choice(_ target: RankingTargetSummary, outcome: RankingOutcome) -> some View {
        Button {
            Task { await model.vote(outcome) }
        } label: {
            SheetCard {
                HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
                    MediaCover(
                        url: target.photoURL, width: 84, height: 112, symbol: .product, contentMode: .fill
                    )
                    .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(target.label).font(.cubbyEditorialHeadline)
                        if let subtitle = target.subtitle {
                            Text(subtitle)
                                .font(.subheadline)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                        }
                        if let context = ratingContext(date: target.date, place: target.place) {
                            Text(context).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                if notesVisible, let notes = model.notes[target.id] {
                    WellInset {
                        if notes.isEmpty {
                            Text("No notes from you").foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        ForEach(notes) { experience in
                            Text(experience.participant(model.me)?.note ?? "")
                        }
                    }
                    .font(.subheadline)
                }
            }
            .foregroundStyle(CubbyTokens.foreground)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Prefer this one")
        .accessibilityIdentifier(outcome == .a ? "ratings.compare.a" : "ratings.compare.b")
    }

    @ViewBuilder private func nothingLeft(tried: Int) -> some View {
        if tried < 2 {
            EmptyState(
                "Try two to compare", icon: .rankings,
                description: "Pairs appear once you’ve logged two different \(product) choices.",
                style: .page
            ) {
                CubbyButton(model.labels.log, icon: .add, role: .primary, action: onLog)
            }
        } else {
            EmptyState(
                "Nothing left to compare", icon: .approve,
                description: model.hasSkips ? "You skipped the remaining pairs." : nil, style: .page
            ) {
                adaptiveActions {
                    if model.hasSkips || model.focus != nil {
                        CubbyButton("Compare any", role: .primary) { Task { await model.compareAny() } }
                    }
                    undoButton
                }
            }
        }
    }
}

/// Each member's own order, or the household's shared one.
struct ProductRankingView: View {
    let model: CategoryRatingsModel

    private enum Rows {
        case member(RankingLeaderboardOut)
        case household(RankingConsensusOut)
    }

    /// A member's id, or empty for the household.
    @State private var selection: String?
    @State private var load = RetainedLoad<Rows>(context: "ranking.products")
    @State private var loadedFor: String?

    private struct Request: Equatable {
        let selection: String
        let refresh: Int
    }

    private var shown: String { selection ?? model.me ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ChoiceStrip(
                "Ranking", selection: Binding(get: { shown }, set: { selection = $0 }),
                options: model.household.map { ($0.id, $0.id == model.me ? "Me" : $0.name) }
                    + [("", "Household")])
            if let rows = load.value {
                RetainedLoadFailure(load: load) { await reload() }
                list(rows)
            } else if let failure = load.failure {
                LoadFailureView(title: "rankings", message: failure) { await reload() }
            } else {
                LoadingIndicator.screen(label: "Loading rankings")
            }
        }
        .task(id: Request(selection: shown, refresh: model.refreshes)) { await reload() }
    }

    private func reload() async {
        let (client, category, member) = (model.client, model.scope.categoryId, shown)
        if loadedFor != member {
            load.reset()
            loadedFor = member
        }
        await load.refresh {
            member.isEmpty
                ? .household(
                    try await client.rankingConsensus(.init(scope: .products, categoryId: category)))
                : .member(
                    try await client.rankingLeaderboard(
                        .init(scope: .products, categoryId: category, ledgerPartyId: member)))
        }
    }

    @ViewBuilder private func list(_ rows: Rows) -> some View {
        switch rows {
        case .member(let board):
            if board.stats.activeComparisons == 0 {
                empty("Comparisons decide the order.")
            } else {
                card(
                    board.entries.map {
                        ($0.rank, $0.target, "\($0.wins) won · \($0.losses) lost · \($0.draws) drawn")
                    })
            }
        case .household(let consensus):
            if consensus.entries.isEmpty {
                empty("Shows what you’ve both compared.")
            } else {
                if !consensus.sufficient {
                    Text("Early order: each person needs \(consensus.minComparisonsPerMember) comparisons.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                card(
                    consensus.entries.map {
                        (
                            $0.rank, $0.target,
                            $0.perMemberComparisons.map { "\($0.ledgerPartyName) \($0.comparisons)" }
                                .joined(separator: " · ")
                        )
                    })
            }
        }
    }

    private func empty(_ description: String) -> some View {
        EmptyState("No ranking yet", icon: .rankings, description: description, style: .page) {
            CubbyButton("Compare", role: .primary) { model.tab = .compare }
        }
    }

    private func card(_ entries: [(rank: Int, target: RankingTargetSummary, detail: String)]) -> some View {
        SheetCard(padding: 0, spacing: 0) {
            ForEach(entries, id: \.target.id) { entry in
                if entry.target.id != entries.first?.target.id { Separator(inset: CubbyTokens.Space.md) }
                NavigationLink(value: Route.entityDetail(.product, id: entry.target.id)) {
                    HStack(spacing: CubbyTokens.Space.md) {
                        Text("\(entry.rank)").font(.cubbyData.weight(.semibold)).cubbyIconSlot(width: 28)
                        MediaCover(
                            url: entry.target.photoURL, width: 36, height: 48, symbol: .product,
                            contentMode: .fill
                        )
                        .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(entry.target.label).font(.cubbyTitle)
                            if let subtitle = entry.target.subtitle { Text(subtitle).font(.caption) }
                            Text(entry.detail)
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .foregroundStyle(CubbyTokens.foreground)
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.vertical, CubbyTokens.Space.sm)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("ratings.rank.\(entry.rank)")
            }
        }
    }
}

private extension RankingTargetSummary {
    var photoURL: URL? { (photoUrl.valueIfPresent ?? nil).flatMap(URL.init(string:)) }
    var place: String? { placeName.valueIfPresent ?? nil }
}
