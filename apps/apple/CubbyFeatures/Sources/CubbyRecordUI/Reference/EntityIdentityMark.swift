import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The leading mark of a record reference: its emoji, its cover, or its entity glyph, at the
/// size of the text beside it.
package struct EntityIdentityMark: View {
    let ref: RecordReference
    let size: CGFloat
    /// Layer a compact entity-type corner badge whenever the mark displays record-specific imagery
    /// (cover photo, logo, emoji, or member avatar) rather than the bare entity icon.
    let entityBadge: Bool
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1
    @State private var failedImageURL: URL?

    @Environment(AppModel.self) private var appModel: AppModel?

    package init(ref: RecordReference, size: CGFloat = 16, entityBadge: Bool = false) {
        self.ref = ref
        self.size = size
        self.entityBadge = entityBadge
    }

    // A breadcrumb may supply the name without the record's own emoji.
    private var needsEmoji: Bool {
        (ref.emoji ?? "").isEmpty && ref.imageURL == nil && (ref.opens || ref.state == .current)
            && EntityCatalog[ref.entity].recordEmojiField != nil
    }

    package var body: some View {
        let resolved = ref.resolved(in: appModel)
        let emoji =
            needsEmoji
            ? appModel?.referenceTitles.title(for: ref.entity, id: ref.targetID)?.emoji : ref.emoji
        let renderedSize = size * scale
        let hasEmoji = !(emoji?.isEmpty ?? true)
        let transferPeople =
            ref.entity == .ledgerTransfer ? PeopleMark.inTransferTitle(resolved.label) : []
        let hasPeople = ref.entity == .ledgerParty || !transferPeople.isEmpty
        let imageFailed = ref.imageURL != nil && failedImageURL == ref.imageURL
        let showsBadge =
            entityBadge
            && EntityCornerBadge.shouldShow(
                entity: ref.entity,
                hasCover: ref.imageURL != nil,
                imageFailed: imageFailed,
                hasEmoji: hasEmoji,
                hasPeople: hasPeople
            )
        let badgeEntity: EntityKey? = showsBadge ? ref.entity : nil

        Group {
            if let emoji, !emoji.isEmpty {
                Text(emoji)
                    .font(.system(size: renderedSize * 0.85))
                    .frame(width: renderedSize, height: renderedSize)
            } else if ref.entity == .ledgerParty {
                PeopleMark(
                    person: PersonIdentity(
                        id: ref.targetID,
                        name: resolved.label,
                        imageURL: ref.imageURL ?? appModel?.memberPhotos.photoURL(for: ref.targetID)),
                    size: renderedSize)
            } else if ref.entity == .ledgerTransfer, !transferPeople.isEmpty {
                PeopleMark(people: transferPeople, size: renderedSize)
            } else if let url = ref.imageURL {
                MediaCover(
                    url: url,
                    size: renderedSize,
                    symbol: entitySymbol(for: ref.entity),
                    contentMode: .fill,
                    onImageError: entityBadge ? { failedImageURL = url } : nil
                )
                .environment(\.logoPlate, ref.entity.showsLogo)
            } else {
                Image(entitySymbol(for: ref.entity))
                    .font(.system(size: renderedSize * 0.75))
                    .foregroundStyle(.secondary)
                    .frame(width: renderedSize, height: renderedSize)
            }
        }
        .entityCornerBadge(badgeEntity, markSize: renderedSize)
        .accessibilityHidden(true)
        .onChange(of: ref.imageURL) {
            failedImageURL = nil
        }
        .task(id: ref) {
            if needsEmoji { appModel?.referenceTitles.request(ref.entity, id: ref.targetID) }
        }
    }
}

/// The one record-pill chrome: grey well fill, hairline border, and chip radius, matching web's
/// record pill. Selected choice pills (`SelectableEntityChip`) keep the grey fill with an interaction
/// border so green fill stays reserved for good status.
package struct ChipChrome: ViewModifier {
    package var selected: Bool = false

    package init(selected: Bool = false) {
        self.selected = selected
    }

    package func body(content: Content) -> some View {
        content
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous).fill(
                    CubbyTokens.well)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                    .strokeBorder(
                        selected ? CubbyTokens.interaction : CubbyTokens.hairline,
                        lineWidth: CubbyTokens.hairlineWidth)
            )
    }
}

package extension View {
    func chipChrome(selected: Bool = false) -> some View {
        modifier(ChipChrome(selected: selected))
    }
}
