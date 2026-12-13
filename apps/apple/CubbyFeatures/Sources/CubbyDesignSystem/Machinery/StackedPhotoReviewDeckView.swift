import CubbyKitCore
import SwiftUI

/// One photo in the review deck.
package struct ReviewDeckCard: Identifiable, Hashable {
    package let id: String
    package let preview: CGImage
    package var title: String
    package var subtitle: String? = nil
    package var tag: CaptureTag? = nil
    /// Low confidence or a conflict (an existing match, a duplicate): never part of the
    /// "Accept all clean" batch, so it stays routed for individual review.
    package var needsReview = false
    package var reviewReason: String? = nil

    package init(
        id: String, preview: CGImage, title: String, subtitle: String? = nil, tag: CaptureTag? = nil,
        needsReview: Bool = false, reviewReason: String? = nil
    ) {
        self.id = id
        self.preview = preview
        self.title = title
        self.subtitle = subtitle
        self.tag = tag
        self.needsReview = needsReview
        self.reviewReason = reviewReason
    }

    package static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
    package func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

package extension ReviewDeckLedger {
    /// A fresh ledger over these cards, in deck order.
    init(cards: [ReviewDeckCard]) {
        self.init(order: cards.map(\.id), flagged: Set(cards.filter(\.needsReview).map(\.id)))
    }
}

/// The swipeable 3D card stack: drag the top card right to Keep or left to Skip, or use the
/// Skip / Edit / Keep buttons (the accessible path). Undo walks back one decision at a time. The
/// hero action, `Accept all N clean`, hands every clean card that was not skipped or sent to
/// Edit back to the caller; flagged cards are excluded and stay for individual review.
package struct StackedPhotoReviewDeckView: View {
    package let cards: [ReviewDeckCard]
    @Binding package var ledger: ReviewDeckLedger
    /// Opens one card for individual routing.
    package let onEdit: (ReviewDeckCard) -> Void
    /// Accepts the clean batch, in deck order.
    package let onAcceptClean: ([ReviewDeckCard]) -> Void

    package init(
        cards: [ReviewDeckCard], ledger: Binding<ReviewDeckLedger>,
        onEdit: @escaping (ReviewDeckCard) -> Void, onAcceptClean: @escaping ([ReviewDeckCard]) -> Void
    ) {
        self.cards = cards
        _ledger = ledger
        self.onEdit = onEdit
        self.onAcceptClean = onAcceptClean
    }

    /// Which way the last decided card leaves (or an undone card returns). A reference, so the
    /// removal transition reads the decision made in the same update that removed the card.
    @State private var exit = DeckExit()
    @AccessibilityFocusState private var focus: DeckFocus?
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var reduceMotion: Bool { systemReduceMotion || previewReduceMotion }

    package var body: some View {
        let byID = Dictionary(cards.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let remaining = ledger.remaining.compactMap { byID[$0] }
        VStack(spacing: CubbyTokens.Space.md) {
            progress(remaining: remaining)
            stack(remaining: remaining)
                .frame(maxWidth: .infinity)
                .frame(height: 380)
            actions(top: remaining.first)
            hero(clean: ledger.cleanBatch.compactMap { byID[$0] })
        }
        .padding(CubbyTokens.Space.md)
    }

    private func position(of remaining: [ReviewDeckCard]) -> Int {
        cards.count - remaining.count + 1
    }

    // MARK: Progress

    private func progress(remaining: [ReviewDeckCard]) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text(
                    remaining.isEmpty
                        ? "All \(cards.count) reviewed"
                        : "\(position(of: remaining)) of \(cards.count)"
                )
                .font(.subheadline.weight(.semibold).monospacedDigit())
                Spacer()
                Button("Undo", systemImage: CubbyIcon.undo.systemName, action: undo)
                    .labelStyle(.titleAndIcon)
                    .buttonStyle(.cubbyQuiet)
                    .disabled(!ledger.canUndo)
                    .keyboardShortcut("z", modifiers: .command)
                    .accessibilityIdentifier("photoDeck.undo")
            }
            HStack(spacing: 3) {
                ForEach(ledger.order, id: \.self) { id in
                    Capsule()
                        .fill(segmentColor(ledger[id]))
                        .frame(height: 4)
                }
            }
            .accessibilityHidden(true)
        }
    }

    private func segmentColor(_ decision: ReviewDeckDecision?) -> Color {
        switch decision {
        case .keep: CubbyTokens.positive
        case .skip: CubbyTokens.hairlineStrong
        case .edit: CubbyTokens.warning
        case nil: CubbyTokens.well
        }
    }

    // MARK: Stack

    private func stack(remaining: [ReviewDeckCard]) -> some View {
        let total = cards.count
        let first = position(of: remaining)
        return ZStack {
            if remaining.isEmpty {
                ContentUnavailableView(
                    "Deck reviewed", systemImage: CubbyIcon.approve.systemName,
                    description: Text("Accept the clean photos, or undo to change a decision."))
            }
            ForEach(Array(remaining.prefix(3).enumerated().reversed()), id: \.element.id) { depth, card in
                DeckCard(
                    card: card, depth: depth, position: first + depth, total: total,
                    focus: $focus, onDecide: { decide($0, card) }
                )
                .transition(DeckTransition(exit: exit, depth: depth, reduceMotion: reduceMotion))
                .zIndex(Double(3 - depth))
            }
        }
    }

    // MARK: Actions

    private func actions(top: ReviewDeckCard?) -> some View {
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: CubbyTokens.Space.sm))
            : AnyLayout(HStackLayout(spacing: CubbyTokens.Space.sm))
        return layout {
            deckButton("Skip", symbol: .close, role: .secondary, decision: .skip, top: top)
            deckButton("Edit", symbol: .edit, role: .quiet, decision: .edit, top: top)
            deckButton("Keep", symbol: .check, role: .primary, decision: .keep, top: top)
        }
        .disabled(top == nil)
    }

    private func deckButton(
        _ title: String, symbol: CubbyIcon, role: CubbyButtonStyle.Role, decision: ReviewDeckDecision,
        top: ReviewDeckCard?
    ) -> some View {
        Button {
            if let top { decide(decision, top) }
        } label: {
            Label(title, icon: symbol)
        }
        .buttonStyle(.cubby(role, fullWidth: true))
        .accessibilityIdentifier("photoDeck.\(title.lowercased())")
    }

    private func hero(clean: [ReviewDeckCard]) -> some View {
        let flaggedCount = ledger.flaggedCount
        return VStack(spacing: CubbyTokens.Space.xs) {
            Button {
                onAcceptClean(clean)
            } label: {
                Text(clean.count == 1 ? "Accept 1 clean" : "Accept all \(clean.count) clean")
                    .font(.headline)
            }
            .buttonStyle(.cubby(.primary, fullWidth: true))
            .disabled(clean.isEmpty)
            .accessibilityFocused($focus, equals: .acceptClean)
            .accessibilityIdentifier("photoDeck.acceptClean")
            if flaggedCount > 0 {
                Text(
                    "\(flaggedCount) flagged \(flaggedCount == 1 ? "photo stays" : "photos stay") for individual review"
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    // MARK: Decisions

    private var deckAnimation: Animation {
        reduceMotion ? .easeOut(duration: 0.12) : .spring(response: 0.32, dampingFraction: 0.82)
    }

    private func decide(_ decision: ReviewDeckDecision, _ card: ReviewDeckCard) {
        guard ledger[card.id] == nil else { return }
        exit.decision = decision
        withAnimation(deckAnimation) {
            ledger.record(decision, for: card.id)
        }
        if decision == .edit { onEdit(card) }
        announce(decision.announcement)
    }

    private func undo() {
        guard let last = ledger.history.last else { return }
        exit.decision = ledger[last] ?? .keep
        withAnimation(deckAnimation) {
            _ = ledger.undo()
        }
        announce("Undid. \(cards.first(where: { $0.id == last })?.title ?? "Photo") is back on top")
    }

    /// Speaks the outcome, then moves VoiceOver to the new top card (or to Accept once the deck
    /// is empty) so the next decision starts where the reader already is.
    private func announce(_ message: String) {
        let remaining = ledger.remaining
        let progress =
            remaining.isEmpty
            ? "All \(cards.count) reviewed"
            : "\(cards.count - remaining.count + 1) of \(cards.count)"
        AccessibilityNotification.Announcement("\(message). \(progress)").post()
        focus = remaining.first.map(DeckFocus.card) ?? .acceptClean
    }
}

private enum DeckFocus: Hashable {
    case card(String)
    case acceptClean
}

private extension ReviewDeckDecision {
    var announcement: String {
        switch self {
        case .keep: "Kept"
        case .skip: "Skipped"
        case .edit: "Sent to Edit"
        }
    }
}

/// The last decision, read by the removal transition at the moment the card leaves. Deliberately
/// not observable: changing it must never re-render the deck.
@MainActor
private final class DeckExit {
    var decision: ReviewDeckDecision = .keep
}

/// Keep leaves (and an undone Keep returns) off the trailing edge, Skip off the leading edge, and
/// Edit lifts away in place. Cards entering at the back of the stack only fade in. Reduce Motion
/// keeps every change to a fade.
private struct DeckTransition: Transition {
    let exit: DeckExit
    let depth: Int
    let reduceMotion: Bool

    func body(content: Content, phase: TransitionPhase) -> some View {
        let moving = !phase.isIdentity && !reduceMotion && depth == 0
        let direction: CGFloat =
            switch exit.decision {
            case .keep: 1
            case .skip: -1
            case .edit: 0
            }
        content
            .opacity(phase.isIdentity ? 1 : 0)
            .scaleEffect(moving && direction == 0 ? 0.92 : 1)
            .offset(x: moving ? direction * 480 : 0)
            .rotationEffect(.degrees(moving ? Double(direction) * 14 : 0))
    }
}

/// One card in the stack. Only the top card takes the drag, and the drag lives in this view's
/// `@GestureState`, so a drag frame re-renders this card alone and a cancelled or interrupted
/// gesture snaps back without any bookkeeping.
private struct DeckCard: View {
    let card: ReviewDeckCard
    let depth: Int
    let position: Int
    let total: Int
    let focus: AccessibilityFocusState<DeckFocus?>.Binding
    let onDecide: (ReviewDeckDecision) -> Void

    @GestureState(resetTransaction: Transaction(animation: .spring(response: 0.35, dampingFraction: 0.75)))
    private var drag: CGSize = .zero
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion

    private var reduceMotion: Bool { systemReduceMotion || previewReduceMotion }

    private static let threshold: CGFloat = 110
    private static let flingVelocity: CGFloat = 700

    private var isTop: Bool { depth == 0 }

    var body: some View {
        let offset = isTop ? drag : .zero
        let progress = min(abs(offset.width) / Self.threshold, 1)
        VStack(alignment: .leading, spacing: 0) {
            Image(decorative: card.preview, scale: 1)
                .resizable()
                .scaledToFill()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
                .overlay(alignment: .top) {
                    if offset.width != 0 {
                        Text(offset.width > 0 ? "KEEP" : "SKIP")
                            .font(.headline.weight(.heavy))
                            .foregroundStyle(
                                offset.width > 0 ? CubbyTokens.positive : CubbyTokens.destructive
                            )
                            .padding(.horizontal, CubbyTokens.Space.md)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(.regularMaterial, in: Capsule())
                            .opacity(progress)
                            .padding(CubbyTokens.Space.md)
                            .accessibilityHidden(true)
                    }
                }
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    if let tag = card.tag {
                        Label(tag.title, icon: tag.symbol)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    Spacer()
                    if card.needsReview {
                        StatusPill(text: card.reviewReason ?? "Needs review", tone: .warning)
                    }
                }
                Text(card.title).font(.cubbyTitle).lineLimit(1)
                if let subtitle = card.subtitle {
                    Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .padding(CubbyTokens.Space.md)
            .background(CubbyTokens.surface)
        }
        .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray, style: .continuous)
                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
        )
        .shadow(color: .black.opacity(isTop ? 0.16 : 0.08), radius: isTop ? 14 : 6, y: isTop ? 8 : 3)
        .scaleEffect(1 - CGFloat(depth) * 0.05)
        .offset(x: offset.width, y: CGFloat(depth) * 14 + offset.height * 0.2)
        .rotationEffect(.degrees(reduceMotion ? 0 : Double(offset.width / 22)))
        .rotation3DEffect(
            .degrees(reduceMotion ? 0 : Double(depth) * -6), axis: (x: 1, y: 0, z: 0),
            anchor: .bottom, perspective: 0.6
        )
        .allowsHitTesting(isTop)
        .gesture(dragGesture, isEnabled: isTop)
        .preference(key: ReviewDeckDraggingKey.self, value: isTop && drag != .zero)
        .accessibilityElement(children: .combine)
        .accessibilityHidden(!isTop)
        .accessibilityValue("\(position) of \(total)")
        .accessibilityHint("Swipe right to keep or left to skip, or use the actions")
        .accessibilityFocused(focus, equals: .card(card.id))
        .accessibilityAction(named: "Keep") { onDecide(.keep) }
        .accessibilityAction(named: "Skip") { onDecide(.skip) }
        .accessibilityAction(named: "Edit") { onDecide(.edit) }
    }

    private var dragGesture: some Gesture {
        DragGesture(minimumDistance: 8)
            .updating($drag) { value, state, _ in
                // Only a mostly horizontal drag moves the card; a vertical one belongs to scrolling.
                guard state != .zero || abs(value.translation.width) > abs(value.translation.height) else {
                    return
                }
                state = value.translation
            }
            .onEnded { value in
                let distance = value.translation.width
                let velocity = value.velocity.width
                guard abs(distance) > abs(value.translation.height) else { return }
                if distance > Self.threshold || (distance > 0 && velocity > Self.flingVelocity) {
                    onDecide(.keep)
                } else if distance < -Self.threshold || (distance < 0 && velocity < -Self.flingVelocity) {
                    onDecide(.skip)
                }
            }
    }
}

/// True while the top card is being dragged, so an enclosing `ScrollView` can stop scrolling
/// vertically under the horizontal swipe.
package struct ReviewDeckDraggingKey: PreferenceKey {
    package static let defaultValue = false
    package static func reduce(value: inout Bool, nextValue: () -> Bool) {
        value = value || nextValue()
    }
}
