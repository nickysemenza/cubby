import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

extension EventSource {
    package var symbol: CubbyIcon { CubbyIcon(rawValue: icon.rawValue) ?? .info }

    /// The record that holds the evidence.
    package var record: RecordSelection? {
        ref.flatMap { ref in EntityKey(rawValue: ref.entity).map { RecordSelection(key: $0, id: ref.id) } }
    }

    package var link: URL? { url.flatMap(URL.init(string:)) }
}

/// Who told Cubby about an event: each source's icon and name, as web's `EventSources`. A source
/// the row's leading tile already draws keeps its name alone.
package struct EventSourceLine: View {
    let sources: [EventSource]
    /// The row is already a link, so its sources only read.
    let linked: Bool
    /// The row's leading tile already draws the first source's icon.
    let tileDrawsFirst: Bool

    package init(sources: [EventSource], linked: Bool, tileDrawsFirst: Bool) {
        self.sources = sources
        self.linked = linked
        self.tileDrawsFirst = tileDrawsFirst
    }

    package var body: some View {
        ForEach(sources, id: \.self) { source in
            Group {
                // A record's own pill already draws its icon.
                if !linked, let record = source.record {
                    RecordReferenceLink(
                        ref: RecordReference(entity: record.key, id: record.id, title: source.label),
                        showsMark: !drawnByTile(source))
                } else if !linked, let url = source.link {
                    Link(destination: url) {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            named(source)
                            Image(.externalLink).imageScale(.small).accessibilityHidden(true)
                        }
                    }
                    .buttonStyle(.borderless)
                } else {
                    named(source).foregroundStyle(CubbyTokens.foreground)
                }
            }
            .accessibilityLabel("Source: \(source.label)")
        }
    }

    private func drawnByTile(_ source: EventSource) -> Bool {
        tileDrawsFirst && source == sources.first
    }

    @ViewBuilder private func named(_ source: EventSource) -> some View {
        if drawnByTile(source) {
            Text(source.label)
        } else {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(source.symbol).imageScale(.small).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(source.label)
            }
        }
    }
}
