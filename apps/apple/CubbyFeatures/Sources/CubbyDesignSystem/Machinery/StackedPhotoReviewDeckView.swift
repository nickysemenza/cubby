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

package enum ReviewDeckDecision: Hashable {
    case keep, skip, edit
}

/// The swipeable 3D card stack: drag the top card right to Keep or left to Skip, or use the
/// Skip / Edit / Keep buttons (the accessible path). Undo walks back one decision at a time. The
/// hero action, `Accept all N clean`, hands every clean card that was not skipped or sent to
/// Edit back to the caller; flagged cards are excluded and stay for individual review.
package struct StackedPhotoReviewDeckView: View {
    package let cards: [ReviewDeckCard]
    @Binding package var decisions: [String: ReviewDeckDecision]
    /// Opens one card for individual routing.
    package let onEdit: (ReviewDeckCard) -> Void
    /// Accepts the clean batch, in deck order.
    package let onAcceptClean: ([ReviewDeckCard]) -> Void

    package init(
        cards: [ReviewDeckCard], decisions: Binding<[String: ReviewDeckDecision]>,
        onEdit: @escaping (ReviewDeckCard) -> Void, onAcceptClean: @escaping ([ReviewDeckCard]) -> Void
    ) {
        self.cards = cards
        _decisions = decisions
        self.onEdit = onEdit
        self.onAcceptClean = onAcceptClean
    }

    @State private var history: [String] = []
    @State private var drag: CGSize = .zero
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let threshold: CGFloat = 110

    private var remaining: [ReviewDeckCard] { cards.filter { decisions[$0.id] == nil } }
    private var cleanBatch: [ReviewDeckCard] {
        cards.filter { card in
            !card.needsReview && (decisions[card.id] == nil || decisions[card.id] == .keep)
        }
    }
    private var flaggedCount: Int {
        cards.filter { $0.needsReview && decisions[$0.id] != .skip }.count
    }

    package var body: some View {
        VStack(spacing: CubbyTokens.Space.md) {
            progress
            stack
                .frame(maxWidth: .infinity)
                .frame(height: 380)
            actions
            hero
        }
        .padding(CubbyTokens.Space.md)
    }

    // MARK: Progress

    private var progress: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text(
                    remaining.isEmpty
                        ? "All \(cards.count) reviewed"
                        : "\(cards.count - remaining.count + 1) of \(cards.count)"
                )
                .font(.subheadline.weight(.semibold).monospacedDigit())
                Spacer()
                Button("Undo", systemImage: "arrow.uturn.backward", action: undo)
                    .labelStyle(.titleAndIcon)
                    .buttonStyle(.cubbyQuiet)
                    .disabled(history.isEmpty)
                    .keyboardShortcut("z", modifiers: .command)
                    .accessibilityIdentifier("photoDeck.undo")
            }
            HStack(spacing: 3) {
                ForEach(cards) { card in
                    Capsule()
                        .fill(segmentColor(decisions[card.id]))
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

    private var stack: some View {
        ZStack {
            if remaining.isEmpty {
                ContentUnavailableView(
                    "Deck reviewed", systemImage: "checkmark.circle",
                    description: Text("Accept the clean photos, or undo to change a decision."))
            }
            ForEach(Array(remaining.prefix(3).enumerated().reversed()), id: \.element.id) { depth, card in
                cardView(card, depth: depth)
            }
        }
    }

    private func cardView(_ card: ReviewDeckCard, depth: Int) -> some View {
        let isTop = depth == 0
        let offset = isTop ? drag : .zero
        let progress = min(abs(offset.width) / Self.threshold, 1)
        return VStack(alignment: .leading, spacing: 0) {
            Image(decorative: card.preview, scale: 1)
                .resizable()
                .scaledToFill()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
                .overlay(alignment: .top) {
                    if isTop, offset.width != 0 {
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
                    }
                }
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    if let tag = card.tag {
                        Label(tag.title, systemImage: tag.symbol)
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
        .offset(x: offset.width, y: CGFloat(depth) * 14 + (isTop ? offset.height * 0.2 : 0))
        .rotationEffect(.degrees(reduceMotion ? 0 : Double(offset.width / 22)))
        .rotation3DEffect(
            .degrees(reduceMotion ? 0 : Double(depth) * -6), axis: (x: 1, y: 0, z: 0),
            anchor: .bottom, perspective: 0.6
        )
        .zIndex(Double(3 - depth))
        .allowsHitTesting(isTop)
        .gesture(isTop ? dragGesture(for: card) : nil)
        .transition(.asymmetric(insertion: .opacity, removal: .opacity.combined(with: .scale(scale: 0.92))))
        .accessibilityElement(children: .combine)
        .accessibilityHidden(!isTop)
        .accessibilityAction(named: "Keep") { decide(.keep, card) }
        .accessibilityAction(named: "Skip") { decide(.skip, card) }
        .accessibilityAction(named: "Edit") { decide(.edit, card) }
    }

    private func dragGesture(for card: ReviewDeckCard) -> some Gesture {
        DragGesture(minimumDistance: 8)
            .onChanged { drag = $0.translation }
            .onEnded { value in
                let projected = value.predictedEndTranslation.width
                if value.translation.width > Self.threshold || projected > Self.threshold * 2 {
                    decide(.keep, card)
                } else if value.translation.width < -Self.threshold || projected < -Self.threshold * 2 {
                    decide(.skip, card)
                } else {
                    withAnimation(.spring(response: 0.35, dampingFraction: 0.75)) { drag = .zero }
                }
            }
    }

    // MARK: Actions

    private var actions: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            deckButton("Skip", symbol: "xmark", role: .secondary, decision: .skip)
            deckButton("Edit", symbol: "pencil", role: .quiet, decision: .edit)
            deckButton("Keep", symbol: "checkmark", role: .primary, decision: .keep)
        }
        .disabled(remaining.isEmpty)
    }

    private func deckButton(
        _ title: String, symbol: String, role: CubbyButtonStyle.Role, decision: ReviewDeckDecision
    ) -> some View {
        Button {
            if let top = remaining.first { decide(decision, top) }
        } label: {
            Label(title, systemImage: symbol)
        }
        .buttonStyle(.cubby(role, fullWidth: true))
        .accessibilityIdentifier("photoDeck.\(title.lowercased())")
    }

    @ViewBuilder private var hero: some View {
        let clean = cleanBatch
        VStack(spacing: CubbyTokens.Space.xs) {
            Button {
                onAcceptClean(clean)
            } label: {
                Text(clean.count == 1 ? "Accept 1 clean" : "Accept all \(clean.count) clean")
                    .font(.headline)
            }
            .buttonStyle(.cubby(.primary, fullWidth: true))
            .disabled(clean.isEmpty)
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

    private func decide(_ decision: ReviewDeckDecision, _ card: ReviewDeckCard) {
        // The card leaves through its removal transition; the next card starts centred.
        drag = .zero
        withAnimation(
            reduceMotion ? .easeOut(duration: 0.12) : .spring(response: 0.32, dampingFraction: 0.82)
        ) {
            decisions[card.id] = decision
            history.append(card.id)
        }
        if decision == .edit { onEdit(card) }
    }

    private func undo() {
        guard let last = history.popLast() else { return }
        withAnimation(.spring(response: 0.32, dampingFraction: 0.82)) {
            decisions[last] = nil
            drag = .zero
        }
    }
}
