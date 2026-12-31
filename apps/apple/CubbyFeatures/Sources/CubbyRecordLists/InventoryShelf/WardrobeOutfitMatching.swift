import CubbyKit
import Foundation

/// A stock row for display. Looks and exclusions use the Product variant, regardless of copy.
struct WardrobeOutfitPiece: Identifiable, Hashable {
    let id: String
    let productId: String
    let title: String
    let type: String?
    let color: String?
    let secondaryColor: String?
    let imageURL: URL?
    let availableQuantity: Double
    /// How the piece's color is drawn and named. Matching reads the families above.
    var shade: ProductColorFact? = nil

    var kind: String { (type ?? "").lowercased().replacingOccurrences(of: "_", with: "-") }

    var slot: WardrobeOutfitSlot? {
        switch kind {
        case "shirt", "t-shirt", "tee", "blouse", "tank", "camisole", "sweater", "sweatshirt", "top",
            "polo", "polo shirt", "tank top", "spaghetti-strap tank", "crop top", "cardigan", "hoodie",
            "vest":
            .top
        case "pants", "trousers", "jeans", "shorts", "skirt", "leggings", "bottom", "skort": .bottom
        case "dress", "jumpsuit", "romper": .onePiece
        case "shoes", "shoe", "sneakers", "sneaker", "sandals", "sandal", "boots", "boot", "flats",
            "flat", "heels", "heel", "loafers", "loafer", "flip-flop", "slipper", "pump", "pumps",
            "clog", "clogs", "mule", "mules", "dress shoe", "dress shoes", "dress-shoe", "dress-shoes":
            .shoes
        case "blazer", "jacket", "coat", "raincoat": .outerwear
        case "hat", "scarf", "belt", "gloves", "socks", "tights": .accessory
        default: nil
        }
    }
}

enum WardrobeOutfitSlot: String, CaseIterable {
    case top, bottom, onePiece, shoes, outerwear, accessory
}

struct WardrobeOutfit: Identifiable {
    let id: String
    let pieces: [WardrobeOutfitPiece]
    let explanation: String
    let gaps: [String]

    init(id: String, pieces: [WardrobeOutfitPiece], explanation: String, gaps: [String] = []) {
        self.id = id
        self.pieces = pieces
        self.explanation = explanation
        var seen: Set<String> = []
        self.gaps = gaps.filter { seen.insert($0).inserted }
    }

    var productIDs: Set<String> { Set(pieces.map(\.productId)) }
}

enum WardrobeOutfitMatching {
    private static let colors = [
        "black", "white", "gray", "grey", "cream", "gold", "silver", "brown", "beige", "blue", "navy",
        "green", "red", "pink", "purple", "yellow", "orange",
    ]
    private static let neutral: Set<String> = [
        "black", "white", "gray", "grey", "cream", "beige", "brown", "navy",
    ]
    private static let candidateLimit = 80

    static func availableQuantity(stock: Double, groups: [InventoryTagGroup]) -> Double {
        let unavailable = groups.reduce(0.0) { total, group in
            let excluded = group.tags.contains { tag in
                let normalized = InventoryShelfMarkerSelection.normalizedTag(tag).lowercased()
                return normalized == "needs tailoring" || normalized == "to discard"
            }
            return total + (excluded ? group.quantity : 0)
        }
        return max(0, stock - unavailable)
    }

