import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

package struct SpendingCategorySummaryView: View {
    package let summary: SpendingCategorySummary
    package let contextOnly: Bool

    package init(summary: SpendingCategorySummary, contextOnly: Bool) {
        self.summary = summary
        self.contextOnly = contextOnly
    }

}

package extension SpendingCategorySummaryView {
    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(summary.classificationLabel).font(.headline)
            if summary.state != .notApplicable {
                Text(
                    summary.lineCount == 0
                        ? "No linked expense lines."
                        : "\(summary.categorizedLineCount) of \(summary.lineCount) expense lines classified."
                )
                .font(.caption).foregroundStyle(.secondary)
            }
            ForEach(summary.categories, id: \.id) { category in
                NavigationLink(value: Route.entityDetail(.spendingCategory, id: category.id)) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(category.name)
                            if category.suggested == true {
                                Text(SpendingCategorySummary.suggestedLabel)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: CubbyTokens.Space.sm)
                        if !contextOnly, let amount = category.amount {
                            Text(amount.usdColumn)
                                .monospacedDigit()
                                .foregroundStyle(CubbyTokens.foreground)
                        }
                    }
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
                }
            }
            if !summary.categories.isEmpty {
                if contextOnly {
                    Text(
                        "Categories describe linked expenses. Settlement amounts are not attributed to categories."
                    )
                    .font(.caption).foregroundStyle(.secondary)
                } else if !summary.amountsKnown {
                    Text("Some expense amounts are unknown.").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }
}
