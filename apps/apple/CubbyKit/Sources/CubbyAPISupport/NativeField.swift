import Foundation

/// Presence is separate from nullability: `.value(nil)` clears a nullable field.
public enum NativeField<Value: Sendable>: Sendable {
    case absent
    case value(Value)

    /// Optional source metadata supplies a value or leaves the wire field absent.
    public init<Wrapped: Sendable>(ifPresent value: Wrapped?) where Value == Wrapped? {
        self = value.map { .value($0) } ?? .absent
    }

    /// Preserves a present null as `.some(nil)` when `Value` is itself optional.
    public var valueIfPresent: Value? {
        switch self {
        case .absent: nil
        case .value(let value): .some(value)
        }
    }
}

extension NativeField: Equatable where Value: Equatable {}
extension NativeField: Hashable where Value: Hashable {}

extension KeyedDecodingContainer where Key == WireKey {
    public func decodeOptional<T: Decodable>(_ type: T.Type, forKey key: WireKey) throws -> T? {
        guard contains(key) else { return nil }
        return try decode(type, forKey: key)
    }

    public func decodeField<T: Decodable & Sendable>(
        _ type: T.Type, forKey key: WireKey
    ) throws -> NativeField<T> {
        guard contains(key) else { return .absent }
        return .value(try decode(type, forKey: key))
    }
}

extension KeyedEncodingContainer where Key == WireKey {
    public mutating func encodeOptional<T: Encodable>(_ value: T?, forKey key: WireKey) throws {
        if let value { try encode(value, forKey: key) }
    }

    public mutating func encodeField<T: Encodable & Sendable>(
        _ field: NativeField<T>, forKey key: WireKey
    ) throws {
        if case .value(let value) = field { try encode(value, forKey: key) }
    }
}

/// A required JSON null, rather than a missing optional property.
public struct JSONNull: Codable, Hashable, Sendable {
    public init() {}

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        guard container.decodeNil() else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Expected null")
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encodeNil()
    }
}

/// A schema's empty tuple has no constructible nonempty state.
public struct NativeEmptyArray: Codable, Hashable, Sendable, RandomAccessCollection, ExpressibleByArrayLiteral
{
    public typealias Element = Never
    public var startIndex: Int { 0 }
    public var endIndex: Int { 0 }
    public subscript(index: Int) -> Never { preconditionFailure("An empty array has no elements") }
    public init() {}
    public init(arrayLiteral elements: Never...) {}

    public init(from decoder: any Decoder) throws {
        let container = try decoder.unkeyedContainer()
        guard container.isAtEnd else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Expected an empty array")
        }
    }

    public func encode(to encoder: any Encoder) throws {
        _ = encoder.unkeyedContainer()
    }
}
