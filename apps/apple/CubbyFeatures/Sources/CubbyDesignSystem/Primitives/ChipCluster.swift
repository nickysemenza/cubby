import SwiftUI

/// Chips on one line, then "+N more" for the rest, as web's `ChipCluster` with `lines={1}`: a row
/// never wraps a badge list into a second line or truncates every chip to "Groce…". The widest
/// prefix that fits wins (`ViewThatFits`); the first chip always shows. "+N more" opens the
/// hidden chips in a popover, so keep a cluster outside any link its row draws.
package struct ChipCluster<Item, ID: Hashable, Chip: View>: View {
    package let items: [Item]
    package let id: KeyPath<Item, ID>
    /// The plain name of a chip, for the "+N" help and spoken label.
    package let label: (Item) -> String
    /// Items past a bounded preview that count toward "+N" but were never sent.
    package var more = 0
    package var spacing: CGFloat = CubbyTokens.Space.xs
    @ViewBuilder package let chip: (Item) -> Chip
    @State private var showsHidden = false

    package init(
        items: [Item],
        id: KeyPath<Item, ID>,
        label: @escaping (Item) -> String,
        more: Int = 0,
        spacing: CGFloat = CubbyTokens.Space.xs,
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
                overflow(Array(items.dropFirst(shown)), count: hidden)
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    /// Chips the caller never received have no names to open, so their count alone stays text.
    @ViewBuilder private func overflow(_ hidden: [Item], count: Int) -> some View {
        let text = Text("+\(count) more")
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .monospacedDigit()
            .lineLimit(1)
        if hidden.isEmpty {
            text.fixedSize().accessibilityLabel("\(count) more")
        } else {
            let names = hidden.map(label).joined(separator: ", ")
            Button {
                showsHidden = true
            } label: {
                text.fixedSize()
                    .frame(
                        minWidth: CubbyTokens.hitTarget,
                        minHeight: CubbyTokens.hitTarget,
                        alignment: .leading
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .help(names)
            .accessibilityLabel("\(count) more: \(names)")
            .popover(isPresented: $showsHidden) {
                let list = VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    ForEach(hidden, id: id) { chip($0) }
                    if count > hidden.count {
                        Text("\(count - hidden.count) more").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(CubbyTokens.Space.md)

                ViewThatFits(in: .vertical) {
                    list
                    ScrollView {
                        list
                    }
                }
                .frame(maxHeight: 320)
                .presentationCompactAdaptation(.popover)
            }
        }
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
