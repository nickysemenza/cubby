import CubbyFFI

/// Cubby's Rust ingredient parser, the same code the web app runs as WASM, reached through
/// UniFFI. The wrappers in this folder are the only files that name the generated `CubbyFFI`
/// types, so a regenerated binding changes only them.
public enum IngredientParser {
    public struct Amount: Sendable, Hashable {
        public let value: Double
        public let upperValue: Double?
        public let unit: String
    }

    public struct Parsed: Sendable, Hashable {
        public let name: String
        public let amounts: [Amount]
        public let modifier: String?
        public let optional: Bool
        /// The parser's own "2 cups flour" rendering. Formatting lives in Rust, never here.
        public let display: String
    }

    public enum RichTextChunk: Sendable, Hashable {
        case text(String)
        case ingredient(String)
        case measure([Amount])

        init(_ ffi: CubbyFFI.RichTextChunk) {
            switch ffi {
            case .text(let text): self = .text(text)
            case .ingredient(let name): self = .ingredient(name)
            case .measure(let amounts): self = .measure(amounts.map(Amount.init))
            }
        }
    }

    /// Infallible, like the Rust function: an unparseable line comes back name-only.
    public static func parse(_ line: String) -> Parsed {
        Parsed(CubbyFFI.parseIngredient(line: line))
    }

    /// Batch sibling of `parse(_:)`: parse N lines in one FFI crossing.
    public static func parseLines(_ lines: [String]) -> [Parsed] {
        guard !lines.isEmpty else { return [] }
        return CubbyFFI.parseIngredientLines(lines: lines).map(Parsed.init)
    }

    /// Parse a bare quantity string (`"1 1/2"`, `"⅓"`) into a finite number, or `nil`.
    public static func parseQuantity(_ input: String) -> Double? {
        CubbyFFI.parseQuantity(input: input)
    }

    /// Parse an amount string (`"2 cups"`, `"32 oz"`) into a canonical `Amount`, or `nil`.
    public static func parseAmount(_ input: String) -> Amount? {
        CubbyFFI.parseAmount(input: input).map(Amount.init)
    }

    /// Parse instruction rich text highlighting referenced ingredients and inline measures.
    public static func parseRichText(_ text: String, ingredientNames: [String]) -> [RichTextChunk]? {
        CubbyFFI.parseRichText(text: text, ingredientNames: ingredientNames)?.map(RichTextChunk.init)
    }

    /// Every unit spelling that resolves to a weight or volume, longest first. Never hand-list
    /// unit spellings elsewhere; this is the vocabulary.
    public static let sizeUnitAliases: [String] = CubbyFFI.sizeUnitAliases()
}

private extension IngredientParser.Parsed {
    init(_ parsed: CubbyFFI.ParsedIngredient) {
        self.init(
            name: parsed.name,
            amounts: parsed.amounts.map(IngredientParser.Amount.init),
            modifier: parsed.modifier,
            optional: parsed.optional,
            display: parsed.display
        )
    }
}

// An extension, so `Amount` keeps its memberwise initializer.
extension IngredientParser.Amount {
    init(_ ffi: CubbyFFI.Amount) {
        self.init(value: ffi.value, upperValue: ffi.upperValue, unit: ffi.unit)
    }

    var ffi: CubbyFFI.Amount {
        CubbyFFI.Amount(unit: unit, value: value, upperValue: upperValue)
    }
}

/// The scan-code arithmetic the device still does offline, from the same Rust the server runs
/// (`crates/recipebridge/src/isbn.rs`): only identity, never classification — the server decides what a
/// raw scan means.
public enum ScanCodes {
    public struct NormalizedISBN: Sendable, Hashable {
        public let isbn10: String?
        public let isbn13: String
        public let gtin14: String

        public init(isbn10: String?, isbn13: String, gtin14: String) {
            self.isbn10 = isbn10
            self.isbn13 = isbn13
            self.gtin14 = gtin14
        }

        init(_ ffi: CubbyFFI.NormalizedIsbn) {
            self.init(isbn10: ffi.isbn10, isbn13: ffi.isbn13, gtin14: ffi.gtin14)
        }
    }

    /// The GTIN-14 a barcode or ISBN is stored as (`0` + ISBN-13 for a book), or `nil` when the
    /// value is neither. A UPC-A read and its EAN-13 spelling land on the same key.
    public static func gtin14(_ raw: String) -> String? {
        CubbyFFI.scanCodeGtin14(raw: raw)
    }

    public static func isbnFromGtin(_ canonical: String) -> String? {
        CubbyFFI.isbnFromGtin(value: canonical)?.isbn13
    }

    public static func normalizeISBN(_ raw: String) -> NormalizedISBN? {
        CubbyFFI.normalizeIsbn(value: raw).map(NormalizedISBN.init)
    }

    /// Search spellings for a stored product or book barcode (canonical GTIN-14 first).
    public static func searchTerms(_ value: String) -> [String] {
        CubbyFFI.productCodeSearchTerms(value: value)
    }
}
