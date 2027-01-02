import CubbyKit
import Foundation

nonisolated struct InventoryShelfMarkerSelection: Equatable {
    struct Overlap: Identifiable {
        let otherTags: [String]
        let taggedQuantity: Double
        let totalQuantity: Double

        var id: [String] { otherTags }
    }

    let stock: Double
    private(set) var groups: [InventoryTagGroup]

    init(groups: [InventoryTagGroup], stock: Double) {
        self.stock = stock
        self.groups = Self.combined(groups)
    }

    var tags: [String] {
        Set(groups.flatMap(\.tags)).sorted()
    }

    func quantity(tag: String) -> Double {
        inventoryShelfTaggedQuantity(in: groups, tag: tag)
    }

    func overlaps(for tag: String) -> [Overlap] {
        var counts: [[String]: (total: Double, tagged: Double)] = [:]
        for group in groups {
            let others = group.tags.filter { $0 != tag }
            counts[others, default: (0, 0)].total += group.quantity
            if others.count != group.tags.count {
                counts[others, default: (0, 0)].tagged += group.quantity
            }
        }
        let untagged = stock - groups.reduce(0) { $0 + $1.quantity }
        if untagged > 0 { counts[[], default: (0, 0)].total += untagged }
        return counts.keys.sorted(by: { $0.lexicographicallyPrecedes($1) }).map { otherTags in
            let count = counts[otherTags, default: (0, 0)]
            return Overlap(otherTags: otherTags, taggedQuantity: count.tagged, totalQuantity: count.total)
        }
    }

    mutating func setQuantity(_ quantity: Double, tag: String, alongside otherTags: [String]) {
        guard let overlap = overlaps(for: tag).first(where: { $0.otherTags == otherTags }),
            (0...overlap.totalQuantity).contains(quantity)
        else { return }

        let tagged = (otherTags + [tag]).sorted()
        groups.removeAll { $0.tags == otherTags || $0.tags == tagged }
        groups = Self.combined(
            groups + [
                InventoryTagGroup(tags: otherTags, quantity: overlap.totalQuantity - quantity),
                InventoryTagGroup(tags: tagged, quantity: quantity),
            ])
    }

    mutating func setWholeEntry(_ applied: Bool, tag: String) {
        let otherTags = tags.filter { $0 != tag }
        let updated = otherTags + (applied ? [tag] : [])
        groups = Self.combined([InventoryTagGroup(tags: updated, quantity: stock)])
    }

    mutating func clear(_ tag: String) {
        groups = Self.combined(
            groups.map { group in
                InventoryTagGroup(tags: group.tags.filter { $0 != tag }, quantity: group.quantity)
            })
    }

    static func availableQuantity(stock: Double, groups: [InventoryTagGroup]) -> Double {
        let unavailable = groups.reduce(0.0) { total, group in
            let excluded = group.tags.contains { tag in
                let normalized = normalizedTag(tag).lowercased()
                return normalized == "needs tailoring" || normalized == "to discard"
            }
            return total + (excluded ? group.quantity : 0)
        }
        return max(0, stock - unavailable)
    }

    static func normalizedTag(_ value: String) -> String {
        // Match the whitespace recognised by the inventoryTag schema's JavaScript trim and \s.
        value.precomposedStringWithCanonicalMapping
            .replacingOccurrences(
                of:
                    #"[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+"#,
                with: " ", options: .regularExpression
            )
            .trimmingCharacters(in: CharacterSet(charactersIn: " "))
    }

    private static func combined(_ groups: [InventoryTagGroup]) -> [InventoryTagGroup] {
        var quantities: [[String]: Double] = [:]
        for group in groups where !group.tags.isEmpty && group.quantity > 0 {
            quantities[Set(group.tags).sorted(), default: 0] += group.quantity
        }
        return quantities.keys.sorted(by: { $0.lexicographicallyPrecedes($1) }).map { tags in
            InventoryTagGroup(tags: tags, quantity: quantities[tags, default: 0])
        }
    }
}
