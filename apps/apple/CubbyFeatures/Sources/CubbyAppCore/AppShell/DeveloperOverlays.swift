import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The one switch behind all seven developer-overlay layers (analysis timings, score breakdowns,
/// route decisions, ids and the record detail's raw JSON, and request timing). `RootView` sets this from
/// `@AppStorage("developerOverlays")`; every layer reads it as `@Environment(\.developerOverlays)`
/// rather than its own `@AppStorage`, so toggling in `DevView` updates every open screen at once.
private struct DeveloperOverlaysKey: EnvironmentKey {
    static let defaultValue = false
}

package extension EnvironmentValues {
    var developerOverlays: Bool {
        get { self[DeveloperOverlaysKey.self] }
        set { self[DeveloperOverlaysKey.self] = newValue }
    }
}

/// A developer-overlay caption: monospaced, secondary, and never reserving its own layout space
/// beyond an ordinary caption line — overlays never shift the surrounding content
/// (`apps/apple/DESIGN.md` § Developer overlays).
package struct DevOverlayText: View {
    package let text: String
    /// Drawn over a photo: secondary text on arbitrary image content is unreadable, so it gets
    /// white text on a dark rounded plate instead (a plate, not a capsule, so two lines sit well).
    package let overMedia: Bool

    package init(_ text: String, overMedia: Bool = false) {
        self.text = text
        self.overMedia = overMedia
    }

    package var body: some View {
        if overMedia {
            // One `Text` per line, so each line truncates on its own instead of a long label
            // wrapping mid-word into the next.
            VStack(alignment: .leading, spacing: 0) {
                ForEach(text.split(separator: "\n").stableKeyed { String($0) }) { entry in
                    Text(entry.value).lineLimit(1).minimumScaleFactor(0.6)
                }
            }
            .font(.cubbyCode)
            .foregroundStyle(.white)
            .padding(.horizontal, CubbyTokens.Space.xs)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(.black.opacity(0.6), in: .rect(cornerRadius: CubbyTokens.Radius.chip))
        } else {
            Text(text)
                .font(.cubbyCode)
                .foregroundStyle(.secondary)
        }
    }
}

/// A "Copy diagnostics" toolbar item on every screen that carries developer overlays.
/// Snapshot only on demand: reading a library-wide payload in `body` subscribes this button to
/// every photo's state and repeatedly encodes the entire library while it is being scanned.
package struct CopyDiagnosticsButton<Payload: Encodable>: View {
    package let payload: () -> Payload?

    package init(payload: @escaping () -> Payload?) {
        self.payload = payload
    }

    package var body: some View {
        Button {
            if let value = payload(), let json = DiagnosticJSON.encode(value) {
                Clipboard.copy(json)
            }
        } label: {
            Label("Copy diagnostics", icon: .copy)
        }
        .accessibilityIdentifier("dev.copyDiagnostics")
    }

}

package enum DiagnosticJSON {
    package static func encode(_ payload: some Encodable) -> String? {
        let encoder = JSONEncoder.cubby()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(payload)).map { String(decoding: $0, as: UTF8.self) }
    }
}

/// `RootView`'s bottom strip, one line naming the last request `NativeHTTPTransport`
/// observed through `AppModel.requestTrace`.
#if DEBUG
    package struct RequestTraceStrip: View {
        package let entry: RequestTrace.Entry

        package init(entry: RequestTrace.Entry) {
            self.entry = entry
        }

        package var body: some View {
            DevOverlayText("\(entry.operationID) · \(Int(entry.ms))ms · \(entry.status)")
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.sm)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.bar)
        }
    }
#endif

/// The photo choosers' per-row diagnostic (`PhotoEntityChooser`/`PhotoRelatedDestinationList`): rank
/// position, the winning `combined` score, and which evidence lane it came from.
package struct PhotoChooserRowDiagnostic: Encodable {
    package let id: String
    package let rank: Int
    package let combined: Double?
    package let lane: String

    package init(id: String, rank: Int, combined: Double?, lane: String) {
        self.id = id
        self.rank = rank
        self.combined = combined
        self.lane = lane
    }
}
