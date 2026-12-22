import CubbyKit

/// Synthetic canonical field envelopes (`row.fields[key]`) in the server's public wire shape.
public nonisolated enum FieldEnvelopeFixture {
    public static let record: JSONValue = ["kind": "record"]
    public static let own: JSONValue = ["kind": "own", "ownership": record]
    public static let idle: JSONValue = ["kind": "idle"]

    public static func value(_ value: JSONValue, ownership: JSONValue = record) -> JSONValue {
        ["kind": "value", "value": value, "ownership": ownership]
    }

    public static let inherit: JSONValue = ["kind": "inherit"]
    public static let none: JSONValue = ["kind": "none"]

    public static func inherited(_ kind: String, _ id: String, _ name: String? = nil) -> JSONValue {
        [
            "kind": "inherited",
            "source": [
                "entityKind": .string(kind), "entityId": .string(id),
                "name": name.map(JSONValue.string) ?? .null,
            ],
        ]
    }

    public static func readonly(_ reason: String) -> JSONValue {
        ["kind": "readonly", "reason": .string(reason)]
    }

    public static func editable(
        canSetNone: Bool = false, canConfirm: Bool = false, reset: JSONValue = ["kind": "unavailable"]
    ) -> JSONValue {
        [
            "kind": "editable", "canSetNone": .bool(canSetNone), "canConfirm": .bool(canConfirm),
            "reset": reset,
        ]
    }

    public static func resetReady(_ result: JSONValue) -> JSONValue {
        ["kind": "available", "preview": ["kind": "ready", "result": result]]
    }

    public static let resetNotLoaded: JSONValue = ["kind": "available", "preview": ["kind": "not_loaded"]]

    public static func decision(_ value: JSONValue, provenance: JSONValue = .null) -> JSONValue {
        ["outcome": ["kind": "value", "value": value], "provenance": provenance]
    }

    public static func emptyDecision(_ reason: String, provenance: JSONValue = .null) -> JSONValue {
        ["outcome": ["kind": "empty", "reason": .string(reason)], "provenance": provenance]
    }

    public static func live(_ decision: JSONValue) -> JSONValue { ["kind": "live", "decision": decision] }

    public static func cached(_ decision: JSONValue, freshness: String) -> JSONValue {
        [
            "kind": "cached", "decision": decision, "computedAt": "2026-01-01T12:00:00.000Z",
            "freshness": .string(freshness),
        ]
    }

    public static let missing: JSONValue = ["kind": "missing"]

    public static func envelope(
        assignment: JSONValue = .null, controls: JSONValue = readonly("computed"), result: JSONValue
    ) -> JSONValue {
        ["current": ["assignment": assignment, "controls": controls], "result": result]
    }

    /// A record whose `fields` hold the given envelopes beside its ordinary keys.
    public static func row(_ ordinary: [String: JSONValue] = [:], fields: [String: JSONValue]) -> JSONValue {
        var object = ordinary
        object["fields"] = .object(fields)
        return .object(object)
    }
}
