import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecords
import Foundation
import Observation
import SwiftUI

/// One Needs you cluster's open questions, one page at a time. One question is reviewed at a
/// time; questions the member selects on the shown page can share one answer.
@MainActor
@Observable
final class NeedsYouClusterTriageModel {
    /// One answerable question; questions of a kind this build does not know stay on web.
    struct Card: Identifiable {
        let id: String
        let question: NeedsYouQuestionWire

        var reviewTitle: String? {
            guard UUID(uuidString: id) != nil else { return nil }
            if question.clusterKey?.hasPrefix("nutrition-repair:") == true {
                return "Review nutrition repair"
            }
            return question.isDuplicateOrConflict ? "Compare records" : nil
        }
    }

    static let pageSize = 50

    let clusterKey: String
    let domain: NeedsYouDomainFilter?
    private let client: CubbyClient

    /// What an answer changed. `isPartial` when some selected questions were left as they were.
    struct Notice: Equatable {
        let text: String
        var isPartial = false
    }

    /// The shown page's answerable questions.
    private(set) var cards: [Card] = []
    /// The question under review.
    private(set) var currentID: String?
    /// Questions picked for a group answer; always a subset of `cards`, so of one page.
    private(set) var selection: Set<String> = []
    /// The group answer the member picked, while the selection still shares it.
    var chosenActionID: String?
    /// Open questions in the whole cluster, on every page.
    private(set) var openCount = 0
    /// Open questions ahead of the shown page.
    private(set) var pageOffset = 0
    /// Open questions the shown page still covers, including any this build can't show.
    private(set) var pageCount = 0
    /// Questions on the shown page of a kind this build does not know.
    private(set) var unrecognizedCount = 0
    private(set) var hasLoaded = false
    private(set) var isLoading = false
    private(set) var loadError: String?
    private(set) var actionError: String?
    private(set) var notice: Notice?
    /// The question whose own answer is in flight.
    private(set) var answeringID: String?
    private(set) var isApplyingGroup = false
    /// The page a failed read was for, so Retry asks for that page again.
    private var failedRead: PageRead?

    private struct PageRead {
        let offset: Int
        /// Whether the member is moving to another page, rather than refreshing this one.
        let isTurn: Bool
    }

    init(clusterKey: String, domain: NeedsYouDomainFilter? = nil, client: CubbyClient) {
        self.clusterKey = clusterKey
        self.domain = domain
        self.client = client
    }

    /// This group on web, still narrowed to the domain it was opened from.
    var webQuery: [String: String] {
        var query = ["cluster": clusterKey]
        query["domain"] = domain?.rawValue
        return query
    }

    var kindLabel: String? { cards.first?.question.kindLabel }

    // MARK: Review position

    var currentIndex: Int? { cards.firstIndex { $0.id == currentID } }
    var current: Card? { currentIndex.map { cards[$0] } }

    func show(_ id: String) {
        guard cards.contains(where: { $0.id == id }) else { return }
        currentID = id
    }

    func canStep(by offset: Int) -> Bool {
        currentIndex.map { cards.indices.contains($0 + offset) } ?? false
    }

    func step(by offset: Int) {
        guard let currentIndex, canStep(by: offset) else { return }
        currentID = cards[currentIndex + offset].id
    }

    // MARK: Pages

    /// Where the next page starts. Answers shorten the shown page and move later questions up.
    private var nextOffset: Int { pageOffset + pageCount }
    var hasPreviousPage: Bool { pageOffset > 0 }
    var hasNextPage: Bool { nextOffset < openCount }
    var hasOtherPages: Bool { hasPreviousPage || hasNextPage }

    /// "51–100 of 140"; nil once the shown page is empty.
    var pageRange: String? {
        guard pageCount > 0 else { return nil }
        let first = ValueFormat.count(pageOffset + 1)
        return "\(first)–\(ValueFormat.count(nextOffset)) of \(ValueFormat.count(openCount))"
    }

    /// Moves to the next or previous page and drops the selection, which covers one page only.
    /// A failed read leaves the shown page and its selection alone.
    func turnPage(forward: Bool) async {
        guard canInteract, forward ? hasNextPage : hasPreviousPage else { return }
        let offset = forward ? nextOffset : max(0, pageOffset - Self.pageSize)
        await read(PageRead(offset: offset, isTurn: true))
    }

    // MARK: Selection

    var selectedCards: [Card] { cards.filter { selection.contains($0.id) } }
    var selectableCards: [Card] { cards.filter(canSelect) }

    func canSelect(_ card: Card) -> Bool { !groupActions(of: card).isEmpty }

