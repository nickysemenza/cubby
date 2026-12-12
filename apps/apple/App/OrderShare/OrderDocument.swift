import Foundation
import PDFKit
import Vision

/// Conservative single-order receipt format. Reject partial reads, adjustments,
/// conflicting identifiers and unbalanced totals before presenting any draft.
enum OrderDocument {
    nonisolated static func readDocument(_ data: Data, pdf: Bool) -> String? {
        guard data.count <= 12 * 1024 * 1024 else { return nil }
        if pdf {
            guard let document = PDFDocument(data: data), document.pageCount <= 8 else { return nil }
            return document.string
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        do {
            try VNImageRequestHandler(data: data).perform([request])
            return request.results?.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        } catch { return nil }
    }

    static func parse(_ text: String) throws -> SharedOrder.Order {
        let bad = SharedOrder.Failure.invalid
        let upper = text.uppercased()
        guard
            !upper.contains(/[€£¥₹₩₽]/),
            !upper.contains(/\b(CAD|AUD|NZD|MXN|HKD|SGD|EUR|GBP|INR|JPY|CNY|BRL|TWD)\b/),
            !upper.contains(/\b(C|CA|AU|A|NZ|HK|MX|S|NT|R)\s*\$/)
        else { throw bad }
        let rows = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        guard rows.contains(where: { $0.lowercased().contains("amazon.com") }) else { throw bad }
        let numbers = text.matches(of: /\b[0-9]{3}-[0-9]{7}-[0-9]{7}\b/)
        let ids = Set(numbers.map { String($0.output) })
        guard ids.count == 1, let id = ids.first else { throw bad }
        var lines: [SharedOrder.Line] = []
        var charges: [SharedOrder.Charge] = []
        var total: Decimal?
        var sum = Decimal.zero
        for row in rows where row.contains("$") {
            guard let match = row.wholeMatch(of: /(.+?)\s+\$([0-9]{1,6}\.[0-9]{2})/),
                let value = Decimal(string: String(match.2), locale: Locale(identifier: "en_US_POSIX"))
            else { throw bad }
            let label = String(match.1)
            switch label.lowercased() {
            case "grand total:", "order total:":
                guard total == nil else { throw bad }
                total = value
                continue
            case "tax:", "estimated tax to be collected:", "shipping & handling:":
                charges.append(
                    .init(
                        kind: label.lowercased().hasPrefix("shipping") ? "shipping" : "tax", label: label,
                        amount: value))
            case "item(s) subtotal:", "total before tax:":
                continue
            default:
                guard let item = label.wholeMatch(of: /1\s+(?:x|×|of:)\s+(.+)/) else { throw bad }
                lines.append(.init(title: String(item.1), quantity: 1, amount: value))
            }
            sum += value
        }
        guard !lines.isEmpty, lines.count <= 200, sum > 0, total == sum else { throw bad }
        return .init(
            retailer: "amazon", orderId: id,
            pageUrl: "https://www.amazon.com/gp/your-account/order-details?orderID=" + id,
            orderedAt: nil, currency: "USD", grandTotal: total, lines: lines, charges: charges,
            extractorVersion: "amazon-ios-document-0.1.0")
    }
}
