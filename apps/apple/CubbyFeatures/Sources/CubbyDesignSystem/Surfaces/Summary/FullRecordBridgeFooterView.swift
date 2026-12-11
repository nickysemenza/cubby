import SwiftUI

/// One counted way back into the Full Record: a band or relation and how much it holds.
package struct SummaryBridgeLink: Identifiable, Hashable {
    package let id: String
    package let label: String
    package let count: Int?

    package init(id: String, label: String, count: Int? = nil) {
        self.id = id
        self.label = label
        self.count = count
    }
}

/// The Summary's way out: "In Full Record" with counted chips (`Purchases 4`, `Activity 23`) that
/// each open the Full Record at that band, plus one link to the Full Record's top. A Summary may
/// leave information out; this footer is how a member gets it back.
package struct FullRecordBridgeFooterView: View {
    private let links: [SummaryBridgeLink]
    private let open: (SummaryBridgeLink?) -> Void

    /// - Parameter open: called with the chosen link, or nil for the Full Record's top.
    package init(links: [SummaryBridgeLink], open: @escaping (SummaryBridgeLink?) -> Void) {
        self.links = links
        self.open = open
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            SummaryRule()
            HStack(alignment: .firstTextBaseline) {
                Text("In Full Record").cubbyEyebrow()
                Spacer(minLength: CubbyTokens.Space.sm)
                Button {
                    open(nil)
                } label: {
                    Label("Open Full Record", systemImage: "list.bullet.rectangle")
                }
                .buttonStyle(.borderless)
                .font(.subheadline)
                .frame(minHeight: CubbyTokens.hitTarget)
                .accessibilityIdentifier("summary.bridge.fullRecord")
            }
            if !links.isEmpty {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    ForEach(links) { link in
                        BridgeChip(link: link) { open(link) }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct BridgeChip: View {
    let link: SummaryBridgeLink
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(link.label).foregroundStyle(CubbyTokens.interaction)
                if let count = link.count {
                    Text(count.formatted())
                        .monospacedDigit()
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .font(.cubbyLabel)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .frame(minHeight: CubbyTokens.hitTarget)
            .background(
                CubbyTokens.well,
                in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(link.count.map { "\(link.label), \($0)" } ?? link.label)
        .accessibilityHint("Opens the Full Record at this section")
        .accessibilityIdentifier("summary.bridge.\(link.id)")
    }
}
