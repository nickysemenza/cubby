import CubbyKit
import Nuke
import NukeUI
import SwiftUI

/// A cover image in a 6pt rounded rect with a hairline. A record's own emoji replaces any cover;
/// otherwise the placeholder is inset tone plus the entity's own glyph, so a row without a photo
/// still says what kind of record it is.
///
/// Every cover URL is a public R2 URL (`EntityRow.imageURL`'s doc comment) — no auth header, so
/// Nuke's default `DataLoader` (its own ephemeral `URLSession`, not `URLSession.cubbyShared`)
/// fetches it without credentials.
struct Thumb: View {
    let url: URL?
    var localImage: CGImage? = nil
    var size: CGFloat = 56
    var width: CGFloat? = nil
    var height: CGFloat? = nil
    var symbol: String = "photo"
    var emoji: String? = nil
    var contentMode: ContentMode = .fit
    var isUploading = false

    @Environment(\.displayScale) private var displayScale
    @ScaledMetric(relativeTo: .body) private var glyphScale: CGFloat = 1
    @Environment(\.colorScheme) private var colorScheme
    @State private var useCanonicalURL = false

    private var frameWidth: CGFloat { width ?? size }
    private var frameHeight: CGFloat { height ?? size }

    var body: some View {
        RoundedRectangle(cornerRadius: FieldGuideTokens.radiusControl)
            .fill(FieldGuideTokens.inset)
            .overlay {
                if let emoji, !emoji.isEmpty {
                    glyph
                } else if let localImage {
                    Image(localImage, scale: 1, label: Text(""))
                        .resizable()
                        .aspectRatio(contentMode: contentMode)
                        .frame(width: frameWidth, height: frameHeight)
                        .clipped()
                } else if let url {
                    LazyImage(request: request(for: url, transformed: !useCanonicalURL)) { state in
                        if let image = state.image {
                            image
                                .resizable()
                                .aspectRatio(contentMode: contentMode)
                                .frame(width: frameWidth, height: frameHeight)
                                .clipped()
                        } else {
                            glyph
                        }
                    }
                    .onCompletion { result in
                        if case .failure = result, !useCanonicalURL {
                            useCanonicalURL = true
                        }
                    }
                } else {
                    glyph
                }
            }
            .overlay {
                if isUploading {
                    ZStack {
                        Color.black.opacity(0.28)
                        ProgressView()
                            .controlSize(.small)
                            .tint(.white)
                    }
                }
            }
            .overlay(
                RoundedRectangle(cornerRadius: FieldGuideTokens.radiusControl)
                    .strokeBorder(
                        (url == nil && localImage == nil) || emoji?.isEmpty == false
                            ? FieldGuideTokens.hairline
                            : (colorScheme == .dark ? Color.white : Color.black).opacity(0.1),
                        lineWidth: 1 / displayScale)
            )
            .clipShape(RoundedRectangle(cornerRadius: FieldGuideTokens.radiusControl))
            .frame(width: frameWidth, height: frameHeight)
            .accessibilityHidden(true)
            .onChange(of: url) {
                useCanonicalURL = false
            }
    }

    /// Fetches the Cloudflare-transformed rung for this rendered width (the same URL the web
    /// mints, so both clients share one edge-cache entry), then downsizes that rung to the thumb's
    /// actual pixel size so the decoded bitmap never exceeds what is drawn.
    private func request(for url: URL, transformed: Bool) -> ImageRequest {
        let pixelWidth = frameWidth * displayScale
        let pixelHeight = frameHeight * displayScale
        return ImageRequest(
            url: transformed
                ? ImageTransform.transformed(url, renderedWidth: max(frameWidth, frameHeight)) : url,
            processors: [
                ImageProcessors.Resize(
                    size: CGSize(width: pixelWidth, height: pixelHeight), unit: .pixels,
                    contentMode: contentMode == .fill ? .aspectFill : .aspectFit)
            ])
    }

    /// The fallback glyph grows with Dynamic Type but stays inside the fixed thumbnail slot.
    private var glyphSize: CGFloat { min(size * 0.34 * glyphScale, size * 0.6) }

    @ViewBuilder private var glyph: some View {
        Group {
            if let emoji, !emoji.isEmpty {
                Text(emoji).font(.system(size: glyphSize))
            } else {
                Image(systemName: symbol.isEmpty ? "square.dashed" : symbol)
                    .font(.system(size: glyphSize))
            }
        }.foregroundStyle(FieldGuideTokens.graphiteSecondary)
    }
}
