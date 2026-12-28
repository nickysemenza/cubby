#if os(iOS)
    import Foundation

    /// A local, deliberately small representation of an owned stock row.
    struct WardrobeOutfitPiece: Identifiable, Hashable {
        let id: String
        let title: String
        let type: String?
        let color: String?
        let secondaryColor: String?
        let imageURL: URL?
        let availableQuantity: Double

        var slot: WardrobeOutfitSlot? {
            switch type?.lowercased().replacingOccurrences(of: "_", with: "-") {
            case "shirt", "t-shirt", "tee", "blouse", "tank", "camisole", "sweater", "sweatshirt", "top",
                "polo", "polo shirt", "tank top", "spaghetti-strap tank", "crop top", "cardigan", "hoodie",
                "vest":
                .top
            case "pants", "trousers", "jeans", "shorts", "skirt", "leggings", "bottom", "skort": .bottom
            case "dress", "jumpsuit", "romper": .onePiece
            case "shoes", "shoe", "sneakers", "sneaker", "sandals", "sandal", "boots", "boot", "flats",
                "flat", "heels", "heel", "loafers", "loafer", "flip-flop", "slipper":
                .shoes
            default: nil
            }
        }
    }

    enum WardrobeOutfitSlot: String, Hashable {
        case top, bottom, onePiece, shoes
    }

    struct WardrobeOutfit: Identifiable {
        let id: String
        var pieces: [WardrobeOutfitPiece]
        let explanation: String
    }

    enum WardrobeOutfitMatching {
        static let colors = [
            "black", "white", "gray", "grey", "cream", "gold", "silver", "brown", "beige", "blue", "navy",
            "green", "red", "pink", "purple", "yellow", "orange",
        ]

        static func make(pieces: [WardrobeOutfitPiece], prompt: String, photoColor: String?)
            -> [WardrobeOutfit]
        {
            let words = prompt.lowercased().split { !$0.isLetter }.map(String.init)
            let exclusions = Set(
                zip(words, words.dropFirst()).compactMap { previous, word in
                    ["no", "without", "exclude"].contains(previous) ? word : nil
                })
            let tokens = Set(words).subtracting(exclusions)
            let requestedColors = Set(colors.filter { tokens.contains($0) }).union(
                photoColor.map { [$0] } ?? [])
            let flatOnly = tokens.contains("flat") || tokens.contains("flats")
            let available = pieces.filter { piece in
                guard piece.availableQuantity >= 1, piece.slot != nil else { return false }
                let attributes = Set(
                    "\(piece.title) \(piece.type ?? "") \(piece.color ?? "") \(piece.secondaryColor ?? "")"
                        .lowercased().split { !$0.isLetter }.map(String.init))
                if !exclusions.isDisjoint(with: attributes) { return false }
                if flatOnly && piece.slot == .shoes {
                    let name = "\(piece.title) \(piece.type ?? "")".lowercased()
                    return ["flat", "sneaker", "trainer", "loafer", "sandals", "sandal", "flip-flop"].contains
                    { name.contains($0) } && !["heel", "wedge"].contains { name.contains($0) }
                }
                return true
            }
            // These are modest type-based suggestions, not claims about fit or formality.
            let casual = !tokens.isDisjoint(with: ["casual", "relaxed"])
            let dressy = !tokens.isDisjoint(with: ["dressy", "formal", "dinner"])
            let warm = !tokens.isDisjoint(with: ["warm", "summer", "hot"])
            func score(_ item: WardrobeOutfitPiece) -> Int {
                let kind = (item.type ?? "").lowercased()
                let colorScore =
                    [item.color, item.secondaryColor].compactMap { $0?.lowercased() }
                        .contains { requestedColors.contains($0) } ? 3 : 0
                let titleWords = Set(item.title.lowercased().split { !$0.isLetter }.map(String.init))
                var value = colorScore + tokens.intersection(titleWords).count
                if casual && ["t-shirt", "tank top", "jeans", "shorts", "sneaker"].contains(kind) {
                    value += 2
                }
                if dressy
                    && ["blouse", "shirt", "dress", "jumpsuit", "skirt", "pants", "loafer", "flat", "heel"]
                        .contains(kind)
                {
                    value += 2
                }
                if warm
                    && [
                        "tank top", "spaghetti-strap tank", "shorts", "skirt", "skort", "dress", "sandal",
                        "flip-flop",
                    ].contains(kind)
                {
                    value += 2
                }
                return value
            }
            struct Scored {
                let piece: WardrobeOutfitPiece
                let score: Int
            }
            let scored = available.map { Scored(piece: $0, score: score($0)) }
            func ranked(_ slot: WardrobeOutfitSlot) -> [Scored] {
                Array(
                    scored.filter { $0.piece.slot == slot }.sorted {
                        $0.score == $1.score
                            ? $0.piece.title.localizedStandardCompare($1.piece.title) == .orderedAscending
                            : $0.score > $1.score
                    }.prefix(12))
            }
            let tops = ranked(.top), bottoms = ranked(.bottom), dresses = ranked(.onePiece),
                shoes = ranked(.shoes)
            guard !shoes.isEmpty else { return [] }
            var best: (pieces: [WardrobeOutfitPiece], score: Int)?
            var runnerUp: (pieces: [WardrobeOutfitPiece], score: Int)?
            func consider(_ items: [Scored]) {
                let pieces = items.map(\.piece)
                let neutral = Set(["black", "white", "gray", "grey", "cream", "beige", "brown", "navy"])
                let accents = Set(pieces.compactMap { $0.color?.lowercased() }).subtracting(neutral)
                let candidate = (
                    pieces: pieces, score: items.map(\.score).reduce(0, +) + (accents.count <= 1 ? 1 : 0)
                )
                if candidate.score > (best?.score ?? Int.min) {
                    runnerUp = best
                    best = candidate
                } else if candidate.score > (runnerUp?.score ?? Int.min) {
                    runnerUp = candidate
                }
            }
            for dress in dresses { for shoe in shoes { consider([dress, shoe]) } }
            for top in tops { for bottom in bottoms { for shoe in shoes { consider([top, bottom, shoe]) } } }
            guard let first = best?.pieces else { return [] }
            let second = runnerUp?.pieces
            func outfit(_ pieces: [WardrobeOutfitPiece]) -> WardrobeOutfit {
                let matched = pieces.first { item in
                    [item.color, item.secondaryColor].compactMap { $0?.lowercased() }.contains {
                        requestedColors.contains($0)
                    }
                }
                let explanation: String
                if let matched,
                    let color = [matched.color, matched.secondaryColor].compactMap({ $0 }).first(where: {
                        requestedColors.contains($0.lowercased())
                    })
                {
                    explanation = "\(matched.title) matches the \(color.lowercased()) color cue."
                } else if casual || dressy || warm {
                    let cue = casual ? "casual" : (dressy ? "dressy or dinner" : "warm-weather")
                    explanation =
                        "Garment types were ranked for your \(cue) cue; check whether they suit the occasion."
                } else if flatOnly {
                    explanation =
                        "Shoes described as flats, sneakers, loafers or sandals were chosen for your request."
                } else {
                    explanation = "A complete combination of available pieces from your wardrobe."
                }
                return WardrobeOutfit(
                    id: pieces.map(\.id).joined(separator: "|"), pieces: pieces, explanation: explanation)
            }
            return [first, second].compactMap { $0 }.map(outfit)
        }

        static func alternatives(
            for piece: WardrobeOutfitPiece, in outfit: WardrobeOutfit, pieces: [WardrobeOutfitPiece],
            prompt: String
        ) -> [WardrobeOutfitPiece] {
            let words = prompt.lowercased().split { !$0.isLetter }.map(String.init)
            let exclusions = Set(
                zip(words, words.dropFirst()).compactMap { previous, word in
                    ["no", "without", "exclude"].contains(previous) ? word : nil
                })
            let flatOnly =
                (words.contains("flat") && !exclusions.contains("flat"))
                || (words.contains("flats") && !exclusions.contains("flats"))
            return pieces.filter { candidate in
                candidate.availableQuantity >= 1 && candidate.slot == piece.slot && candidate.id != piece.id
                    && !outfit.pieces.contains(candidate)
                    && {
                        let attributes = Set(
                            "\(candidate.title) \(candidate.type ?? "") \(candidate.color ?? "") \(candidate.secondaryColor ?? "")"
                                .lowercased().split { !$0.isLetter }.map(String.init))
                        guard exclusions.isDisjoint(with: attributes) else { return false }
                        guard flatOnly && candidate.slot == .shoes else { return true }
                        let name = "\(candidate.title) \(candidate.type ?? "")".lowercased()
                        return ["flat", "sneaker", "trainer", "loafer", "sandals", "sandal", "flip-flop"]
                            .contains { name.contains($0) }
                            && !["heel", "wedge"].contains { name.contains($0) }
                    }()
            }
            .sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        }
    }
#endif
