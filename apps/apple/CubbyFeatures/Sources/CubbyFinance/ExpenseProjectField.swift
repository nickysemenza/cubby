import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// An Expense whose items belong to several Projects: each Project's share of the cost, with the
/// shares nobody assigned or priced. An Expense with one Project keeps the ordinary reference row.
package struct ExpenseProjectField: View {
    private let shares: [Share]

    private struct Share {
        let id: String?
        let name: String?
        let amount: Double?
        let incomplete: Bool
    }

    package init(row: EntityRow) {
        shares = (row.raw["projectAllocations"]?.arrayValue ?? []).map {
            Share(
                id: $0["projectId"]?.stringValue, name: $0["projectName"]?.stringValue,
                amount: $0["amount"]?.doubleValue, incomplete: $0["incomplete"]?.boolValue == true)
        }
    }

    package static func applies(to row: EntityRow, field: FieldDescriptor) -> Bool {
        field.detailRenderer == .expenseProject
            && FieldEnvelope.of(row.raw, field: field)?.isAllocated == true
            && row.raw["projectAllocations"]?.arrayValue?.isEmpty == false
    }

    package var body: some View {
        VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
            ForEach(shares.stableKeyed { $0.id ?? "" }) { entry in
                let share = entry.value
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    if let id = share.id {
                        RecordReferenceLink(
                            ref: RecordReference(entity: .project, id: id, title: share.name),
                            hasMenu: false)
                    } else {
                        Text(SharedCopy.Spending.unassigned)
                    }
                    if let amount = share.amount {
                        Text(amount.usdColumn).monospacedDigit()
                    } else {
                        Text(SharedCopy.Spending.unpriced).foregroundStyle(.secondary)
                    }
                }
            }
            if shares.contains(where: \.incomplete) {
                Text(SharedCopy.Spending.incompleteSplit)
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}
