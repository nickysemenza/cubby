import CubbyKitCore
import Nuke
import NukeUI
import SwiftUI

/// A cover image in a `radiusControl` (8pt) continuous rounded rect with a hairline. A record's own emoji replaces any cover;
/// otherwise the placeholder is inset tone plus the entity's own glyph, so a row without a photo
/// still says what kind of record it is.
///
/// Every cover URL is a public R2 URL (`EntityRow.imageURL`'s doc comment) — no auth header, so
/// Nuke's default `DataLoader` (its own ephemeral `URLSession`, not `URLSession.cubbyShared`)
/// fetches it without credentials.
package struct MediaCover: View {
    package let url: URL?
    package var localImage: CGImage? = nil
    package var size: CGFloat = 56
    package var width: CGFloat? = nil
    package var height: CGFloat? = nil
    package var symbol: CubbyIcon = .image
    package var emoji: String? = nil
    package var contentMode: ContentMode = .fit
    package var isUploading = false
    /// Notified once the image (and any canonical fallback retry) fails to load.
    package var onImageError: (() -> Void)? = nil

    @Environment(\.displayScale) private var displayScale
    @ScaledMetric(relativeTo: .body) private var glyphScale: CGFloat = 1
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.logoPlate) private var logoPlate
    @State private var useCanonicalURL = false

    package init(
        url: URL?,
        localImage: CGImage? = nil,
        size: CGFloat = 56,
        width: CGFloat? = nil,
        height: CGFloat? = nil,
        symbol: CubbyIcon = .image,
        emoji: String? = nil,
        contentMode: ContentMode = .fit,
        isUploading: Bool = false,
        onImageError: (() -> Void)? = nil
    ) {
        self.url = url
        self.localImage = localImage
        self.size = size
        self.width = width
        self.height = height
        self.symbol = symbol
        self.emoji = emoji
        self.contentMode = contentMode
        self.isUploading = isUploading
        self.onImageError = onImageError
    }

    private var frameWidth: CGFloat { width ?? size }
    private var frameHeight: CGFloat { height ?? size }

    /// A logo on a light plate in dark mode: black wordmarks on transparent PNGs otherwise vanish
    /// into the dark inset. Fitted with a small margin, as a logo tile, never cropped.
    private var plated: Bool {
        logoPlate && colorScheme == .dark && (url != nil || localImage != nil)
            && (emoji?.isEmpty ?? true)
    }
    private var imageMode: ContentMode { plated ? .fit : contentMode }
    private var platePadding: CGFloat { plated ? min(frameWidth, frameHeight) * 0.1 : 0 }

    package var body: some View {
        RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
            .fill(plated ? CubbyTokens.mediaPlate : CubbyTokens.well)
            .overlay {
                if let emoji, !emoji.isEmpty {
                    glyph
                } else if let localImage {
                    renderedImage(Image(localImage, scale: 1, label: Text("")))
                } else if let url {
                    LazyImage(request: request(for: url, transformed: !useCanonicalURL)) { state in
                        if let image = state.image {
                            renderedImage(image)
                        } else {
                            glyph
                        }
                    }
                    .onCompletion { result in
                        if case .failure = result {
                            let transformedURL = ImageTransform.transformed(
                                url, renderedWidth: max(frameWidth, frameHeight))
                            if !useCanonicalURL && transformedURL != url {
                                useCanonicalURL = true
                            } else {
                                onImageError?()
                            }
                        }
                    }
                } else {
                    glyph
                }
            }
            .overlay {
                if isUploading {
                    ZStack {
                        // token-ok: dark photo scrim behind white upload spinner
                        Color.black.opacity(0.28)
                        LoadingIndicator.spinner(label: "Loading image")
                            .tint(.white)
                    }
                }
            }
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                    .strokeBorder(
                        (url == nil && localImage == nil) || emoji?.isEmpty == false
                            ? CubbyTokens.hairline
                            : (colorScheme == .dark ? Color.white : Color.black).opacity(0.1),
                        lineWidth: 1 / displayScale)
            )
            .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous))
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
                    contentMode: imageMode == .fill ? .aspectFill : .aspectFit)
            ])
    }

    private func renderedImage(_ image: Image) -> some View {
        image
            .resizable()
            .aspectRatio(contentMode: imageMode)
            .padding(platePadding)
            .frame(width: frameWidth, height: frameHeight)
            .clipped()
    }

    /// The fallback glyph grows with Dynamic Type but stays inside the fixed thumbnail slot.
    private var glyphSize: CGFloat {
        Self.resolvedGlyphSize(width: frameWidth, height: frameHeight, glyphScale: glyphScale)
    }

    package nonisolated static func resolvedGlyphSize(
        width: CGFloat, height: CGFloat, glyphScale: CGFloat = 1
    ) -> CGFloat {
        let shortEdge = min(width, height)
        return min(shortEdge * 0.34 * glyphScale, shortEdge * 0.6)
    }

    @ViewBuilder private var glyph: some View {
        Group {
            if let emoji, !emoji.isEmpty {
                Text(emoji).font(.system(size: glyphSize))
            } else {
                Image(symbol)
                    .font(.system(size: glyphSize))
            }
        }.foregroundStyle(CubbyTokens.graphiteSecondary)
    }
}

package extension EnvironmentValues {
    /// Whether thumbnails here show logos (a vendor's), drawn on a light plate in dark mode.
    @Entry var logoPlate = false
}

package extension EntityKey {
    /// Entities whose image is a logo (`images.storage: "logo"`), not a photo.
    var showsLogo: Bool { self == .vendor }
}