    static func make(
        pieces: [WardrobeOutfitPiece], prompt: String, photoColor: String?, anchorProductID: String? = nil,
        excludedProductIDs: Set<String> = []
    ) -> [WardrobeOutfit] {
        let cues = PromptCues(prompt, photoColor: photoColor)
        let eligible = eligiblePieces(in: pieces, cues: cues, excluding: excludedProductIDs)
        let anchor = eligible.first { $0.productId == anchorProductID }
        if anchorProductID != nil && anchor == nil { return [] }

        let ranks = rankedBySlot(eligible, cues: cues)
        let scores = Dictionary(uniqueKeysWithValues: eligible.map { ($0.productId, cues.score($0)) })
        let shapes: [[WardrobeOutfitSlot]] = [[.top, .bottom, .shoes], [.onePiece, .shoes]]
        var combinations: [Combination] = []
        for shape in shapes {
            if let slot = anchor?.slot, !shape.contains(slot), slot != .outerwear, slot != .accessory {
                continue
            }

            var groups: [[WardrobeOutfitPiece]] = []
            for slot in shape {
                if let anchor, anchor.slot == slot {
                    groups.append([anchor])
                } else if let ranked = ranks[slot], !ranked.isEmpty {
                    groups.append(Array(ranked.prefix(12)))
                }
            }

            let anchorAddsPiece = anchor?.slot == .outerwear || anchor?.slot == .accessory
            guard groups.count + (anchorAddsPiece ? 1 : 0) >= 2 else { continue }

            let sets = groups.reduce([[WardrobeOutfitPiece]()]) { combinations, group in
                combinations.flatMap { prefix in group.map { prefix + [$0] } }
            }
            for set in sets {
                let ordered = anchored(set, by: anchor)
                let accents = Set(ordered.compactMap { $0.color?.lowercased() }).subtracting(neutral)
                combinations.append(
                    Combination(
                        pieces: ordered, missingCount: shape.count - groups.count,
                        score: ordered.reduce(0) { $0 + (scores[$1.productId] ?? 0) }
                            + (accents.count <= 1 ? 1 : 0)))
            }
        }

        // Keep both options at the best available level of completeness.
        let ranked = combinations.sorted {
            if $0.missingCount != $1.missingCount { return $0.missingCount < $1.missingCount }
            return $0.score > $1.score
        }
        guard let best = ranked.first else { return [] }
        var seen: Set<[String]> = []
        var outfits: [WardrobeOutfit] = []
        for combination in ranked where combination.missingCount == best.missingCount {
            let pieces = combination.pieces
            let ids = pieces.map(\.productId).sorted()
            guard seen.insert(ids).inserted else { continue }
            outfits.append(
                WardrobeOutfit(
                    id: ids.joined(separator: "|"), pieces: pieces,
                    explanation: cues.explanation(for: pieces), gaps: gaps(for: pieces)))
            if outfits.count == 2 { break }
        }
        return outfits
    }

    static func alternatives(
        for piece: WardrobeOutfitPiece, in outfit: WardrobeOutfit, pieces: [WardrobeOutfitPiece],
        prompt: String, anchorProductID: String? = nil, excludedProductIDs: Set<String> = []
    ) -> [WardrobeOutfitPiece] {
        guard piece.productId != anchorProductID, let slot = piece.slot else { return [] }
        let cues = PromptCues(prompt)
        let excluded = outfit.productIDs.union(excludedProductIDs)
        return eligiblePieces(in: pieces, cues: cues, excluding: excluded)
            .filter { $0.slot == slot }
            .sorted(by: titledBefore)
    }

    static func isExcluded(_ piece: WardrobeOutfitPiece, by prompt: String) -> Bool {
        !PromptCues(prompt).allows(piece)
    }

    /// Apply exclusions locally before the cap. Cycle through slots so a large category
    /// cannot consume the entire list of garments sent for review.
    static func hostedCandidates(
        from pieces: [WardrobeOutfitPiece], prompt: String, photoColor: String?, anchorProductID: String?,
        excludedProductIDs: Set<String>
    ) -> [WardrobeOutfitPiece] {
        let cues = PromptCues(prompt, photoColor: photoColor)
        let eligible = eligiblePieces(in: pieces, cues: cues, excluding: excludedProductIDs)
        let anchor = eligible.first { $0.productId == anchorProductID }
        if anchorProductID != nil && anchor == nil { return [] }

        let ranks = rankedBySlot(eligible.filter { $0.productId != anchorProductID }, cues: cues)
        var result = anchor.map { [$0] } ?? []
        for index in 0..<(ranks.values.map(\.count).max() ?? 0) {
            for slot in WardrobeOutfitSlot.allCases {
                if result.count == candidateLimit { return result }
                if let group = ranks[slot], group.indices.contains(index) {
                    result.append(group[index])
                }
            }
        }
        return result
    }

    static func validatedHostedOutfits(
        _ outfits: [WardrobeOutfit], reviewedProductIDs: Set<String>, currentPieces: [WardrobeOutfitPiece],
        prompt: String, anchorProductID: String?, excludedProductIDs: Set<String>
    ) -> [WardrobeOutfit] {
        let eligible = eligiblePieces(
            in: currentPieces, cues: PromptCues(prompt), excluding: excludedProductIDs)
        let byID = Dictionary(uniqueKeysWithValues: eligible.map { ($0.productId, $0) })
        var seen: Set<Set<String>> = []
        let validated = outfits.compactMap { outfit -> WardrobeOutfit? in
            let ids = outfit.productIDs
            guard ids.count >= 2, ids.count == outfit.pieces.count, ids.isSubset(of: reviewedProductIDs),
                anchorProductID.map(ids.contains) ?? true
            else { return nil }
            let pieces = outfit.pieces.compactMap { byID[$0.productId] }
            guard pieces.count == ids.count, seen.insert(ids).inserted else { return nil }
            let ordered = anchored(pieces, by: anchorProductID.flatMap { byID[$0] })
            return WardrobeOutfit(
                id: ids.sorted().joined(separator: "|"), pieces: ordered, explanation: outfit.explanation,
                gaps: outfit.gaps.isEmpty ? gaps(for: ordered) : outfit.gaps)
        }
        return Array(validated.prefix(2))
    }

