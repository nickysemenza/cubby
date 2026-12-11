import Foundation

/// Required fields at the few consumer seams whose generated response is an open JSON object.
/// Keep path and received value in diagnostics; missing financial data must never become zero.
package struct JSONRead: Sendable {
    package let value: JSONValue
    package let context: String

    package init(value: JSONValue, context: String) {
        self.value = value
        self.context = context
    }

    // Display paths omit nulls. Wire validation must retain explicit null so a required nullable
    // amount can be unknown while an absent amount still fails instead of becoming unknown.
    private func field(_ path: String) -> JSONValue? {
        value.pathValue(path, preservingNull: true)
    }

    package func string(_ path: String) throws -> String {
        guard let text = field(path)?.stringValue, !text.isEmpty else {
            throw malformed(path, expected: "a nonempty string")
        }
        return text
    }

    /// An optional result object may be absent/null; once present, its navigation field is required.
    package func optionalString(_ path: String) throws -> String? {
        let keys = path.split(separator: ".").map(String.init)
        var current = value
        for (index, key) in keys.enumerated() {
            guard let object = current.objectValue else {
                throw malformed(path, expected: "an object containing \(key)")
            }
            guard let next = object[key], next != .null else {
                if index == 0 { return nil }
                throw malformed(path, expected: "a nonempty string")
            }
            current = next
        }
        guard let text = current.stringValue, !text.isEmpty else {
            throw malformed(path, expected: "a nonempty string")
        }
        return text
    }

    package func number(_ path: String) throws -> Double {
        guard let number = field(path)?.doubleValue, number.isFinite else {
            throw malformed(path, expected: "a finite number")
        }
        return number
    }

    package func array(_ path: String) throws -> [JSONRead] {
        guard let items = field(path)?.arrayValue else {
            throw malformed(path, expected: "an array")
        }
        return items.enumerated().map {
            JSONRead(value: $0.element, context: "\(context).\(path)[\($0.offset)]")
        }
    }

    /// A list the server may omit or send as null (an older or partial Run document): both read
    /// as empty. Present and not an array is still malformed.
    package func optionalArray(_ path: String) throws -> [JSONRead] {
        guard let raw = field(path), raw != .null else { return [] }
        return try array(path)
    }

    package func malformed(_ path: String, expected: String) -> DecodingError {
        DecodingError.dataCorrupted(
            .init(
                codingPath: [],
                debugDescription:
                    "\(context).\(path): expected \(expected); received \(String(describing: field(path)))"
            ))
    }
}