    func toggleSelection(_ card: Card) {
        guard canInteract, canSelect(card) else { return }
        selection.formSymmetricDifference([card.id])
    }

    func selectPage() {
        guard canInteract else { return }
        selection = Set(selectableCards.map(\.id))
    }

    func clearSelection() {
        guard canInteract else { return }
        selection = []
    }

    private func groupActions(of card: Card) -> [NeedsYouAction] {
        clusterKey.hasPrefix("nutrition-repair:") ? [] : card.question.clusterActions
    }

    /// Answers every selected question itself offers, by action id.
    var sharedActions: [NeedsYouAction] {
        let selected = selectedCards
        guard let first = selected.first else { return [] }
        return groupActions(of: first).filter { action in
            selected.dropFirst().allSatisfy { card in
                groupActions(of: card).contains { $0.id == action.id && $0.kind == action.kind }
            }
        }
    }

    /// The AI's answer, when it made the same pick for every selected question.
    var suggestedActionID: String? {
        let picks = Set(selectedCards.map { $0.question.aiSuggestion?.actionId })
        guard picks.count == 1, let pick = picks.first ?? nil else { return nil }
        return sharedActions.first { $0.id == pick }?.id
    }

    /// The group answer to apply: the member's pick, else the AI's, else Acknowledge on alerts.
    var groupAction: NeedsYouAction? {
        let shared = sharedActions
        return shared.first { $0.id == chosenActionID }
            ?? shared.first { $0.id == suggestedActionID }
            ?? shared.first { $0.kind == .acknowledgeAlert }
    }

    /// Takes a new list, keeping the member's place. A selected question stays selected only
    /// while it is still listed and asks the same thing.
    private func replaceCards(with next: [Card]) {
        let previous = cards
        selection = selection.filter { id in
            guard let before = previous.first(where: { $0.id == id }),
                let after = next.first(where: { $0.id == id })
            else { return false }
            return canSelect(after) && after.question.asksTheSame(as: before.question)
        }
        if !next.contains(where: { $0.id == currentID }) {
            // Move on to the next question still open, else back to the closest earlier one.
            let place = previous.firstIndex { $0.id == currentID } ?? previous.endIndex
            let nearest = Array(previous[place...]) + previous[..<place].reversed()
            let open = Set(next.map(\.id))
            currentID = nearest.first { open.contains($0.id) }?.id ?? next.first?.id
        }
        cards = next
    }

    /// One file drop that would clear many open records at once ("Payment-app CSV"), each
    /// named once with the most records it unblocks.
    var suggestedDrops: [SuggestedDrop] {
        var byText: [String: Int] = [:]
        var order: [String] = []
        for card in cards {
            guard let fact = card.question.missingFact, let text = fact.suggestedDropText else {
                continue
            }
            if byText[text] == nil { order.append(text) }
            byText[text] = max(byText[text] ?? 0, fact.unblocksCount)
        }
        return order.map { SuggestedDrop(text: $0, unblocksCount: byText[$0] ?? 0) }
    }

    struct SuggestedDrop: Identifiable {
        let text: String
        let unblocksCount: Int
        var id: String { text }
    }

    var isAnswering: Bool { isApplyingGroup || answeringID != nil }
    /// Answers, selection and paging wait for each other, so none acts on a page being replaced.
    var canInteract: Bool { !isLoading && !isAnswering }

    /// Reads the shown page again, keeping the member's place and whatever selection still stands.
    func load() async {
        guard canInteract else { return }
        await read(PageRead(offset: pageOffset, isTurn: false))
    }

    /// Repeats the read that failed, including a page turn.
    func retryLoad() async {
        guard canInteract else { return }
        await read(failedRead ?? PageRead(offset: pageOffset, isTurn: false))
    }

    private func read(_ request: PageRead) async {
        isLoading = true
        defer { isLoading = false }
        do {
            let (offset, page) = try await openPage(at: request.offset)
            if request.isTurn {
                cards = []
                selection = []
                chosenActionID = nil
                currentID = nil
                notice = nil
                actionError = nil
            }
            replaceCards(
                with: page.items.compactMap { question in
                    question.id.map { Card(id: $0, question: question) }
                })
            unrecognizedCount = page.items.count - cards.count
            pageOffset = offset
            openCount = reportedCount(in: page) ?? 0
            pageCount = min(Self.pageSize, max(0, openCount - offset))
            loadError = nil
            failedRead = nil
            hasLoaded = true
        } catch {
            guard !error.isCancellation else { return }
            failedRead = request
            loadError = error.userMessage
            Diagnostics.report(error, context: "machinery.needsYou.cluster")
        }
    }

