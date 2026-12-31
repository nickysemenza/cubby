import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// What a reviewed classification moves between categories: each category's total before and after,
/// and the signed change. Categories that keep their total are left out.
package struct SpendingCategoryDeltas: View {
    package struct Row: Identifiable {
        package let id: String
        let name: String
        let before: Decimal
        let after: Decimal
        let change: Decimal

        package init(id: String, name: String?, before: Decimal, after: Decimal, change: Decimal) {
            self.id = id
            self.name = name ?? SharedCopy.Spending.uncategorized
            self.before = before
            self.after = after
            self.change = change
        }
    }

    private let rows: [Row]

    package init(_ preview: SpendingClassificationReviewPreview) {
        self.init(
            rows: preview.categoryDeltas.compactMap { delta in
                guard let before = Decimal(string: delta.beforeCents),
                    let after = Decimal(string: delta.afterCents),
                    let change = Decimal(string: delta.deltaCents), change != 0
                else { return nil }
                return Row(
                    id: delta.spendingCategoryId ?? "", name: delta.spendingCategoryName,
                    before: before / 100, after: after / 100, change: change / 100)
            })
    }

    package init(rows: [Row]) {
        self.rows = rows
    }

    package var body: some View {
        ForEach(rows) { row in
            LabeledContent(row.name) {
                VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                    Text("\(row.before.usdColumn) → \(row.after.usdColumn)")
                    Text("\(SharedCopy.Spending.change) \(row.change.usdChange)")
                        .foregroundStyle(CubbyTokens.foreground)
                }
                .monospacedDigit()
            }
        }
    }

    /// The categories an Expense had or gets; a share nobody categorized is named, not blank.
    package static func names(_ categories: [String?]) -> String {
        categories.map { $0 ?? SharedCopy.Spending.uncategorized }.joined(separator: ", ")
    }
}
