import Foundation

/// A negotiated read only carries IDs into the installed manifest. Native still owns controls,
/// asynchronous section loads, focus, and gestures.
enum NativePresentationRequest {
    static let value: JSONValue = ["version": .number(1), "surface": "native"]

    static func decode<Plan: Decodable>(_ raw: JSONValue?) throws -> Plan? {
        guard let raw else { return nil }
        guard raw["version"]?.doubleValue == 1, raw["surface"]?.stringValue == "native" else {
            throw UnsupportedPresentation()
        }
        return try raw.decoded()
    }

    private struct UnsupportedPresentation: LocalizedError {
        var errorDescription: String? { "This record requires a newer version of Cubby." }
    }
}

public struct NativeDetailPresentation: Decodable, Sendable, Hashable {
    public struct Section: Decodable, Sendable, Hashable {
        public enum Place: String, Decodable, Sendable, Hashable { case main, side, tab, record }

        public let id: String
        public let place: Place
        public let folded: Bool
        public let keepWhenEmpty: Bool
        public let emptyActions: [String]
    }

    public struct Editor: Decodable, Sendable, Hashable {
        public let intents: [String: [String]]
    }

    public let actions: [String]
    public let sections: [Section]
    public let editor: Editor?
    public let revision: String?

    /// The ordinary record editor's intent. Scoped create and domain operations own their inputs.
    public var updateFields: [String]? { editor?.intents["full"] }
}

public struct NativeListPresentation: Decodable, Sendable, Hashable {
    public struct Mobile: Decodable, Sendable, Hashable {
        public let title: [String]
        public let subtitle: [String]
        public let meta: [String]
        public let trailing: [String]
    }

    public let columns: [String]
    public let hiddenColumns: [String]
    public let mobile: Mobile
    public let actions: [String]
    public let createFields: [String]?
}

extension EntityRow {
    /// A legacy row still has its action states. A negotiated detail additionally requires the
    /// action to be part of the plan, even when the local manifest knows how to render it.
    public var allowsOrdinaryEdit: Bool {
        nativePresentation?.actions.contains("edit") != false
            && actionAvailability?.first { $0.id == "edit" }?.enabled != false
    }

    public func allowsOrdinaryEdit(of field: String) -> Bool {
        allowsOrdinaryEdit
            && (nativePresentation?.editor.map { $0.intents["full"]?.contains(field) == true } ?? true)
    }
}

extension ListPage {
    public var nativePresentation: NativeListPresentation? {
        try? NativePresentationRequest.decode(rawMeta?["presentation"])
    }
}
