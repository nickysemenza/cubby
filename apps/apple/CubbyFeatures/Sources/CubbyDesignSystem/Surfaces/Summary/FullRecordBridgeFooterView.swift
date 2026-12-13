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

/// A single exit with direct access to individual record sections.
package struct FullRecordBridgeFooterView: View {
    private let links: [SummaryBridgeLink]
    private let open: (SummaryBridgeLink?) -> Void

    /// - Parameter open: called with the chosen link, or nil for the Full Record's top.
    package init(links: [SummaryBridgeLink], open: @escaping (SummaryBridgeLink?) -> Void) {
        self.links = links
        self.open = open
    }

    package var body: some View {
        HStack {
            Button {
                open(nil)
            } label: {
                Label("Open Full Record", systemImage: "list.bullet.rectangle")
                    .frame(minHeight: CubbyTokens.hitTarget)
            }
            .accessibilityIdentifier("summary.bridge.fullRecord")
            Spacer()
            if !links.isEmpty {
                Menu("Sections", systemImage: "list.bullet") {
                    ForEach(links) { link in
                        Button(link.count.map { "\(link.label) · \($0.formatted())" } ?? link.label) {
                            open(link)
                        }
                        .accessibilityIdentifier("summary.bridge.\(link.id)")
                    }
                }
                .labelStyle(.iconOnly)
                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
            }
        }
        .font(.subheadline)
        .buttonStyle(.borderless)
    }
}
