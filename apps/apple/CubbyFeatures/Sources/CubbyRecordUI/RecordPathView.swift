import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The records between a source and a target, as one compact line: intermediate records read by
/// entity kind (paths repeat names), each still opening its record, with the full name in the
/// accessibility label and help. Further paths disclose under "+N paths". A single direct path
/// adds nothing the row does not already say, so it draws nothing.
package struct RecordPathView: View {
    let paths: [[ConnectedPathNode]]

    package init(paths: [[ConnectedPathNode]]) {
        self.paths = paths
    }

    package var body: some View {
        if let shortest = paths.first,
            paths.count > 1 || !ConnectedPathPresentation.intermediates(shortest).isEmpty
        {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                trail(shortest)
                if paths.count > 1 {
                    DisclosureGroup("+\(paths.count - 1) \(paths.count == 2 ? "path" : "paths")") {
                        ForEach(
                            paths.dropFirst().stableKeyed {
                                $0.map(\.entityId).joined(separator: "->")
                            }
                        ) { entry in
                            trail(entry.value)
                        }
                    }
                }
            }
            .font(.caption)
        }
    }

    @ViewBuilder
    private func trail(_ path: [ConnectedPathNode]) -> some View {
        let middle = ConnectedPathPresentation.intermediates(path)
        if middle.isEmpty {
            Text("Direct").foregroundStyle(.secondary)
        } else {
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                Text("via").foregroundStyle(.secondary)
                ForEach(middle.stableKeyed(by: \.entityId)) { entry in
                    let node = entry.value
                    let kind = EntityCatalog[node.entityKind].singular
                    if entry.position > 0 {
                        Text("→").foregroundStyle(.secondary).accessibilityHidden(true)
                    }
                    NavigationLink(value: Route.entityDetail(node.entityKind, id: node.entityId)) {
                        Text(kind)
                            .lineLimit(1)
                            .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("\(kind): \(node.label)")
                    .help("\(kind): \(node.label)")
                }
            }
        }
    }
}
