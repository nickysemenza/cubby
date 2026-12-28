#if os(iOS)
    nonisolated struct WardrobeMarkerSelection: Equatable {
        var tailoring: Int
        var discard: Int
        var both: Int

        func overlapRange(stock: Int) -> ClosedRange<Int> {
            let maximum = min(tailoring, discard)
            let minimum = max(0, tailoring - (stock - discard))
            return min(minimum, maximum)...maximum
        }

        mutating func constrainOverlap(stock: Int) {
            let overlap = overlapRange(stock: stock)
            both = min(max(both, overlap.lowerBound), overlap.upperBound)
        }

        func isValid(stock: Int) -> Bool {
            guard stock > 0, (0...stock).contains(tailoring), (0...stock).contains(discard) else {
                return false
            }
            return overlapRange(stock: stock).contains(both)
        }
    }
#endif
