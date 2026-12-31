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
    @State private var isVisible = false

    var body: some View {
        let cards = shelf.cards[month] ?? []
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text(summary(cards))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if cards.contains(where: { !$0.isLinked }) {
                    Button("Review all") { actions?.onReviewShelf(month) }
                        .buttonStyle(.cubbyQuiet)
                        .accessibilityHint("Opens Assign with these photos")
                        .accessibilityIdentifier("photos.shelf.reviewAll")
                }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            ScrollView(.horizontal) {
                LazyHStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                    ForEach(cards) { card in
                        PhotoMealShelfCard(
                            card: card, isAdding: shelf.adding.contains(card.id),
                            isRowVisible: isVisible, library: library)
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.md)
            }
            .scrollIndicators(.hidden)
            .fixedSize(horizontal: false, vertical: true)
            .onScrollVisibilityChange(threshold: 0.01) { isVisible = $0 }
        }
        .padding(.bottom, CubbyTokens.Space.sm)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("photos.shelf")
    }

    private func summary(_ cards: [PhotoMealCard]) -> String {
        let new = cards.count(where: \.isNew)
        let linked = cards.count(where: \.isLinked)
        let recorded = cards.count - new - linked
        return [
            recorded > 0 ? "\(recorded) meal\(recorded == 1 ? "" : "s") missing a photo" : nil,
            new > 0 ? (recorded > 0 ? "\(new) new" : "\(new) not in Cubby yet") : nil,
            linked > 0 ? "\(linked) meal\(linked == 1 ? "" : "s") to review" : nil,
        ].compactMap(\.self).joined(separator: ", ")
    }
}

private struct PhotoMealShelfCard: View {
    let card: PhotoMealCard
    let isAdding: Bool
    let isRowVisible: Bool
    let library: PhotoLibraryStore
    @Environment(\.photoGridActions) private var actions
    @State private var isVisible = false
    @ScaledMetric(relativeTo: .subheadline) private var width = 172.0

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                actions?.onOpenCard(card)
            } label: {
                HStack(spacing: PhotoPickerGrid.gutter) {
                    if card.photos.isEmpty {
                        CubbyTokens.well.overlay {
                            Image(.image).foregroundStyle(CubbyTokens.foregroundSecondary)
                        }
                    }
                    ForEach(card.photos.prefix(2)) { photo in
                        PhotoMealThumbnail(
                            item: photo, library: library, isVisible: isRowVisible && isVisible
                        )
                        .id(photo)
                    }
                }
                .frame(height: 108)
                .clipped()
                .overlay(alignment: .bottomTrailing) {
                    if card.photos.count > 2 {
                        PhotoCountPill(count: card.photos.count).padding(CubbyTokens.Space.xs)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(card.isLinked ? "Review \(card.title)" : "Review photos for \(card.title)")
            .accessibilityValue(card.isLinked ? Text("") : Text("\(card.photos.count) photos"))
            .accessibilityIdentifier("photos.shelf.open")
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(card.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                Text(taken.joined(separator: "\n"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2, reservesSpace: true)
                    .minimumScaleFactor(0.8)
                Button {
                    if card.restaurant.requiresChoice || (card.isLinked && !card.canLink) {
                        actions?.onOpenCard(card)
                    } else {
                        actions?.onAddCard(card, card)
                    }
                } label: {
                    Text(isAdding ? "Adding…" : actionTitle).lineLimit(1)
                }
                .buttonStyle(.cubby(card.isNew ? .quiet : .primary, fullWidth: true))
                .disabled(isAdding)
                .accessibilityLabel("\(actionTitle): \(card.title), \(taken.joined(separator: ", "))")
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
        .onScrollVisibilityChange(threshold: 0.01) { isVisible = $0 }
        .accessibilityElement(children: .contain)
    }

    private var actionTitle: String {
        if card.restaurant.requiresChoice { return "Review" }
        if let title = card.linkActionTitle { return title }
        if card.isNew { return "Create meal" }
        return card.photos.count == 1 ? "Add photo" : "Add \(card.photos.count) photos"
    }

    private var taken: [String] {
        // An unnamed new meal already says its slot in the title.
        let date = [card.isNew && card.venue == nil ? nil : card.slotLabel, card.dateLabel(as: .monthDay)]
            .compactMap(\.self).joined(separator: ", ")
        let time = card.photos.first?.creationDate.map { card.clockLabel($0) }
        return [date, time].compactMap(\.self)
    }
}

private struct PhotoCountPill: View {
    let count: Int

    var body: some View {
        Text(count, format: .number)
            .font(.caption2.weight(.semibold).monospacedDigit())
            .foregroundStyle(CubbyTokens.onAccent)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(CubbyTokens.cta, in: .capsule)
            .accessibilityLabel("\(count) photos")
    }
}

/// A display-only frame shared by shelf cards and their review sheet.
struct PhotoMealThumbnail: View {
    let item: PhotoGridAssetItem
    let library: PhotoLibraryStore?
    let isVisible: Bool
    @Environment(\.displayScale) private var displayScale
    @State private var pixelSize = 0
    @State private var image: CGImage?

    var body: some View {
        let scale = displayScale
        CubbyTokens.well
            .overlay {
                if let image {
                    Image(decorative: image, scale: 1).resizable().scaledToFill()
                } else {
                    Image(.image).foregroundStyle(CubbyTokens.foregroundSecondary)
                }
            }
            .clipped()
            .accessibilityHidden(true)
            .onGeometryChange(for: Int.self) { geometry in
                let size = geometry.size
                let pixels = PhotoThumbnailKey.pixelSize(points: max(size.width, size.height), scale: scale)
                return PhotoThumbnailKey.bucket(for: pixels)
            } action: {
                pixelSize = $0
            }
            .task(id: isVisible ? pixelSize : 0) {
                guard isVisible, pixelSize > 0, let library else { return }
                await load(from: library, size: pixelSize)
            }
    }

    private func load(from library: PhotoLibraryStore, size: Int) async {
        // PhotoKit's opportunistic request yields any quick local frame while iCloud
        // retrieves the final one. A separate local-only request could hold up that upgrade.
        do {
            let frame = try await library.gridThumbnail(for: item, pixelSize: size, network: true) {
                preview in
                if !Task.isCancelled, image == nil { image = preview }
            }
            try Task.checkCancellation()
            image = frame
        } catch {
            // Keep the preview when PhotoKit can't retrieve the final frame.
        }
    }
}

extension PhotoMealCard {
    func dateLabel(as preset: DatePresentation.Preset) -> String? {
        PlainDate(rawValue: day).date(in: timeZone).map {
            DatePresentation.format($0, as: preset, timeZone: timeZone)
        }
    }

    func clock(_ date: Date) -> String {
        DatePresentation.format(date, as: .clock, timeZone: timeZone)
    }

    /// The time, naming its zone when the household's clock read differently.
    func clockLabel(_ date: Date) -> String {
        let clock = clock(date)
        guard timeZone.secondsFromGMT(for: date) != HouseholdDay.timeZone.secondsFromGMT(for: date)
        else { return clock }
        return "\(clock) \(timeZone.abbreviation(for: date) ?? timeZone.identifier)"
    }
}