    static func gaps(for pieces: [WardrobeOutfitPiece]) -> [String] {
        let slots = Set(pieces.compactMap(\.slot))
        var gaps: [String] = []
        if !slots.contains(.onePiece) {
            if !slots.contains(.top) { gaps.append("No top in this pairing.") }
            if !slots.contains(.bottom) { gaps.append("Choose pants, shorts or a skirt to go with this.") }
        }
        if !slots.contains(.shoes) { gaps.append("No footwear in this pairing.") }
        return gaps
    }

    private struct Combination {
        let pieces: [WardrobeOutfitPiece]
        let missingCount: Int
        let score: Int
    }

    private static func anchored(_ pieces: [WardrobeOutfitPiece], by anchor: WardrobeOutfitPiece?)
        -> [WardrobeOutfitPiece]
    {
        guard let anchor else { return pieces }
        return [anchor] + pieces.filter { $0.productId != anchor.productId }
    }

    private static func eligiblePieces(
        in pieces: [WardrobeOutfitPiece], cues: PromptCues, excluding excluded: Set<String>
    ) -> [WardrobeOutfitPiece] {
        var seen: Set<String> = []
        return pieces.filter { piece in
            piece.availableQuantity >= 1 && piece.slot != nil && !excluded.contains(piece.productId)
                && cues.allows(piece) && seen.insert(piece.productId).inserted
        }
    }

    private static func rankedBySlot(_ pieces: [WardrobeOutfitPiece], cues: PromptCues)
        -> [WardrobeOutfitSlot: [WardrobeOutfitPiece]]
    {
        let ranked = pieces.map { (piece: $0, score: cues.score($0)) }.sorted {
            $0.score == $1.score ? titledBefore($0.piece, $1.piece) : $0.score > $1.score
        }
        var groups: [WardrobeOutfitSlot: [WardrobeOutfitPiece]] = [:]
        for entry in ranked {
            if let slot = entry.piece.slot { groups[slot, default: []].append(entry.piece) }
        }
        return groups
    }

    private static func titledBefore(_ left: WardrobeOutfitPiece, _ right: WardrobeOutfitPiece) -> Bool {
        let order = left.title.localizedStandardCompare(right.title)
        return order == .orderedSame ? left.productId < right.productId : order == .orderedAscending
    }

    private static let singularGarments: Set<String> = [
        "blazer", "blouse", "boot", "bottom", "camisole", "cardigan", "clog", "coat", "dress", "flat",
        "flip-flop", "heel", "hoodie", "jacket", "jumpsuit", "loafer", "mule", "polo", "pump", "romper",
        "sandal", "shirt", "shoe", "skirt", "skort", "slipper", "sneaker", "stiletto", "sweater",
        "sweatshirt", "tank", "tee", "top", "trainer", "t-shirt", "vest", "wedge",
    ]

    private static func words(_ text: String) -> [String] {
        text.lowercased().split { !$0.isLetter && $0 != "-" }.map { word in
            if word == "dresses" { return "dress" }
            if ["high-heel", "high-heels", "high-heeled", "heeled"].contains(word) { return "heel" }
            let singular = String(word.dropLast())
            return word.hasSuffix("s") && singularGarments.contains(singular) ? singular : String(word)
        }
    }

    private struct PromptCues {
        let tokens: Set<String>
        let exclusions: Set<String>
        let requestedColors: Set<String>

        var flatOnly: Bool { tokens.contains("flat") }
        var casual: Bool { !tokens.isDisjoint(with: ["casual", "relaxed"]) }
        var dressy: Bool { !tokens.isDisjoint(with: ["dressy", "formal", "dinner"]) }
        var warm: Bool { !tokens.isDisjoint(with: ["warm", "summer", "hot"]) }

