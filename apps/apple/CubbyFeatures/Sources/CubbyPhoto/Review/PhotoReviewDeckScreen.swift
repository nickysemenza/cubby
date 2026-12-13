import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// A burst waiting for the Stacked Photo Review Deck.
package struct PhotoDeckBatch: Identifiable {
    package let id = UUID()
    package let items: [PhotoSelectionItem]
    package var tags: [String: CaptureTag] = [:]

    package init(items: [PhotoSelectionItem], tags: [String: CaptureTag] = [:]) {
        self.items = items
        self.tags = tags
    }
}

/// What the deck hands back: the clean batch for the shared import review, and the photos that
/// must be routed one at a time (sent to Edit, or flagged as a conflict).
package struct PhotoDeckOutcome {
    package let clean: [PhotoSelectionItem]
    package let individual: [PhotoSelectionItem]

    package init(clean: [PhotoSelectionItem], individual: [PhotoSelectionItem]) {
        self.clean = clean
        self.individual = individual
    }
}

/// The Stacked Photo Review Deck over a capture burst. Keep, Skip and Edit only sort the burst;
/// nothing is written here. `Accept all N clean` passes the clean photos to the real
/// `PhotoImportManifest` review, whose atomic `commit` is the only write, and queues flagged and
/// edited photos for individual routing after it.
package struct PhotoReviewDeckScreen: View {
    package let batch: PhotoDeckBatch
    package let onFinish: (PhotoDeckOutcome) -> Void
    private let cards: [ReviewDeckCard]

    package init(batch: PhotoDeckBatch, onFinish: @escaping (PhotoDeckOutcome) -> Void) {
        self.batch = batch
        self.onFinish = onFinish
        cards = Self.cards(for: batch)
        _ledger = State(initialValue: ReviewDeckLedger(cards: cards))
    }

    @Environment(\.dismiss) private var dismiss
    /// Decisions and their undo history together, so Reset clears both at once.
    @State private var ledger: ReviewDeckLedger
    /// The top card is being swiped, so the page stops scrolling under it.
    @State private var deckDragging = false

    private static func cards(for batch: PhotoDeckBatch) -> [ReviewDeckCard] {
        batch.items.map { item in
            let tag = batch.tags[item.id]
            let conflict = item.existingImageID != nil
            return ReviewDeckCard(
                id: item.id, preview: item.preview,
                title: tag.map { "\($0.title) photo" } ?? "Photo",
                // display-format-ok: camera time
                subtitle: item.capturedAt?.formatted(date: .abbreviated, time: .shortened),
                tag: tag,
                needsReview: conflict,
                reviewReason: conflict ? "Already in Cubby" : nil)
        }
    }

    private var individual: [PhotoSelectionItem] {
        let ids = Set(ledger.individual)
        return batch.items.filter { ids.contains($0.id) }
    }

    package var body: some View {
        let individual = individual
        NavigationStack {
            ScrollView {
                StackedPhotoReviewDeckView(
                    cards: cards, ledger: $ledger,
                    onEdit: { _ in },
                    onAcceptClean: { clean in
                        let ids = Set(clean.map(\.id))
                        finish(clean: batch.items.filter { ids.contains($0.id) })
                    })
                if !individual.isEmpty {
                    Button("Route \(individual.count) individually") {
                        finish(clean: [])
                    }
                    .buttonStyle(.cubbySecondary)
                    .accessibilityIdentifier("photoDeck.individual")
                }
            }
            .scrollDisabled(deckDragging)
            .scrollBounceBehavior(.basedOnSize)
            .onPreferenceChange(ReviewDeckDraggingKey.self) { deckDragging = $0 }
            .background(CubbyTokens.canvas)
            .navigationTitle("Review captures")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Camera") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("Reset") { ledger.reset() }
                        .disabled(ledger.isPristine)
                }
            }
        }
        .presentationDetents([.large])
    }

    private func finish(clean: [PhotoSelectionItem]) {
        onFinish(PhotoDeckOutcome(clean: clean, individual: individual))
        dismiss()
    }
}
