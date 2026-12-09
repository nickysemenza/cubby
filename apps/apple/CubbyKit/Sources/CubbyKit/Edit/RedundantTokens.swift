import Foundation

/// Whether a token (a Product tag) only restates a sibling field: the native port of
/// `@cubby/shared/redundant-tokens`, so a Tags chip carries the same warning on both clients.
/// After slug normalization and a trivial singularizer, a tag equal to a restating value's own
/// normalized form restates it ("jacquemus" restates the brand, "pants" a "Pant" category). A
/// token with a digit or `/` (`M18`, `grinder-4.5in`, `1/4-hex`) names a real compatibility shape
/// and is never flagged. The result only proposes a review, never a silent removal.
public enum RedundantTokens {
    public struct Match: Hashable, Sendable {
        /// The original tag, unmodified.
        public let value: String
        /// The restating reason it matched (`brandName`, `classification`, `feature`, `alias`).
        public let reason: String
        /// The restating value it matched, trimmed.
        public let matched: String
    }

    /// The reasons a Product tag is checked against, named for the warning a chip shows.
    public static let productReasonLabels: [String: String] = [
        "brandName": "the brand",
        "classification": "the category",
        "feature": "the category family",
        "alias": "an alias",
    ]

    /// Each value that restates one of `restating` (in its order), order-preserving.
    public static func matches(values: [String], restating: [(reason: String, values: [String])]) -> [Match] {
        let candidates = restating.flatMap { entry in
            entry.values.compactMap { raw -> (reason: String, matched: String, forms: Set<String>)? in
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : (entry.reason, trimmed, forms(trimmed))
            }
        }
        guard !candidates.isEmpty else { return [] }
        return values.compactMap { value in
            guard !value.contains(where: { $0 == "/" || ("0"..."9").contains($0) }) else { return nil }
            let own = forms(value).filter { !$0.isEmpty }
            guard let hit = candidates.first(where: { !$0.forms.isDisjoint(with: own) }) else { return nil }
            return Match(value: value, reason: hit.reason, matched: hit.matched)
        }
    }

    /// The chip warning for `match`: `Restates the brand: Synthetic Brand`.
    public static func warning(_ match: Match) -> String {
        "Restates \(productReasonLabels[match.reason] ?? match.reason): \(match.matched)"
    }

    /// The slug-normalized form and its singular, so either side of a plural pair lines up.
    private static func forms(_ value: String) -> Set<String> {
        var slug = ""
        var pendingDash = false
        for character in value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            if character.isASCII && (character.isLetter || character.isNumber) {
                if pendingDash && !slug.isEmpty { slug.append("-") }
                pendingDash = false
                slug.append(character)
            } else {
                pendingDash = true
            }
        }
        return [slug, singularize(slug)]
    }

    /// A trivial plural stripper: "accessories" -> "accessory", "pants" -> "pant".
    private static func singularize(_ value: String) -> String {
        if value.hasSuffix("ies") && value.count > 3 { return String(value.dropLast(3)) + "y" }
        if value.hasSuffix("s") && !value.hasSuffix("ss") { return String(value.dropLast()) }
        return value
    }
}
