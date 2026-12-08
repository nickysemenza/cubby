/// A JSON object key, written as a string literal in generated codecs:
/// `try container.decode(String.self, forKey: "name")`.
public struct WireKey: CodingKey, ExpressibleByStringLiteral, Sendable {
    public let stringValue: String
    public var intValue: Int? { nil }

    public init(stringValue: String) { self.stringValue = stringValue }
    public init?(intValue: Int) { nil }
    public init(stringLiteral value: String) { stringValue = value }
}
