import CubbyKit
import Foundation

/// One point per purchase date, weighted by the number of packs on each expense.
package struct PaidDay: Identifiable {
    package let id: String
    package let date: Date
    package let lines: [ProductPaidPrice]
    package let price: Double

    init?(day: String, lines: [ProductPaidPrice]) {
        let quantity = lines.reduce(0.0) { $0 + $1.quantity }
        guard quantity > 0, let date = HouseholdDay.date(from: day) else { return nil }
        self.date = date
        self.id = day
        self.lines = lines
        price = lines.reduce(0.0) { $0 + Double($1.costMinor) } / 100 / quantity
    }

    /// `lines` by purchase date, oldest first.
    package static func days(_ lines: [ProductPaidPrice]) -> [PaidDay] {
        Dictionary(grouping: lines, by: \.date)
            .compactMap { PaidDay(day: $0.key, lines: $0.value) }
            .sorted { $0.date < $1.date }
    }
}
