import CubbyDesignSystem
import CubbyKit
import CubbyRecordWorkflows
import SwiftUI

/// The photos taken of a meal. A recipe's cover can stand in for a meal elsewhere, but here it would
/// claim to show food nobody photographed, so catalog, context and brand images are left out.
enum MealPhotos {
    static func images(in row: EntityRow) -> [DisplayImageSummary] {
        row.displayMedia.gallery.filter { image in
            switch image.sourceClass {
            case .own, .subjectEvidence: true
            case .catalogReference, .context, .brandMark, .unrecognized: false
            case nil: image.isOwn(forSubjectID: row.id)
            }
        }
    }

    static func attachments(in row: EntityRow) -> [PhotoAttachment] {
        let media = row.displayMedia
        return images(in: row).compactMap { image in
            guard let url = image.resolvedURL(surface: .viewer, entityKind: .meal) else { return nil }
            return PhotoAttachment(
                id: image.id.rawValue,
                filename: caption(image) ?? image.resolvedOwnerLabel ?? row.title,
                source: .remote(url),
                imageID: image.id.rawValue,
                originalURL: image.originalURL ?? url,
                transparentURL: image.transparentURL,
                isCover: media.isCover(image),
                isBorrowed: !image.isOwn(forSubjectID: row.id),
                sourceClass: image.sourceClass?.rawValue,
                ownerEntity: image.owner?.entityKind,
                ownerID: image.owner?.entityId,
                ownerLabel: image.resolvedOwnerLabel,
                capturedAt: image.resolvedObservedAt,
                cameraLabel: image.resolvedCaptureDeviceLabel,
                subjectEntity: .meal,
                subjectID: row.id,
                useOriginal: image.prefersOriginalOverCutout)
        }
    }

    private static func caption(_ image: DisplayImageSummary) -> String? {
        guard case .value(let caption) = image.caption, let caption, !caption.isEmpty else { return nil }
        return caption
    }
}

/// Which photo a preview opens on.
struct MealPhotoSelection: Identifiable {
    let id: String
    let photos: [PhotoAttachment]
}

/// One meal photo beside its meal, with the number of others on it. Opens the gallery.
struct MealLeadPhoto: View {
    let photos: [PhotoAttachment]
    let mealName: String
    /// Full width above the meal instead of a square beside it.
    var isWide = false

    @ScaledMetric(relativeTo: .title3) private var side: CGFloat = 104
    @State private var selection: MealPhotoSelection?

    var body: some View {
        if let lead = photos.first {
            Button {
                selection = MealPhotoSelection(id: lead.id, photos: photos)
            } label: {
                Color.clear
                    .frame(width: isWide ? nil : side, height: isWide ? 200 : side)
                    .frame(maxWidth: isWide ? .infinity : nil)
                    .overlay {
                        PhotoAttachmentImage(
                            photo: lead, renderedWidth: isWide ? 480 : side, contentMode: .fill)
                    }
                    .background(CubbyTokens.well)
                    .clipShape(shape)
                    .overlay(alignment: .bottomTrailing) {
                        if photos.count > 1 {
                            PhotoCornerPill(text: "\(photos.count)").padding(CubbyTokens.Space.xs)
                        }
                    }
                    .contentShape(shape)
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(
                photos.count == 1 ? "Photo of \(mealName)" : "\(photos.count) photos of \(mealName)"
            )
            .accessibilityHint("Opens the gallery")
            .accessibilityIdentifier("nutrition.meal.photo")
            .photoPreviewPresentation(item: $selection) {
                PhotoPreview(photos: $0.photos, selectedID: $0.id)
            }
        }
    }

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
    }
}

/// The meal record's gallery: one large photo, a rail to change it, and who took it and when.
struct MealGallery: View {
    let photos: [PhotoAttachment]

    @State private var shownID: String?
    @State private var selection: MealPhotoSelection?
    @ScaledMetric(relativeTo: .body) private var railSide: CGFloat = 64

    private var shown: PhotoAttachment? { photos.first { $0.id == shownID } ?? photos.first }

    var body: some View {
        if let shown {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Button {
                    selection = MealPhotoSelection(id: shown.id, photos: photos)
                } label: {
                    Color.clear
                        .aspectRatio(4 / 3, contentMode: .fit)
                        .frame(maxWidth: .infinity, maxHeight: 420)
                        .overlay {
                            PhotoAttachmentImage(photo: shown, renderedWidth: 780, contentMode: .fill)
                        }
                        .background(CubbyTokens.well)
                        .clipShape(shape)
                        .contentShape(shape)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Meal photo, \(shown.primaryMetadataLine)")
                .accessibilityHint("Opens full size")
                if photos.count > 1 { rail(shown) }
                Text(shown.primaryMetadataLine)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(photos.count == 1 ? "1 meal photo" : "\(photos.count) meal photos")
            .accessibilityIdentifier("meal.summary.gallery")
            .photoPreviewPresentation(item: $selection) {
                PhotoPreview(photos: $0.photos, selectedID: $0.id)
            }
        }
    }

    private func rail(_ shown: PhotoAttachment) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: CubbyTokens.Space.sm) {
                ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
                    let isShown = photo.id == shown.id
                    Button {
                        shownID = photo.id
                    } label: {
                        Color.clear
                            .frame(width: railSide, height: railSide)
                            .overlay {
                                PhotoAttachmentImage(
                                    photo: photo, renderedWidth: railSide, contentMode: .fill)
                            }
                            .background(CubbyTokens.well)
                            .clipShape(shape)
                            .overlay(
                                shape.strokeBorder(
                                    isShown ? CubbyTokens.interaction : CubbyTokens.hairline,
                                    lineWidth: isShown ? 2 : CubbyTokens.hairlineWidth)
                            )
                            .contentShape(shape)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Photo \(index + 1) of \(photos.count)")
                    .accessibilityAddTraits(isShown ? .isSelected : [])
                }
            }
        }
    }

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
    }
}
