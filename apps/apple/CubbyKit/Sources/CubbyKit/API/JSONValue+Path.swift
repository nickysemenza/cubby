import Foundation

extension JSONValue {
    /// Read the canonical effective result without reviving a removed or unavailable value.
    /// Callers needing assignment, freshness or work inspect the envelope separately.
    public func recordValue(_ key: String) -> JSONValue? {
        guard let envelope = self["fields"]?[key] else { return self[key] }
        let result = envelope["result"]
        switch result?["kind"]?.stringValue {
        case "missing": return .null
        case "live", "cached":
            let outcome = result?["decision"]?["outcome"]
            switch outcome?["kind"]?.stringValue {
            case "value": return outcome?["value"]
            case "empty": return .null
            default: return nil
            }
        default: return nil
        }
    }

    /// A selected cover or the first full-gallery image, in its preferred representation.
    /// Respects explicit `displayCover` (`coverMode == .none` or `image: null`) without
    /// falling back to `displayImages`.
    public var displayCoverURL: URL? {
        if let rawCover = recordValue("displayCover"), rawCover != .null {
            if let cover = try? rawCover.decoded(DisplayCoverField.self) {
                guard cover.coverMode != EntityImageCoverMode.none, let image = cover.image else {
                    return nil
                }
                return image.preferredURL
            }
            if rawCover["coverMode"]?.stringValue == "none" || rawCover["image"] == .null {
                return nil
            }
            if let image = rawCover["image"] {
                let value =
                    image["representations"]?["preferred"]?.stringValue
                    ?? image["url"]?.stringValue
                return value.flatMap(URL.init(string:))
            }
            return nil
        }
        guard let first = recordValue("displayImages")?.arrayValue?.first else { return nil }
        if let summary = try? first.decoded(DisplayImageSummary.self) {
            return summary.preferredURL
        }
        let value =
            first["representations"]?["preferred"]?.stringValue
            ?? first["url"]?.stringValue
        return value.flatMap(URL.init(string:))
    }

    /// Evaluates a manifest `display.labelPath` / `readPath` against this row: dotted keys, `[n]`
    /// indexing, and a `[]` projection that maps the rest of the path over an array. Mirrors
    /// `apps/web/src/entity/read-path.ts`; a missing link anywhere reads as `nil`. Required wire
    /// readers set `preservingNull` to distinguish an explicitly unknown value from a missing key.
    public func pathValue(_ path: String, preservingNull: Bool = false) -> JSONValue? {
        var steps = Self.pathSteps(path)[...]
        return walk(&steps, preservingNull: preservingNull)
    }

    /// The text a row carries at `path`: a string as is, a number or boolean spelled plainly, and
    /// a projected array joined with ", ". Empty text is absent.
    public func pathText(_ path: String) -> String? {
        guard let value = pathValue(path) else { return nil }
        let text: String?
        switch value {
        case .string(let string): text = string
        case .number(let number):
            // Whole numbers stay ungrouped: this text also matches policy values, GTINs and years.
            // Fractions drop binary noise and exponent spelling ("0.30000000000000004", "1e-05").
            text =
                number == number.rounded() && abs(number) < 1e15
                ? String(Int(number))
                : number.formatted(Self.fractionStyle)
        case .bool(let flag): text = flag ? "true" : "false"
        case .array(let items):
            text = items.compactMap { $0.pathText("") }.joined(separator: ", ")
        case .null, .object: text = nil
        }
        guard let text, !text.isEmpty else { return nil }
        return text
    }

    private static let fractionStyle = FloatingPointFormatStyle<Double>(
        locale: Locale(identifier: "en_US_POSIX")
    )
    .grouping(.never)
    .precision(.fractionLength(0...6))

    private enum PathStep: Equatable {
        case key(String)
        case index(Int)
        case each
    }

    private static func pathSteps(_ path: String) -> [PathStep] {
        var steps: [PathStep] = []
        var buffer = ""
        var insideBracket = false
        func flushKey() {
            if !buffer.isEmpty { steps.append(.key(buffer)) }
            buffer = ""
        }
        for character in path {
            switch character {
            case "." where !insideBracket: flushKey()
            case "[":
                flushKey()
                insideBracket = true
            case "]":
                steps.append(buffer.isEmpty ? .each : .index(Int(buffer) ?? -1))
                buffer = ""
                insideBracket = false
            default: buffer.append(character)
            }
        }
        flushKey()
        return steps
    }

    private func walk(_ steps: inout ArraySlice<PathStep>, preservingNull: Bool) -> JSONValue? {
        guard let step = steps.popFirst() else { return self }
        switch step {
        case .key(let key):
            guard let next = recordValue(key), preservingNull || next != .null else { return nil }
            return next.walk(&steps, preservingNull: preservingNull)
        case .index(let index):
            guard let next = self[index], preservingNull || next != .null else { return nil }
            return next.walk(&steps, preservingNull: preservingNull)
        case .each:
            guard let items = arrayValue else { return nil }
            let rest = steps
            return .array(
                items.compactMap { item in
                    var remaining = rest
                    return item.walk(&remaining, preservingNull: preservingNull)
                })
        }
    }
}
