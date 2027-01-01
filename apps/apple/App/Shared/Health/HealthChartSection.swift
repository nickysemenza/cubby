import CubbyDesignSystem
import SwiftUI

struct HealthChartSection<Content: View>: View {
    let title: LocalizedStringKey
    let footer: LocalizedStringKey
    let failure: String?
    let retry: @MainActor () async -> Void
    @ViewBuilder let content: Content

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                content
            }
            .sunroomRowOnPhone()

            if let failure {
                InlineLoadFailure(message: failure, retry: retry)
                    .sunroomRowOnPhone()
            }
        } header: {
            Text(title)
        } footer: {
            Text(footer)
        }
    }
}
