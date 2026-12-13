import CubbyKitCore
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

/// The lens picker opens the whole record. This menu jumps directly to a section.
package struct FullRecordBridgeFooterView: View {
    private let links: [SummaryBridgeLink]
    private let open: (SummaryBridgeLink) -> Void

    package init(links: [SummaryBridgeLink], open: @escaping (SummaryBridgeLink) -> Void) {
        self.links = links
        self.open = open
    }

    package var body: some View {
        if !links.isEmpty {
            Menu {
                ForEach(links) { link in
                    Button(link.count.map { "\(link.label) · \(ValueFormat.count($0))" } ?? link.label) {
                        open(link)
                    }
                    .accessibilityIdentifier("summary.bridge.\(link.id)")
                }
            } label: {
                Label("Jump to section", icon: .list)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .font(.subheadline)
            .accessibilityIdentifier("summary.bridge.sections")
        }
    }
}
