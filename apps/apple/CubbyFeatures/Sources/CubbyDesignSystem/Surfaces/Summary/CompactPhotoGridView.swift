import CubbyKitCore
import Nuke
import NukeUI
import SwiftUI

/// One real record photo in a Summary grid. Never a placeholder illustration.
package struct SummaryPhoto: Identifiable, Hashable {
    package let id: String
    package let url: URL
    package var label: String?

    package init(id: String, url: URL, label: String? = nil) {
        self.id = id
        self.url = url
        self.label = label
    }
}

/// A compact grid of a record's own photos: one wide plate, two side by side, three across, or a
/// 2×2 whose last tile counts the rest. With no photos it draws nothing, so a record without
/// images never shows an empty frame. Tapping a tile hands its photo to the caller (a gallery).
package struct CompactPhotoGridView: View {
    private let photos: [SummaryPhoto]
    private let onSelect: ((SummaryPhoto) -> Void)?

    package init(photos: [SummaryPhoto], onSelect: ((SummaryPhoto) -> Void)? = nil) {
        self.photos = photos
        self.onSelect = onSelect
    }

    private var visible: [SummaryPhoto] { Array(photos.prefix(4)) }
    private var hidden: Int { max(photos.count - 4, 0) }

    package var body: some View {
        if !photos.isEmpty {
            grid
                .accessibilityElement(children: .contain)
                .accessibilityLabel(photos.count == 1 ? "1 photo" : "\(photos.count) photos")
        }
    }

    @ViewBuilder private var grid: some View {
        let spacing = CubbyTokens.Space.xs
        switch visible.count {
        case 1:
            tile(visible[0], ratio: 16 / 9)
        case 2:
            HStack(spacing: spacing) {
                tile(visible[0], ratio: 1)
                tile(visible[1], ratio: 1)
            }
        case 3:
            HStack(spacing: spacing) {
                ForEach(visible) { tile($0, ratio: 1) }
            }
        default:
            Grid(horizontalSpacing: spacing, verticalSpacing: spacing) {
                GridRow {
                    tile(visible[0], ratio: 4 / 3)
                    tile(visible[1], ratio: 4 / 3)
                }
                GridRow {
                    tile(visible[2], ratio: 4 / 3)
                    tile(visible[3], ratio: 4 / 3, more: hidden)
                }
            }
        }
    }

    @ViewBuilder private func tile(_ photo: SummaryPhoto, ratio: CGFloat, more: Int = 0) -> some View {
        let plate = SummaryPhotoTile(photo: photo, ratio: ratio, more: more)
        if let onSelect {
            Button {
                onSelect(photo)
            } label: {
                plate
            }
            .buttonStyle(.plain)
            .accessibilityLabel(photo.label ?? "Photo")
            .accessibilityHint(more > 0 ? "Opens the gallery, \(more) more photos" : "Opens the gallery")
        } else {
            plate.accessibilityLabel(photo.label ?? "Photo")
        }
    }
}

/// One cropped photo plate in the well radius, with an optional "+N" scrim on the last tile.
private struct SummaryPhotoTile: View {
    let photo: SummaryPhoto
    let ratio: CGFloat
    let more: Int
    @State private var width: CGFloat = 0

    var body: some View {
        Color.clear
            .aspectRatio(ratio, contentMode: .fit)
            .frame(maxWidth: .infinity)
            .overlay { image }
            .overlay {
                if more > 0 {
                    Text("+\(more)")
                        .font(.cubbyHeadline.monospacedDigit())
                        .foregroundStyle(CubbyTokens.onAccent)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(CubbyTokens.cta.opacity(0.72))
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous))
            .onGeometryChange(for: CGFloat.self) {
                $0.size.width
            } action: {
                width = $0
            }
    }

    private var image: some View {
        LazyImage(request: request) { state in
            if let image = state.image {
                image.resizable().scaledToFill()
            } else {
                CubbyTokens.well
            }
        }
    }

    /// The same Cloudflare-transformed rung as the web client for this rendered width.
    private var request: ImageRequest {
        ImageRequest(url: ImageTransform.transformed(photo.url, renderedWidth: max(width, 160)))
    }
}
