import CubbyKitCore
import Nuke
import NukeUI
import SwiftUI

/// One real record photo in a Summary grid. Never a placeholder illustration.
package struct SummaryPhoto: Identifiable, Hashable {
    package let id: String
    package let url: URL
    package var label: String?
    package var cutoutURL: URL?
    package var isCover: Bool
    package var cutoutIsCover: Bool

    package init(
        id: String, url: URL, label: String? = nil, cutoutURL: URL? = nil,
        isCover: Bool = false, cutoutIsCover: Bool = false
    ) {
        self.id = id
        self.url = url
        self.label = label
        self.cutoutURL = cutoutURL
        self.isCover = isCover
        self.cutoutIsCover = cutoutIsCover
    }
}

/// A compact grid of a record's own photos: one wide plate, two side by side, three across, or a
/// 2×2 whose last tile counts the rest. With no photos it draws nothing, so a record without
/// images never shows an empty frame. Tapping a tile hands its photo to the caller (a gallery).
package struct CompactPhotoGridView: View {
    private let photos: [SummaryPhoto]
    private let onSelect: ((SummaryPhoto, Bool) -> Void)?

    package init(photos: [SummaryPhoto], onSelect: ((SummaryPhoto, Bool) -> Void)? = nil) {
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
        if let cutoutURL = photo.cutoutURL, cutoutURL != photo.url {
            HStack(alignment: .top, spacing: CubbyTokens.Space.xs) {
                preview(photo, url: cutoutURL, ratio: ratio, cutout: true, version: "Cutout · Derived")
                preview(photo, url: photo.url, ratio: ratio, more: more, version: "Original")
            }
            .padding(CubbyTokens.Space.xs)
            .background(CubbyTokens.well, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well))
            .accessibilityElement(children: .contain)
        } else {
            preview(photo, url: photo.url, ratio: ratio, more: more)
        }
    }

    @ViewBuilder private func preview(
        _ photo: SummaryPhoto, url: URL, ratio: CGFloat, more: Int = 0,
        cutout: Bool = false, version: String? = nil
    ) -> some View {
        let isCover = photo.isCover && (photo.cutoutURL == nil || photo.cutoutIsCover == cutout)
        let plate = VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            SummaryPhotoTile(url: url, ratio: ratio, more: more, fitsImage: version != nil)
                .overlay(alignment: .topLeading) {
                    if isCover {
                        Text("Cover")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, CubbyTokens.Space.xs)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(CubbyTokens.well, in: Capsule())
                            .padding(CubbyTokens.Space.xs)
                    }
                }
            if let version {
                Text(version).font(.caption2).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        let label = [photo.label ?? "Photo", version, isCover ? "Cover" : nil]
            .compactMap { $0 }.joined(separator: ", ")
        if let onSelect {
            Button {
                onSelect(photo, cutout)
            } label: {
                plate
            }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
            .accessibilityHint(more > 0 ? "Opens the gallery, \(more) more photos" : "Opens the gallery")
        } else {
            plate.accessibilityLabel(label)
        }
    }
}

/// One cropped photo plate in the well radius, with an optional "+N" scrim on the last tile.
private struct SummaryPhotoTile: View {
    let url: URL
    let ratio: CGFloat
    let more: Int
    let fitsImage: Bool
    @State private var width: CGFloat = 0

    var body: some View {
        Color.clear
            .aspectRatio(ratio, contentMode: .fit)
            .frame(maxWidth: .infinity)
            .overlay { image }
            .overlay {
                if more > 0 {
                    ZStack {
                        CubbyTokens.cta.opacity(0.45)
                        Text("+\(more)")
                            .font(.cubbyHeadline.monospacedDigit())
                            .foregroundStyle(CubbyTokens.onAccent)
                            .padding(.horizontal, CubbyTokens.Space.md)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(CubbyTokens.cta, in: Capsule())
                    }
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
                image.resizable().aspectRatio(contentMode: fitsImage ? .fit : .fill)
            } else {
                CubbyTokens.well
            }
        }
    }

    /// The same Cloudflare-transformed rung as the web client for this rendered width.
    private var request: ImageRequest {
        ImageRequest(url: ImageTransform.transformed(url, renderedWidth: max(width, 160)))
    }
}
