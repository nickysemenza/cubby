import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// One month's meal shelf, under its month header: a card per sitting, each a tap from its meal.
/// Reads the shelf itself, so new cards never re-render the grid around it.
struct PhotoMealShelfRow: View {
    let month: Date
    let shelf: PhotoMealShelfModel
    let library: PhotoLibraryStore
    @Environment(\.photoGridActions) private var actions

    var body: some View {
        let cards = shelf.cards[month] ?? []
        // Only a recorded meal's time runs to a second line, and its row's buttons should align.
        let hasRecorded = cards.contains { !$0.isNew }
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text(summary(cards))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("Review all") { actions?.onReviewShelf(month) }
                    .buttonStyle(.cubbyQuiet)
                    .accessibilityHint("Opens Assign with these photos")
                    .accessibilityIdentifier("photos.shelf.reviewAll")
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            ScrollView(.horizontal) {
                LazyHStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                    ForEach(cards) { card in
                        PhotoMealShelfCard(
                            card: card, reservesSecondLine: hasRecorded,
                            isAdding: shelf.adding.contains(card.id), library: library)
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.md)
            }
            .scrollIndicators(.hidden)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.bottom, CubbyTokens.Space.sm)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("photos.shelf")
    }

    private func summary(_ cards: [PhotoMealCard]) -> String {
        let new = cards.count(where: \.isNew)
        let recorded = cards.count - new
        return [
            recorded > 0 ? "\(recorded) meal\(recorded == 1 ? "" : "s") missing a photo" : nil,
            new > 0 ? (recorded > 0 ? "\(new) new" : "\(new) not in Cubby yet") : nil,
        ].compactMap(\.self).joined(separator: ", ")
    }
}

private struct PhotoMealShelfCard: View {
    let card: PhotoMealCard
    let reservesSecondLine: Bool
    let isAdding: Bool
    let library: PhotoLibraryStore
    @Environment(\.photoGridActions) private var actions
    static let baseWidth = 172.0
    @ScaledMetric(relativeTo: .subheadline) private var width = baseWidth

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: PhotoPickerGrid.gutter) {
                let shown = card.photos.prefix(2)
                ForEach(shown) { photo in
                    Button {
                        actions?.onPreview(photo.id)
                    } label: {
                        PhotoMealShelfThumbnail(item: photo, library: library)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Photo for \(card.title)")
                    .accessibilityHint("Opens the photo")
                }
            }
            .frame(height: 108)
            .clipped()
            .overlay(alignment: .bottomTrailing) {
                if card.photos.count > 2 {
                    PhotoCountPill(count: card.photos.count).padding(CubbyTokens.Space.xs)
                }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(card.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                Text(taken)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2, reservesSpace: reservesSecondLine)
                Button {
                    actions?.onAddCard(card)
                } label: {
                    Text(isAdding ? "Adding…" : actionTitle)
                }
                .buttonStyle(.cubby(card.isNew ? .quiet : .primary, fullWidth: true))
                .disabled(isAdding)
                .accessibilityLabel("\(actionTitle): \(card.title), \(taken)")
                .accessibilityIdentifier("photos.shelf.add")
            }
            .padding(CubbyTokens.Space.sm)
        }
        .frame(width: width)
        .background(CubbyTokens.surface)
        .clipShape(.rect(cornerRadius: CubbyTokens.Radius.sheet))
        .overlay {
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet)
                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
        }
        .accessibilityElement(children: .contain)
    }

    private var actionTitle: String {
        if card.isNew { return "Create meal" }
        return card.photos.count == 1 ? "Add photo" : "Add \(card.photos.count) photos"
    }

    /// The meal's slot, unless the title says it, then when the first photo was taken.
    private var taken: String {
        let time = card.photos.first?.creationDate.map { DatePresentation.absolute($0) }
        return [card.isNew ? nil : card.slotLabel, time].compactMap(\.self).joined(separator: ", ")
    }
}

private struct PhotoCountPill: View {
    let count: Int

    var body: some View {
        Text(count, format: .number)
            .font(.caption2.weight(.semibold).monospacedDigit())
            .foregroundStyle(.white)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(.black.opacity(0.68), in: .capsule)
            .accessibilityLabel("\(count) photos")
    }
}

private struct PhotoMealShelfThumbnail: View {
    let item: PhotoGridAssetItem
    let library: PhotoLibraryStore
    @Environment(\.displayScale) private var displayScale
    @State private var image: CGImage?

    var body: some View {
        CubbyTokens.well
            .overlay {
                if let image { Image(decorative: image, scale: 1).resizable().scaledToFill() }
            }
            .clipped()
            .contentShape(Rectangle())
            .task(id: item) {
                let pixelSize = Int((PhotoMealShelfCard.baseWidth * displayScale).rounded(.up))
                do {
                    image = try await library.gridThumbnail(for: item, pixelSize: pixelSize) { degraded in
                        if image == nil { image = degraded }
                    }
                } catch {
                    // Requests stay on the device, so an iCloud-only photo keeps its small preview.
                }
            }
    }
}