    /// The page at `offset`, moved back when questions were closed elsewhere since the last read.
    /// Later questions move up as earlier ones close, so staying put would pass over as many.
    private func openPage(at offset: Int) async throws -> (offset: Int, page: NeedsYouListResponse) {
        let page = try await fetch(offset)
        guard offset > 0 else { return (offset, page) }
        // No count means the page is past the end: start over from the first.
        let start = reportedCount(in: page).map { max(0, offset - max(0, openCount - $0)) } ?? 0
        guard start != offset else { return (offset, page) }
        let moved = try await fetch(start)
        guard start > 0, moved.items.isEmpty else { return (start, moved) }
        return (0, try await fetch(0))
    }

    private func fetch(_ offset: Int) async throws -> NeedsYouListResponse {
        let page = try await client.needsYouCluster(
            clusterKey, limit: Self.pageSize, offset: offset, domain: domain)
        try Task.checkCancellation()
        return page
    }

    private func reportedCount(in page: NeedsYouListResponse) -> Int? {
        page.groups.first { $0.clusterKey == clusterKey }?.count
    }

    /// `label` is the answer as the card drew it, for the confirmation notice.
    func decide(_ card: Card, action: NeedsYouAction, label: String) async {
        guard canInteract else { return }
        answeringID = card.id
        defer { answeringID = nil }
        do {
            let result = try await client.decideNeedsYou(questionId: card.id, actionId: action.id)
            replaceCards(with: cards.filter { $0.id != card.id })
            countAnswered(1, remaining: openCount - 1)
            actionError = nil
            notice = Notice(text: result.notice ?? "Answered: \(label)")
            // The page drained but the cluster still has open questions: later ones moved up.
            if cards.isEmpty, openCount > 0 {
                await read(PageRead(offset: pageOffset, isTurn: false))
            }
        } catch {
            await recover(from: error, context: "machinery.decide")
        }
    }

    /// Applies `action` to the selected questions and no others. Returns whether any were answered.
    func answerSelected(with action: NeedsYouAction) async -> Bool {
        let ids = selectedCards.map(\.id)
        guard canInteract, !ids.isEmpty, sharedActions.contains(action) else { return false }
        isApplyingGroup = true
        defer { isApplyingGroup = false }
        do {
            let result = try await client.decideNeedsYouCluster(
                clusterKey: clusterKey, actionId: action.id, questionIds: ids, domain: domain)
            actionError = nil
            notice = Notice(text: Self.summary(result), isPartial: result.skipped > 0)
            selection = []
            chosenActionID = nil
            // With some skipped, only the read below can tell which are still open.
            if result.skipped == 0 { replaceCards(with: cards.filter { !ids.contains($0.id) }) }
            countAnswered(result.applied, remaining: result.remaining)
            await read(PageRead(offset: pageOffset, isTurn: false))
            return true
        } catch {
            await recover(from: error, context: "machinery.decideCluster")
            return false
        }
    }

    private func countAnswered(_ answered: Int, remaining: Int) {
        pageCount = max(0, pageCount - answered)
        openCount = max(0, remaining)
    }

    /// A refusal means a question moved on, and a lost reply may hide an answer that was saved:
    /// show what is open now. The selection keeps whatever still stands, ready to retry.
    private func recover(from error: any Error, context: String) async {
        guard !error.isCancellation else { return }
        notice = nil
        actionError = error.userMessage
        Diagnostics.report(error, context: context)
        await read(PageRead(offset: pageOffset, isTurn: false))
    }

    static func questions(_ count: Int) -> String {
        count == 1 ? "1 question" : "\(ValueFormat.count(count)) questions"
    }

    static func summary(_ result: MachineryDecideClusterOutput) -> String {
        var parts = ["Answered \(questions(result.applied))."]
        if result.skipped > 0 {
            parts.append(
                "\(questions(result.skipped)) skipped: already closed, changed or unable to take this answer."
            )
        }
        if result.remaining > 0 { parts.append("\(ValueFormat.count(result.remaining)) still open.") }
        return parts.joined(separator: " ")
    }
}

/// The native Needs you cluster review. With room, the backlog stays beside the question under
/// review; on a phone one question leads and the backlog opens as a jump list. Questions selected
/// in the backlog can share one answer. A longer cluster shows one
/// page at a time. Web's Work stays one toolbar tap away.
struct NeedsYouClusterTriageSheet: View {
    /// Narrower than this, the backlog moves into the jump list.
    nonisolated private static let sideBySideWidth: CGFloat = 640

    @State private var model: NeedsYouClusterTriageModel
    @State private var isWide = false
    @State private var showingJumpList = false
    @State private var confirmingGroup = false
    @State private var webReview: NeedsYouClusterTriageModel.Card?
    /// Where VoiceOver lands after an answer or a page turn, once the old card is gone.
    @AccessibilityFocusState private var focus: ReviewFocus?
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var appModel

