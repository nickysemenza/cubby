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
                LabeledContent {
                    if !contextOnly, let amount = category.amount {
                        Text(amount.usdColumn).monospacedDigit()
                    }
                } label: {
                    NavigationLink(value: Route.entityDetail(.spendingCategory, id: category.id)) {
                        Text(category.name)
                    }
                    if category.suggested == true {
                        Text(SpendingCategorySummary.suggestedLabel)
                    }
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
