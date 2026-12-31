import Foundation

/// The one US-dollar spelling: all money is `SUM(Expense.cost)` in USD, written en-US and rounded
/// half away from zero by the Rust formatter the web calls (`ValueFormat.currency`), with a
/// signed threshold for nonzero amounts below display precision, whatever the
/// device locale. Whole dollars drop `.00` (`usd`); a digit-aligned column keeps them
/// (`usdColumn`), as web `fixedCents` table cells.
extension Double {
    public var usd: String { ValueFormat.currency(self) }
    public var usdColumn: String { ValueFormat.columnCurrency(self) }
}

extension Decimal {
    /// A signed change in dollars: `+$12.00` in, `−$3.50` out.
    public var usdChange: String { (self > 0 ? "+" : "") + usdColumn }
    public var usd: String { ValueFormat.currency(NSDecimalNumber(decimal: self).doubleValue) }
    public var usdColumn: String { ValueFormat.columnCurrency(NSDecimalNumber(decimal: self).doubleValue) }
}
