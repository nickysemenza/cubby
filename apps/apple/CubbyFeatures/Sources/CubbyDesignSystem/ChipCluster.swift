import SwiftUI

/// Chips on one line, then "+N more" for the rest, as web's `ChipCluster` with `lines={1}`: a row
/// never wraps a badge list into a second line or truncates every chip to "Groce…". The widest
/// prefix that fits wins (`ViewThatFits`); the first chip always shows. "+N more" names the
/// hidden chips in its help and spoken label.
package struct ChipCluster<Item, ID: Hashable, Chip: View>: View {
    package let items: [Item]
    package let id: KeyPath<Item, ID>
    /// The plain name of a chip, for the "+N" help and spoken label.
    package let label: (Item) -> String
    /// Items past a bounded preview that count toward "+N" but were never sent.
    package var more = 0
    package var spacing: CGFloat = FieldGuideTokens.Space.xs
    @ViewBuilder package let chip: (Item) -> Chip

    package init(
        items: [Item],
        id: KeyPath<Item, ID>,
        label: @escaping (Item) -> String,
        more: Int = 0,
        spacing: CGFloat = FieldGuideTokens.Space.xs,
        @ViewBuilder chip: @escaping (Item) -> Chip
    ) {
        self.items = items
        self.id = id
        self.label = label
        self.more = more
        self.spacing = spacing
        self.chip = chip
    }

    /// Prefix lengths tried widest first. Past eight a line holds no more chips anyway, and each
    /// candidate is a full measure, so the list stays short.
    private var candidates: [Int] {
        let limit = min(items.count, 8)
        return limit > 0 ? Array((1...limit).reversed()) : []
    }

    package var body: some View {
        if items.isEmpty {
            EmptyView()
        } else {
            ViewThatFits(in: .horizontal) {
                ForEach(candidates, id: \.self) { shown in
                    line(shown: shown)
                }
            }
        }
    }

    private func line(shown: Int) -> some View {
        HStack(spacing: spacing) {
            ForEach(items.prefix(shown), id: id) { chip($0) }
            let hidden = items.count - shown + more
            if hidden > 0 {
                let names = items.dropFirst(shown).map(label)
                Text("+\(hidden) more")
                    .font(.caption)
                    .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize()
                    .help(names.joined(separator: ", "))
                    .accessibilityLabel(
                        names.isEmpty ? "\(hidden) more" : "\(hidden) more: \(names.joined(separator: ", "))")
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}

package extension ChipCluster where Item: Identifiable, ID == Item.ID {
    init(
        _ items: [Item], label: @escaping (Item) -> String, more: Int = 0,
        @ViewBuilder chip: @escaping (Item) -> Chip
    ) {
        self.init(items: items, id: \.id, label: label, more: more, chip: chip)
    }
}
