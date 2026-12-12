import AppKit
import Foundation
import PDFKit

let good =
    "Amazon.com\nOrder # 123-1234567-1234567\n1 x Synthetic sample $10.00\nTax: $1.00\nGrand Total: $11.00"
let result = try OrderDocument.parse(good)
precondition(result.lines.count == 1 && result.grandTotal == 11 && result.charges.count == 1)
for bad in [
    good.replacingOccurrences(of: "11.00", with: "11.01"), good + "\n111-1234567-1234567",
    "https://www.amazon.com", good.replacingOccurrences(of: "Amazon.com", with: "Other"),
    good.replacingOccurrences(of: "$10.00", with: "CAD $10.00"),
    good.replacingOccurrences(of: "1 x", with: "2 x"),
] {
    precondition((try? OrderDocument.parse(bad)) == nil)
}
print("Balanced order and six refusal cases passed")

let bounds = CGRect(x: 0, y: 0, width: 1400, height: 600)
let view = NSTextView(frame: bounds)
view.backgroundColor = .white
view.textColor = .black
view.font = .systemFont(ofSize: 48)
view.string = good
view.layoutManager?.ensureLayout(for: view.textContainer!)
let pdf = view.dataWithPDF(inside: bounds)
let bitmap = view.bitmapImageRepForCachingDisplay(in: bounds)!
view.cacheDisplay(in: bounds, to: bitmap)
let image = bitmap.representation(using: .png, properties: [:])!
for (data, isPDF) in [(pdf, true), (image, false)] {
    let text = OrderDocument.readDocument(data, pdf: isPDF) ?? ""
    print("Extracted", isPDF ? "PDF" : "image", text)
    let parsed = try OrderDocument.parse(text)
    precondition(parsed.grandTotal == 11 && parsed.lines.count == 1)
    let bytes = try JSONEncoder().encode(parsed)
    let object = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
    precondition(object?["orderedAt"] is NSNull)
}
print("PDF and photo accepted")