    fileprivate enum ReviewFocus: Hashable {
        case question(String)
        case backlogRow(String)
        case outcome
    }

    init(clusterKey: String, domain: NeedsYouDomainFilter? = nil, client: CubbyClient) {
        _model = State(
            initialValue: NeedsYouClusterTriageModel(
                clusterKey: clusterKey, domain: domain, client: client))
    }

    var body: some View {
        NavigationStack {
            HStack(spacing: 0) {
                if isWide, !model.cards.isEmpty {
                    backlog.frame(width: 280)
                    Divider()
                }
                review
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(CubbyTokens.canvas)
            .onGeometryChange(for: Bool.self) {
                $0.size.width >= Self.sideBySideWidth
            } action: { wide in
                isWide = wide
                if wide { showingJumpList = false }
            }
            .navigationTitle(model.kindLabel ?? "Needs you")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    OpenOnWebButton(
                        target: .route(path: "/work", query: model.webQuery),
                        label: "Open on web")
                }
            }
            .task { await model.load() }
            .sheet(isPresented: $showingJumpList, onDismiss: focusReview) { jumpList }
        }
        .sheet(item: $webReview, onDismiss: { Task { await model.load() } }) { card in
            NavigationStack {
                HostedWorkspaceView(
                    surface: .work(
                        cluster: model.clusterKey, question: UUID(uuidString: card.id),
                        domain: model.domain),
                    title: card.reviewTitle ?? "Review question")
            }
        }
        .presentationSizing(.page)
        #if os(macOS)
            .frame(minWidth: 720, idealWidth: 960, minHeight: 520, idealHeight: 720)
        #endif
    }

    // MARK: Question under review

    private var review: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                content
            }
            .padding(CubbyTokens.Space.md)
            .frame(maxWidth: 720)
            .frame(maxWidth: .infinity)
        }
        .refreshable { await model.load() }
    }

    @ViewBuilder private var content: some View {
        if let notice = model.notice {
            Label(notice.text, icon: notice.isPartial ? .warning : .approve)
                .font(.subheadline)
                .foregroundStyle(notice.isPartial ? CubbyTokens.warningInk : CubbyTokens.positive)
                .accessibilityIdentifier("needsYou.cluster.notice")
        }
        if let error = model.actionError {
            ActionFailureNotice(title: "Couldn't answer", message: error, canRetry: false)
        }
        if let error = model.loadError {
            InlineLoadFailure(message: error) { await model.retryLoad() }
        }
        if !model.hasLoaded {
            if model.loadError == nil {
                LoadingIndicator(label: "Loading records")
            }
        } else if let card = model.current {
            ForEach(model.suggestedDrops) { drop in
                suggestedDropCallout(drop)
            }
            if model.cards.count > 1 { positionBar }
            NeedsYouQuestionCard(
                question: card.question,
                isAnswering: model.answeringID == card.id,
                disabled: !model.canInteract,
                focus: $focus,
                openReview: card.reviewTitle == nil ? nil : { webReview = card }
            ) { action in
                let label = card.question.label(for: action, naming: appModel.referenceName)
                Task {
                    await model.decide(card, action: action, label: label)
                    announceOutcome()
                    focusReview()
                }
            }
            .id(card.id)
            if model.unrecognizedCount > 0 {
                Text(webOnlyText)
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            // With room, the backlog beside this holds the page controls.
            if !isWide { pageBar }
        } else if model.openCount == 0 {
            ContentUnavailableView(
                "Nothing left in this group",
                systemImage: CubbyIcon.approve.systemName,
                description: Text("Every question here has an answer.")
            )
            .accessibilityElement(children: .combine)
            .accessibilityFocused($focus, equals: .outcome)
        } else if model.isLoading {
            // This page is answered and the next one is on its way.
            LoadingIndicator(label: "Loading records")
        } else {
            if model.loadError == nil {
                ContentUnavailableView(
                    "Nothing to answer here",
                    systemImage: CubbyIcon.openInBrowser.systemName,
                    description: Text(
                        model.unrecognizedCount > 0
                            ? webOnlyText : "Open this group on web to see its questions.")
                )
                .accessibilityElement(children: .combine)
                .accessibilityFocused($focus, equals: .outcome)
            }
            pageBar
        }
    }

    private var webOnlyText: String {
        let count = ValueFormat.count(model.unrecognizedCount)
        return model.hasOtherPages
            ? "\(count) on this page can only be answered on web."
            : "\(count) can only be answered on web."
    }

    /// Moves between pages of a cluster too long to show at once.
    @ViewBuilder private var pageBar: some View {
        if model.hasOtherPages {
            VStack(spacing: CubbyTokens.Space.xs) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    pageButton("Previous page", icon: .chevronLeft, forward: false)
                        .disabled(!model.hasPreviousPage || !model.canInteract)
                    Spacer(minLength: 0)
                    if model.isLoading {
                        LoadingIndicator.spinner(label: "Loading page")
                    } else if let range = model.pageRange {
                        Text(range).monospacedDigit().accessibilityLabel("Questions \(range)")
                    }
                    Spacer(minLength: 0)
                    pageButton("Next page", icon: .chevronRight, forward: true)
                        .disabled(!model.hasNextPage || !model.canInteract)
                }
                .buttonStyle(.bordered)
                if !model.selection.isEmpty {
                    Text("Changing pages clears your selection.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .font(.subheadline)
        }
    }

    private func pageButton(_ title: String, icon: CubbyIcon, forward: Bool) -> some View {
        Button(title, systemImage: icon.systemName) {
            Task {
                await model.turnPage(forward: forward)
                if let error = model.loadError {
                    announce("Couldn't load the page. \(error)")
                } else {
                    if let range = model.pageRange { announce("Questions \(range)") }
                    if showingJumpList {
                        focus = model.currentID.map { .backlogRow($0) }
                    } else {
                        focusReview()
                    }
                }
            }
        }
        .labelStyle(.iconOnly)
        .accessibilityIdentifier(forward ? "needsYou.cluster.nextPage" : "needsYou.cluster.previousPage")
    }

    // MARK: VoiceOver

    private func announceOutcome() {
        if let error = model.actionError {
            announce("Couldn't answer. \(error)")
        } else if let notice = model.notice {
            announce(notice.text)
        }
    }

    /// Spoken in full before the reader describes wherever focus lands.
    private func announce(_ message: String) {
        var announcement = AttributedString(message)
        announcement.accessibilitySpeechAnnouncementPriority = .high
        AccessibilityNotification.Announcement(announcement).post()
    }

    /// Moves VoiceOver to the question now under review, or to the empty state after the last
    /// one. The jump list calls this as it closes; until then it would cover the target.
    private func focusReview() {
        guard !showingJumpList else { return }
        focus = model.current.map { .question($0.id) } ?? .outcome
    }

    private var positionBar: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Button("Previous question", systemImage: CubbyIcon.chevronLeft.systemName) {
                model.step(by: -1)
            }
            .labelStyle(.iconOnly)
            .disabled(!model.canStep(by: -1))
            Spacer(minLength: 0)
            let place =
                "\(ValueFormat.count((model.currentIndex ?? 0) + 1)) of \(ValueFormat.count(model.cards.count))"
            let position = model.hasOtherPages ? "\(place) on this page" : place
            if isWide {
                Text(position).monospacedDigit()
            } else {
                Button {
                    showingJumpList = true
                } label: {
                    Label(position, icon: .list).monospacedDigit()
                }
                .accessibilityLabel("Question \(position)")
                .accessibilityHint(
                    model.hasOtherPages
                        ? "Shows this page's questions" : "Shows every question in this group"
                )
                .accessibilityIdentifier("needsYou.cluster.jumpList")
            }
            Spacer(minLength: 0)
            Button("Next question", systemImage: CubbyIcon.chevronRight.systemName) {
                model.step(by: 1)
            }
            .labelStyle(.iconOnly)
            .disabled(!model.canStep(by: 1))
            .accessibilityIdentifier("needsYou.cluster.next")
        }
        .font(.subheadline)
        .buttonStyle(.bordered)
    }

    // MARK: Backlog

    private var jumpList: some View {
        NavigationStack {
            backlog
                .background(CubbyTokens.canvas)
                .navigationTitle("Questions")
                #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { showingJumpList = false }
                    }
                }
        }
        .nativeSheet(.picker)
    }

    /// The shown page's questions. A row opens its question; its checkbox adds it to the group answer.
    private var backlog: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if model.selectableCards.count > 1 { selectionHeader }
                ForEach(model.cards) { card in
                    backlogRow(card)
                    Divider()
                }
                pageBar.padding(.top, CubbyTokens.Space.sm)
            }
            .padding(CubbyTokens.Space.sm)
        }
        // A new page starts at its first question.
        .id(model.pageOffset)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !model.selection.isEmpty {
                groupAnswer.padding(CubbyTokens.Space.sm)
            }
        }
        .accessibilityIdentifier("needsYou.cluster.backlog")
    }

    private var selectionHeader: some View {
        HStack {
            Text("\(ValueFormat.count(model.selection.count)) selected")
                .font(.caption.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            Spacer(minLength: CubbyTokens.Space.sm)
            if model.selection.isEmpty {
                Button(
                    "Select all \(ValueFormat.count(model.selectableCards.count))\(model.hasOtherPages ? " on this page" : "")"
                ) {
                    model.selectPage()
                }
            } else {
                Button("Clear") { model.clearSelection() }
            }
        }
        .font(.caption)
        .buttonStyle(.borderless)
        .disabled(!model.canInteract)
        .frame(minHeight: CubbyTokens.touchTarget)
    }

    private func backlogRow(_ card: NeedsYouClusterTriageModel.Card) -> some View {
        let isSelected = model.selection.contains(card.id)
        let isCurrent = card.id == model.currentID
        let title = backlogTitle(card.question)
        return HStack(spacing: CubbyTokens.Space.xs) {
            if model.canSelect(card) {
                Button {
                    model.toggleSelection(card)
                } label: {
                    Image(isSelected ? .checkboxChecked : .checkbox)
                        .foregroundStyle(
                            isSelected ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary
                        )
                        .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
                        .contentShape(Rectangle())
                }
                .disabled(!model.canInteract)
                .accessibilityLabel("Select \(title)")
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier("needsYou.select.\(card.id)")
            }
            Button {
                model.show(card.id)
                showingJumpList = false
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(title)
                        .font(.subheadline.weight(isCurrent ? .semibold : .regular))
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(2)
                    Text(
                        [card.question.primaryRef?.displayFact, card.question.prompt]
                            .compactMap { $0 }.joined(separator: " · ")
                    )
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(2)
                }
                .padding(.vertical, CubbyTokens.Space.xs)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
                .contentShape(Rectangle())
            }
            .accessibilityAddTraits(isCurrent ? .isSelected : [])
            .accessibilityFocused($focus, equals: .backlogRow(card.id))
            .accessibilityIdentifier("needsYou.jump.\(card.id)")
        }
        .buttonStyle(.plain)
        .background(
            isCurrent ? CubbyTokens.well : .clear,
            in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
        )
        .task(id: card.id) {
            card.question.primaryRef?.recordReference?.requestTitle(in: appModel)
        }
    }

    /// The question's record by name; its code only until the name has loaded.
    private func backlogTitle(_ question: NeedsYouQuestionWire) -> String {
        guard let primary = question.primaryRef else { return "Question" }
        return appModel.referenceName(primary) ?? primary.displayLabel ?? primary.id
    }

    // MARK: Suggested drop

    /// One file that would answer many open records at once. Uploading happens on web, where the
    /// evidence importer lives.
    private func suggestedDropCallout(_ drop: NeedsYouClusterTriageModel.SuggestedDrop) -> some View {
        SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
            Label {
                Text(
                    drop.unblocksCount > 1
                        ? "One file clears \(ValueFormat.count(drop.unblocksCount)) records"
                        : "One file clears this"
                )
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.foreground)
            } icon: {
                Image(.inbox)
                    .foregroundStyle(CubbyTokens.interaction)
            }
            Text(drop.text)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
            OpenOnWebButton(
                target: .route(path: "/work", query: model.webQuery),
                label: "Upload on web")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("needsYou.cluster.suggestedDrop")
    }

    // MARK: Group answer

    private func groupLabel(_ action: NeedsYouAction) -> String {
        model.selectedCards.first?.question.clusterLabel(for: action) ?? action.label
    }

    private var selectedCountText: String {
        NeedsYouClusterTriageModel.questions(model.selection.count)
    }

    private var groupAnswer: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if model.sharedActions.isEmpty {
                Text("These questions don't share an answer. Select fewer, or answer them one at a time.")
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                Picker(
                    "Answer",
                    selection: Binding(
                        get: { model.groupAction?.id }, set: { model.chosenActionID = $0 })
                ) {
                    if model.groupAction == nil {
                        Text("Choose an answer").tag(String?.none)
                    }
                    ForEach(model.sharedActions, id: \.id) { action in
                        let label = groupLabel(action)
                        Text(action.id == model.suggestedActionID ? "\(label) (AI pick)" : label)
                            .tag(Optional(action.id))
                    }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("needsYou.cluster.action")
            }
            Button {
                confirmingGroup = true
            } label: {
                HStack(spacing: CubbyTokens.Space.xs) {
                    if model.isApplyingGroup {
                        LoadingIndicator.spinner(label: "Applying answers", hiddenFromAccessibility: true)
                    }
                    Text("Answer \(selectedCountText)")
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(model.groupAction == nil || !model.canInteract)
            .accessibilityIdentifier("needsYou.cluster.apply")
            .confirmationDialog(
                "Answer \(selectedCountText) “\(model.groupAction.map(groupLabel) ?? "")”?",
                isPresented: $confirmingGroup, titleVisibility: .visible
            ) {
                Button("Answer \(selectedCountText)") { answerSelected() }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(
                    "Only the questions you selected can change. Any already closed, changed or unable to take this answer are skipped."
                )
            }
        }
        .padding(CubbyTokens.Space.md)
        .iridescentProposal(model.suggestedActionID != nil)
    }

    private func answerSelected() {
        guard let action = model.groupAction else { return }
        Task {
            _ = await model.answerSelected(with: action)
            announceOutcome()
            // The outcome shows beside the question under review.
            if showingJumpList { showingJumpList = false } else { focusReview() }
        }
    }
}