        init(_ prompt: String, photoColor: String? = nil) {
            let clauses = prompt.split { ".;!?\n".contains($0) }
            let negations: Set<String> = ["no", "without", "exclude", "avoid", "skip"]
            let modifiers: Set<String> = ["any", "high"]
            let conjunctions: Set<String> = ["and", "or", "nor"]
            let knownTerms = singularGarments.union(colors).union(["footwear", "jeans", "pants", "shorts"])
            var excluded: Set<String> = []
            var positive: Set<String> = []
            for clause in clauses {
                var afterExclusion = false
                for fragment in clause.split(separator: ",") {
                    let fragmentWords = words(String(fragment))
                    // A bare garment or color after a comma can continue an exclusion list.
                    let bareTerms = fragmentWords.filter {
                        !modifiers.contains($0) && !conjunctions.contains($0)
                    }
                    if afterExclusion, bareTerms.count == 1, let term = bareTerms.first,
                        knownTerms.contains(term)
                    {
                        excluded.insert(term)
                        continue
                    }
                    var takingExclusion = false
                    afterExclusion = false
                    for (index, token) in fragmentWords.enumerated() {
                        if negations.contains(token) {
                            takingExclusion = true
                            afterExclusion = false
                        } else if takingExclusion && modifiers.contains(token) {
                            continue
                        } else if takingExclusion {
                            excluded.insert(token)
                            takingExclusion = false
                            afterExclusion = true
                        } else if afterExclusion && conjunctions.contains(token) {
                            let next = fragmentWords.dropFirst(index + 1).first { !modifiers.contains($0) }
                            takingExclusion = next.map(knownTerms.contains) ?? false
                            afterExclusion = false
                        } else {
                            positive.insert(token)
                            afterExclusion = false
                        }
                    }
                }
            }
            exclusions = excluded
            tokens = positive.subtracting(excluded)
            requestedColors = Set(colors).intersection(tokens).union(photoColor.map { [$0] } ?? [])
        }

        func allows(_ piece: WardrobeOutfitPiece) -> Bool {
            let name = "\(piece.title) \(piece.kind)"
            let attributes = "\(name) \(piece.color ?? "") \(piece.secondaryColor ?? "")"
            var terms = Set(words(attributes) + words(attributes.replacingOccurrences(of: "-", with: " ")))
            switch piece.slot {
            case .top: terms.insert("top")
            case .bottom: terms.insert("bottom")
            case .shoes: terms.formUnion(["shoe", "footwear"])
            case .outerwear: terms.insert("outerwear")
            case .accessory: terms.insert("accessory")
            case .onePiece, nil: break
            }
            if !terms.isDisjoint(with: ["heel", "wedge", "stiletto", "pump"]) { terms.insert("heel") }
            if !terms.isDisjoint(with: ["sneaker", "trainer"]) { terms.formUnion(["sneaker", "trainer"]) }
            if terms.contains("flip-flop") { terms.insert("sandal") }
            guard exclusions.isDisjoint(with: terms) else { return false }
            guard flatOnly && piece.slot == .shoes else { return true }
            return !terms.isDisjoint(with: ["flat", "sneaker", "trainer", "loafer", "sandal", "flip-flop"])
                && !terms.contains("heel")
        }

        func score(_ piece: WardrobeOutfitPiece) -> Int {
            var score =
                tokens.intersection(words(piece.title)).count + 2
                * tokens.intersection(words(piece.kind)).count
            if matchingColor(of: piece) != nil { score += 3 }
            if casual && ["t-shirt", "tank top", "jeans", "shorts", "sneaker"].contains(piece.kind) {
                score += 2
            }
            if dressy
                && ["blouse", "shirt", "dress", "jumpsuit", "skirt", "pants", "loafer", "flat", "heel"]
                    .contains(piece.kind)
            {
                score += 2
            }
            if warm
                && [
                    "tank top", "spaghetti-strap tank", "shorts", "skirt", "skort", "dress", "sandal",
                    "flip-flop",
                ]
                .contains(piece.kind)
            {
                score += 2
            }
            return score
        }

        func explanation(for pieces: [WardrobeOutfitPiece]) -> String {
            for piece in pieces {
                if let color = matchingColor(of: piece) {
                    return "\(piece.title) matches the \(color) color cue."
                }
            }
            if dressy { return "Chosen from garment types that may suit dinner or a dressier occasion." }
            if casual { return "Chosen from garment types that may suit a casual occasion." }
            if warm { return "Chosen from garment types that may suit warm weather." }
            if flatOnly && pieces.contains(where: { $0.slot == .shoes }) {
                return "The footwear is labeled or described as a flat style."
            }
            return ""
        }

        private func matchingColor(of piece: WardrobeOutfitPiece) -> String? {
            [piece.color, piece.secondaryColor].compactMap { $0?.lowercased() }
                .first(where: requestedColors.contains)
        }
    }
}
