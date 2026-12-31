import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

package struct ExpenseCategoryField: View {
    let row: EntityRow

    private var allocations: Result<SpendingCategoryAllocations, any Error> {
        Result {
            guard let value = row.raw["spendingCategoryAllocations"] else {
                throw DecodingError.dataCorrupted(
                    .init(
                        codingPath: [],
                        debugDescription:
                            "Expense.spendingCategoryAllocations: required allocation evidence is missing"))
            }
            return try value.decoded(SpendingCategoryAllocations.self)
        }
    }

    /// A line whose receipt role nobody confirmed is unclassified; any other line only lacks a category.
    private var missingLabel: String {
        row.raw.recordValue("lineKind")?.stringValue == "unclassified"
            ? "Unclassified" : SharedCopy.Spending.uncategorized
    }

    package init(row: EntityRow) {
        self.row = row
    }

    package var body: some View {
        if let envelope = FieldEnvelope.of(row.raw, key: "spendingCategoryId") {
            if case .missing = envelope.result {
                Text(
                    EntityCatalog[.expense].field("spendingCategoryId").map {
                        envelope.emptyLabel(field: $0)
                    }
                        ?? FieldEnvelope.missingLabel)
            } else if !envelope.unsupportedKinds.isEmpty {
                Text("Unsupported spending category: \(envelope.unsupportedKinds.joined(separator: ", "))")
                    .foregroundStyle(.secondary)
            } else {
                switch allocations {
                case .success(let values): allocationRows(values)
                case .failure(let error):
                    Text(error.userMessage).foregroundStyle(CubbyTokens.destructive)
                        .task { Diagnostics.report(error, context: "expense.spending-category-allocations") }
                }
            }
        } else {
            Text("Expense.fields.spendingCategoryId: required envelope is missing")
                .foregroundStyle(CubbyTokens.destructive)
        }
    }

    @ViewBuilder private func allocationRows(_ allocations: SpendingCategoryAllocations) -> some View {
        if allocations.isEmpty {
            Text(missingLabel)
        } else {
            VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                ForEach(
                    allocations.stableKeyed {
                        "\($0.spendingCategoryId ?? ""):\($0.spendingCategoryName ?? "")"
                    }
                ) { entry in
                    let allocation = entry.value
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                        if let id = allocation.spendingCategoryId {
                            RecordReferenceLink(
                                ref: RecordReference(
                                    entity: .spendingCategory, id: id, title: allocation.spendingCategoryName),
                                hasMenu: false)
                        } else {
                            Text(missingLabel)
                        }
                        if let amount = allocation.amount {
                            Text(amount.usdColumn).monospacedDigit()
                        } else {
                            Text(SharedCopy.Spending.unpriced).foregroundStyle(.secondary)
                        }
                    }
                    if allocation.suggested == true {
                        Text(SpendingCategorySummary.suggestedLabel).font(.caption)
                            .foregroundStyle(.secondary)
                    } else if allocation.incomplete {
                        Text("Classification is incomplete").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}