/// One open record's question: prompt, compared records, the AI's suggestion and every answer
/// as a button, the AI's pick drawn prominent.
private struct NeedsYouQuestionCard: View {
    let question: NeedsYouQuestionWire
    let isAnswering: Bool
    let disabled: Bool
    let focus: AccessibilityFocusState<NeedsYouClusterTriageSheet.ReviewFocus?>.Binding
    let openReview: (() -> Void)?
    let onAnswer: (NeedsYouAction) -> Void

    @Environment(AppModel.self) private var appModel

    private var suggestion: NeedsYouAiSuggestion? { question.aiSuggestion }

    /// The answer drawn prominent: the AI's pick, else Acknowledge on an alert.
    private var recommendedActionID: String? {
        suggestion?.actionId
            ?? question.actions.first(where: { $0.kind == .acknowledgeAlert })?.id
    }

    private var suggestedAction: NeedsYouAction? {
        guard let id = suggestion?.actionId else { return nil }
        return question.actions.first { $0.id == id }
    }

    var body: some View {
        IridescentProposalFrame(active: suggestion != nil) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    if question.isAlert || question.missingFact != nil {
                        WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                            if question.isAlert {
                                StatusPill(text: SharedCopy.NeedsYou.alert, tone: .signal)
                                if let anomaly = question.anomaly {
                                    StatusPill(text: anomaly.codeLabel, tone: .urgency, symbol: .warning)
                                        .symbolVariant(.fill)
                                }
                            } else if question.missingFact != nil {
                                StatusPill(text: SharedCopy.NeedsYou.missingFact, tone: .neutral)
                            }
                        }
                    }
                    Text(question.prompt ?? "Needs your answer")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityFocused(focus, equals: .question(question.id ?? ""))
                }
                if let anomaly = question.anomaly {
                    NeedsYouAnomalySummary(anomaly: anomaly)
                }
                if let primary = question.primaryRef {
                    NeedsYouRefChip(ref: primary)
                }
                if let sender = question.senderAddress, let vendor = question.secondaryRef,
                    !question.isDuplicateOrConflict
                {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(sender)
                            .font(.caption.monospaced())
                            .foregroundStyle(CubbyTokens.foreground)
                            .textSelection(.enabled)
                        NeedsYouRefChip(ref: vendor)
                    }
                }
                let candidates = question.candidateRefs
                if !candidates.isEmpty {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(
                            candidates.count == 1
                                ? "Compared with" : "Compared with \(candidates.count) records"
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        ForEach(candidates, id: \.id) { NeedsYouRefChip(ref: $0) }
                    }
                }
                if let fact = question.missingFact {
                    NeedsYouMissingFactDetails(fact: fact)
                }
                if let suggestion {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                            NeedsYouAIBadge(confidence: suggestion.confidence)
                            if let suggestedAction {
                                Text(
                                    SharedCopy.NeedsYou.suggests(
                                        action: question.label(
                                            for: suggestedAction, naming: appModel.referenceName))
                                )
                                .font(.caption.weight(.medium))
                                .foregroundStyle(CubbyTokens.foreground)
                            }
                        }
                        if !suggestion.rationale.isEmpty {
                            Text(suggestion.rationale)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: CubbyTokens.Space.sm) { actionButtons }
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) { actionButtons }
                }
                .disabled(isAnswering || disabled)
                .overlay(alignment: .trailing) {
                    if isAnswering { LoadingIndicator.spinner(label: "Saving answer") }
                }
            }
            .padding(CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("needsYou.card.\(question.id ?? "unknown")")
    }

    @ViewBuilder private var actionButtons: some View {
        if let openReview {
            Button("Review on web", systemImage: CubbyIcon.openInBrowser.systemName, action: openReview)
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier(
                    question.clusterKey?.hasPrefix("nutrition-repair:") == true
                        ? "needsYou.card.reviewNutrition" : "needsYou.card.compare"
                )
        }
        ForEach(question.actions, id: \.id) { action in
            let recommended = action.id == recommendedActionID
            if recommended {
                Button {
                    onAnswer(action)
                } label: {
                    actionLabel(action, recommended: true)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityHint(action.id == suggestion?.actionId ? "AI suggestion" : "Recommended")
            } else {
                Button {
                    onAnswer(action)
                } label: {
                    actionLabel(action, recommended: false)
                }
                .buttonStyle(.bordered)
                .tint(action.kind == .dismiss ? CubbyTokens.graphiteSecondary : CubbyTokens.interaction)
            }
        }
    }

    private func actionLabel(_ action: NeedsYouAction, recommended: Bool) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            if recommended, action.id == suggestion?.actionId {
                Image(.ai).accessibilityHidden(true)
            } else if action.kind == .acknowledgeAlert {
                Image(.security).accessibilityHidden(true)
            } else if action.kind == .uploadEvidence {
                Image(.outbox).accessibilityHidden(true)
            }
            Text(question.label(for: action, naming: appModel.referenceName)).lineLimit(1)
        }
        .font(.subheadline)
    }
}

