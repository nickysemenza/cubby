import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One ordered evidence chain (web `SourceStack`): a rail with one node per level, the deciding
/// level filled and emphasized, a blocked level outlined in the destructive color and captioned
/// Blocked. Each level's title opens its source record when it names one; the caller supplies the
/// level's field content. Reference chains, resolution evidence and display-image chains all draw
/// through this view.
package struct SourceStackView<Content: View>: View {
    let label: String
    let levels: [SourceStackLevel]
    var showsTitles = true
    @ViewBuilder let content: (SourceStackLevel) -> Content

    private static var railWidth: CGFloat { 12 }

    package init(
        label: String, levels: [SourceStackLevel], showsTitles: Bool = true,
        @ViewBuilder content: @escaping (SourceStackLevel) -> Content
    ) {
        self.label = label
        self.levels = levels
        self.showsTitles = showsTitles
        self.content = content
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(levels.enumerated()), id: \.element.id) { position, level in
                // The text owns the row height; the rail is a background sized to that measured row
                // so its flexible connector can never stretch the row (it once filled the viewport).
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                        Text(String(level.index + 1))
                            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        if showsTitles { title(level) }
                        statusCaption(level.status)
                    }
                    content(level)
                }
                .padding(.vertical, CubbyTokens.Space.xs)
                .padding(.leading, Self.railWidth + CubbyTokens.Space.sm)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(alignment: .topLeading) {
                    rail(level.status, first: position == 0, last: position == levels.count - 1)
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel(
                    showsTitles ? "\(level.title), \(level.status.label)" : level.status.label)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private func title(_ level: SourceStackLevel) -> some View {
        let emphasis: Font = level.status == .deciding ? .callout.weight(.semibold) : .callout
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            if let target = level.target {
                RecordReferenceLink(
                    ref: RecordReference(entity: target.entity, id: target.id, title: level.title)
                )
                .font(emphasis)
            } else {
                Text(level.title).font(emphasis)
                    .foregroundStyle(level.status == .deciding ? .primary : .secondary)
            }

        }
        .fixedSize(horizontal: false, vertical: true)
    }

    /// Blocked and unsupported levels say so in words; the rail outline alone is not enough.
    @ViewBuilder
    private func statusCaption(_ status: SourceStackLevel.Status) -> some View {
        switch status {
        case .blocked:
            Text(status.label).font(.caption).foregroundStyle(CubbyTokens.destructive)
        case .unsupported:
            Text(status.label).font(.caption).foregroundStyle(CubbyTokens.warning)
        case .deciding:
            Text(status.label).font(.caption.weight(.semibold)).foregroundStyle(CubbyTokens.positive)
        case .skipped, .fallback, .context, .overridden:
            Text(status.label).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private func rail(_ status: SourceStackLevel.Status, first: Bool, last: Bool) -> some View {
        ZStack(alignment: .top) {
            VStack(spacing: 0) {
                Rectangle().fill(first ? .clear : CubbyTokens.hairline).frame(width: 1, height: 10)
                Rectangle().fill(last ? .clear : CubbyTokens.hairline).frame(width: 1)
            }
            Circle()
                .fill(status == .deciding ? CubbyTokens.foreground : Color.clear)
                .overlay {
                    Circle().strokeBorder(
                        status == .blocked
                            ? CubbyTokens.destructive : CubbyTokens.graphiteSecondary,
                        lineWidth: 1)
                }
                .frame(width: 8, height: 8)
                .padding(.top, CubbyTokens.Space.sm)
        }
        .frame(width: Self.railWidth)
        .frame(maxHeight: .infinity, alignment: .top)
        .accessibilityHidden(true)
    }
}

/// A display-image level's images, tappable into the shared lightbox with quiet metadata.
struct SourceStackImageStrip: View {
    struct Item: Identifiable, Hashable {
        let id: String
        let url: URL?
        let originalURL: URL?
        let transparentURL: URL?
        let chosen: Bool
        let isBorrowed: Bool
        let ownerEntity: EntityKey?
        let ownerID: String?
        let ownerLabel: String?
        let observedAt: String?
        let captureDeviceLabel: String?
        /// The household's own decisions about this image ("Pinned", "Hidden").
        let marks: [String]
        let caption: String?

        init(
            id: String,
            url: URL?,
            originalURL: URL? = nil,
            transparentURL: URL? = nil,
            chosen: Bool,
            isBorrowed: Bool = false,
            ownerEntity: EntityKey? = nil,
            ownerID: String? = nil,
            ownerLabel: String? = nil,
            observedAt: String? = nil,
            captureDeviceLabel: String? = nil,
            marks: [String] = [],
            caption: String? = nil
        ) {
            self.id = id
            self.url = url
            self.originalURL = originalURL
            self.transparentURL = transparentURL
            self.chosen = chosen
            self.isBorrowed = isBorrowed
            self.ownerEntity = ownerEntity
            self.ownerID = ownerID
            self.ownerLabel = ownerLabel
            self.observedAt = observedAt
            self.captureDeviceLabel = captureDeviceLabel
            self.marks = marks
            self.caption = caption
        }
    }

    let label: String
    let images: [Item]
    var subject: EntityRef? = nil
    @State private var selectedImageID: Selection?
    private struct Selection: Identifiable {
        let id: String
        var cutout = false
    }

    private var attachments: [PhotoAttachment] {
        images.compactMap { image in
            guard let url = image.originalURL ?? image.url else { return nil }
            return PhotoAttachment(
                id: image.id,
                filename: image.ownerLabel ?? label,
                source: .remote(url),
                imageID: image.id,
                originalURL: image.originalURL ?? image.url,
                transparentURL: image.transparentURL,
                isCover: image.chosen,
                isBorrowed: image.isBorrowed,
                ownerEntity: image.ownerEntity,
                ownerID: image.ownerID,
                ownerLabel: image.ownerLabel,
                capturedAt: image.observedAt,
                cameraLabel: image.captureDeviceLabel,
                subjectEntity: subject?.entity,
                subjectID: subject?.id)
        }
    }

    var body: some View {
        if images.isEmpty {
            Text("No images").font(.caption).foregroundStyle(.secondary)
        } else {
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                    ForEach(images) { image in
                        let displayURL = image.originalURL ?? image.url
                        let primaryLine = [
                            image.ownerLabel ?? (image.isBorrowed ? "Borrowed" : "Own"),
                            PhotoAttachment.shortDate(from: image.observedAt),
                        ].compactMap { $0 }.joined(separator: " · ")
                        let secondaryLine =
                            (image.marks
                            + ["Original", image.captureDeviceLabel].compactMap { $0 })
                            .filter { !$0.isEmpty }.joined(separator: " · ")
                        let coverCutout =
                            image.chosen && image.transparentURL != nil
                            && image.url == image.transparentURL && image.url != displayURL
                        if coverCutout {
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                HStack(alignment: .top, spacing: CubbyTokens.Space.xs) {
                                    versionButton(image, url: image.transparentURL, cutout: true)
                                    versionButton(image, url: displayURL, cutout: false)
                                }
                                PhotoMetadataFooter(
                                    primary: primaryLine,
                                    secondary: (image.marks + [image.captureDeviceLabel].compactMap { $0 })
                                        .joined(separator: " · "))
                            }
                            .frame(width: 180, alignment: .leading)
                            .padding(CubbyTokens.Space.xs)
                            .background(
                                CubbyTokens.well, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well)
                            )
                            .accessibilityElement(children: .contain)
                        } else {
                            Button {
                                selectedImageID = Selection(id: image.id)
                            } label: {
                                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                    thumbnail(displayURL, isCover: image.chosen, isBorrowed: image.isBorrowed)
                                    PhotoMetadataFooter(primary: primaryLine, secondary: secondaryLine)
                                }
                                .frame(width: 88, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(
                                ([image.chosen ? "Chosen cover" : "\(label) image"] + image.marks
                                    + [image.caption ?? "", primaryLine])
                                    .filter { !$0.isEmpty }.joined(separator: ", ")
                            )
                            .help(image.caption ?? primaryLine)
                            .accessibilityHint("Opens photo preview")
                        }
                    }
                }
                .padding(CubbyTokens.Space.xs)
            }
            .scrollIndicators(.hidden)
            .photoPreviewPresentation(item: $selectedImageID) { selection in
                PhotoPreview(photos: attachments, selectedID: selection.id, initialCutout: selection.cutout)
            }
        }
    }

    private func versionButton(_ image: Item, url: URL?, cutout: Bool) -> some View {
        let version = cutout ? "Cutout · Derived" : "Original"
        return Button {
            selectedImageID = Selection(id: image.id, cutout: cutout)
        } label: {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                thumbnail(url, isCover: cutout, isBorrowed: false, contentMode: .fit)
                Text(version).font(.caption2).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(width: 88, alignment: .leading)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(cutout ? "Chosen cover, derived cutout" : "Original photo")
        .accessibilityHint("Opens photo preview")
    }

    private func thumbnail(
        _ url: URL?, isCover: Bool, isBorrowed: Bool, contentMode: ContentMode = .fill
    ) -> some View {
        Thumb(url: url, width: 88, height: 80, contentMode: contentMode)
            .overlay(alignment: .topLeading) {
                if isCover {
                    PhotoCornerPill(text: "Cover", prominent: true).padding(CubbyTokens.Space.xs)
                } else if isBorrowed {
                    PhotoCornerPill(text: "Borrowed").padding(CubbyTokens.Space.xs)
                }
            }
            .overlay {
                if isCover {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                        .strokeBorder(CubbyTokens.info, lineWidth: 2)
                }
            }
    }

}
