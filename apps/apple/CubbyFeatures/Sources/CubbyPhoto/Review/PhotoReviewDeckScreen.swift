import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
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

    package init(batch: PhotoDeckBatch, onFinish: @escaping (PhotoDeckOutcome) -> Void) {
        self.batch = batch
        self.onFinish = onFinish
    }

    @Environment(\.dismiss) private var dismiss
    @State private var decisions: [String: ReviewDeckDecision] = [:]

    private var cards: [ReviewDeckCard] {
        batch.items.map { item in
            let tag = batch.tags[item.id]
            let conflict = item.existingImageID != nil
            return ReviewDeckCard(
                id: item.id, preview: item.preview,
                title: tag.map { "\($0.title) photo" } ?? "Photo",
                subtitle: item.capturedAt?.formatted(date: .abbreviated, time: .shortened),
                tag: tag,
                needsReview: conflict,
                reviewReason: conflict ? "Already in Cubby" : nil)
        }
    }

    private var individual: [PhotoSelectionItem] {
        let flagged = Set(cards.filter { $0.needsReview }.map(\.id))
        return batch.items.filter { item in
            let decision = decisions[item.id]
            return decision == .edit || (flagged.contains(item.id) && decision != .skip)
        }
    }

    package var body: some View {
        NavigationStack {
            ScrollView {
                StackedPhotoReviewDeckView(
                    cards: cards, decisions: $decisions,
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
                    Button("Reset") { decisions = [:] }
                        .disabled(decisions.isEmpty)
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