/// What looked wrong on a world-anomaly alert, with the amount at stake when the server sent one.
private struct NeedsYouAnomalySummary: View {
    let anomaly: NeedsYouAnomaly

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Text(anomaly.summary)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let minor = anomaly.amountMinorValue {
                Text(ValueFormat.currency(Double(minor) / 100))
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.warningInk)
            }
        }
        .padding(CubbyTokens.Space.sm)
        .background(
            CubbyTokens.warningSurface,
            in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
        )
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("needsYou.card.anomaly")
    }
}

/// The fact automation could not find: what it is, who can supply it, what it unblocks and where
/// Cubby already looked.
private struct NeedsYouMissingFactDetails: View {
    let fact: NeedsYouMissingFact

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Label {
                Text(fact.fact)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foreground)
                    .fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(.unfiled)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Text(detailLine)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            if !fact.searchesTried.isEmpty {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs / 2) {
                    Text(SharedCopy.NeedsYou.alreadySearched)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    ForEach(fact.searchesTried, id: \.self) { search in
                        Text("• \(search)")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("needsYou.card.missingFact")
    }

    private var detailLine: String {
        var parts: [String] = []
        if fact.materialityMinor > 0 {
            parts.append(ValueFormat.currency(Double(fact.materialityMinor) / 100))
        }
        if fact.unblocksCount > 0 {
            parts.append(
                fact.unblocksCount == 1
                    ? SharedCopy.NeedsYou.unblocksOne
                    : SharedCopy.NeedsYou.unblocksMany(count: ValueFormat.count(fact.unblocksCount)))
        }
        parts.append(SharedCopy.NeedsYou.fromSupplier(supplier: fact.supplierLabel))
        return parts.joined(separator: " · ")
    }
}

/// A proposal-tinted "AI · 92%" pill for a suggestion's confidence.
struct NeedsYouAIBadge: View {
    let confidence: Double

