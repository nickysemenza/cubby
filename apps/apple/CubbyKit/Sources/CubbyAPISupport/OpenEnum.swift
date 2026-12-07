/// A generated scalar enum that stays decodable when the server adds values: each known case
/// plus `unrecognized`, which keeps the wire value. Conforming enums declare their cases,
/// `allCases` and `rawValue`; this extension supplies the rest of the codec.
///
/// Equality and hashing come from the standard library's `RawRepresentable` defaults, so two
/// values with the same `rawValue` are equal: `.unrecognized("a") == .a`.
public protocol OpenEnum: RawRepresentable, CaseIterable, Codable, Hashable, Sendable
where RawValue: Codable & Hashable & Sendable, AllCases == [Self] {
    /// `case unrecognized(RawValue)` satisfies this requirement.
    static func unrecognized(_ rawValue: RawValue) -> Self
}

extension OpenEnum {
    /// The known case spelled `rawValue`, otherwise `.unrecognized(rawValue)`. It never fails.
    public init(rawValue: RawValue) { self = Self.matching(rawValue) }

    public init(from decoder: any Decoder) throws {
        self = Self.matching(try decoder.singleValueContainer().decode(RawValue.self))
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    private static func matching(_ rawValue: RawValue) -> Self {
        allCases.first { $0.rawValue == rawValue } ?? .unrecognized(rawValue)
    }
}
