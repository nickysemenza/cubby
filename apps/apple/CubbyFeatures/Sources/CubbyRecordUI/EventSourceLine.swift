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

/// Who told Cubby about an event, by name. The row's leading tile draws the first source's icon.
package struct EventSourceLine: View {
    let sources: [EventSource]
    /// The row is already a link, so its sources only read.
    let linked: Bool

    package init(sources: [EventSource], linked: Bool) {
        self.sources = sources
        self.linked = linked
    }

    package var body: some View {
        ForEach(sources, id: \.self) { source in
            Group {
                if !linked, let record = source.record {
                    RecordReferenceLink(
                        ref: RecordReference(entity: record.key, id: record.id, title: source.label))
                } else if !linked, let url = source.link {
                    Link(source.label, destination: url).buttonStyle(.borderless)
                } else {
                    Text(source.label).foregroundStyle(CubbyTokens.foreground)
                }
            }
            .accessibilityLabel("Source: \(source.label)")
        }
    }
}
