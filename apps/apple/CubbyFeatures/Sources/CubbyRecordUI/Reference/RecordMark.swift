import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The leading mark of a record reference: its emoji, its cover, or its entity glyph, at the
/// size of the text beside it.
struct RecordMark: View {
    let ref: RecordReference
    var size: CGFloat = 16
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1

    @Environment(AppModel.self) private var appModel: AppModel?

    // A breadcrumb may supply the name without the record's own emoji.
    private var needsEmoji: Bool {
        (ref.emoji ?? "").isEmpty && ref.imageURL == nil && (ref.opens || ref.state == .current)
            && EntityCatalog[ref.entity].recordEmojiField != nil
    }

    var body: some View {
        let emoji =
            needsEmoji
            ? appModel?.referenceTitles.title(for: ref.entity, id: ref.targetID)?.emoji : ref.emoji
        Group {
            if let emoji, !emoji.isEmpty {
                Text(emoji).font(.system(size: size * scale * 0.85))
            } else if let url = ref.imageURL {
                Thumb(url: url, size: size * scale, symbol: entitySymbol(for: ref.entity), contentMode: .fill)
                    .environment(\.logoPlate, ref.entity.showsLogo)
            } else {
                Image(systemName: entitySymbol(for: ref.entity))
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

/// The rounded inset capsule a `.chip` reference sits in, matching web's record pill chrome.
struct ChipChrome: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.radiusChip, style: .continuous).fill(
                    CubbyTokens.inset)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.radiusChip, style: .continuous)
                    .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
            )
    }
}

extension View {
    func chipChrome() -> some View { modifier(ChipChrome()) }
}
