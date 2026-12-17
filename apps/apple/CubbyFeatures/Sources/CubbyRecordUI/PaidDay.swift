import CubbyKit
import Foundation

/// One point per purchase date, weighted by the number of packs on each expense.
package struct PaidDay: Identifiable {
    package let id: String
    package let date: Date
    package let lines: [ProductPaidPrice]
    package let price: Double

    package init?(day: String, lines: [ProductPaidPrice]) {
        let quantity = lines.reduce(0.0) { $0 + $1.quantity }
        guard quantity > 0, let date = HouseholdDay.date(from: day) else { return nil }
        self.date = date
        self.id = day
        self.lines = lines
        price = lines.reduce(0.0) { $0 + Double($1.costMinor) } / 100 / quantity
    }
}