    var body: some View {
        StatusPill(
            text: "AI · \(confidence.formatted(.percent.precision(.fractionLength(0))))",
            tone: .proposal,
            symbol: .ai
        )
        .accessibilityLabel(
            "AI suggestion, \(confidence.formatted(.percent.precision(.fractionLength(0)))) confident")
    }
}

extension AppModel {
    /// A compared record's name once it is known: the one the server sent, else the resolved one.
    func referenceName(_ ref: NeedsYouEntityRef) -> String? {
        guard let reference = ref.recordReference?.resolved(in: self), reference.isNamed else { return nil }
        return reference.label
    }
}

extension NeedsYouEntityRef {
    /// The compared record as a reference; nil for an entity this build does not know. The
    /// server sends most refs as a bare code, so the pill names them itself.
    var recordReference: RecordReference? {
        EntityKey(rawValue: entity.rawValue).map {
            RecordReference(
                entity: $0, id: id, title: displayLabel, qualifier: qualifier.valueIfPresent ?? nil,
                fact: displayFact)
        }
    }
}

/// One compared record as an openable reference chip, or its plain shortcode when the entity is
/// one this build cannot open.
private struct NeedsYouRefChip: View {
    let ref: NeedsYouEntityRef

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            if let reference = ref.recordReference {
                RecordReferenceLink(ref: reference, style: .chip)
            } else {
                Text(ref.displayLabel ?? ref.id)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foreground)
            }
            Text(ref.id)
                .font(.caption.monospaced())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .textSelection(.enabled)
        }
    }
}
