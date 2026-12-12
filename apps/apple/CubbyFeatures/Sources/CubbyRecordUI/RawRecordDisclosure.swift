import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Pretty-printed JSON. The record-level disclosure is developer-overlay content
/// (`EntityDetailContent`); USDA detail also uses it for supplied values it cannot itemize.
package struct RawRecordDisclosure: View {
    let raw: JSONValue

    package init(raw: JSONValue) {
        self.raw = raw
    }

    package var body: some View {
        SheetCard(padding: CubbyTokens.Space.md) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Raw record").cubbyEyebrow()
                Text(prettyJSON)
                    .font(.cubbyCode)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, CubbyTokens.Space.sm)
            }
            .tint(CubbyTokens.graphiteSecondary)
        }
    }

    private var prettyJSON: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(raw), let string = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return string
    }
}
