import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The leading mark of a record reference: its emoji, its cover, or its entity glyph, at the
/// size of the text beside it.
package struct EntityIdentityMark: View {
    let ref: RecordReference
    let size: CGFloat
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1

    @Environment(AppModel.self) private var appModel: AppModel?

    package init(ref: RecordReference, size: CGFloat = 16) {
        self.ref = ref
        self.size = size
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
        Group {
            if let emoji, !emoji.isEmpty {
                Text(emoji).font(.system(size: size * scale * 0.85))
            } else if ref.entity == .ledgerParty {
                PeopleMark(
                    person: PersonIdentity(
                        id: ref.targetID,
                        name: resolved.label,
                        imageURL: ref.imageURL ?? appModel?.memberPhotos.photoURL(for: ref.targetID)),
                    size: size * scale)
            } else if ref.entity == .ledgerTransfer,
                let transferPeople = Optional(PeopleMark.inTransferTitle(resolved.label)),
                !transferPeople.isEmpty
            {
                PeopleMark(people: transferPeople, size: size * scale)
            } else if let url = ref.imageURL {
                MediaCover(
                    url: url, size: size * scale, symbol: entitySymbol(for: ref.entity), contentMode: .fill
                )
                .environment(\.logoPlate, ref.entity.showsLogo)
            } else {
                Image(entitySymbol(for: ref.entity))
                    .font(.system(size: size * scale * 0.75))
                    .foregroundStyle(.secondary)
                    .frame(width: size * scale, height: size * scale)
            }
        }
        .accessibilityHidden(true)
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
