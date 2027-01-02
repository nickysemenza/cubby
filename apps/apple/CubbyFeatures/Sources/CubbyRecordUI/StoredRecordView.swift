import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// A member-facing projection of the normal record response.
package struct StoredRecordProjection: Sendable, Hashable {
    package let value: JSONValue
    package let omittedKeys: [String]

    /// Untyped raw JSON fields omitted at the top level, matching `@cubby/schemas/stored-record`.
    private static let rawJsonFieldsByEntity: [EntityKey: Set<String>] = [
        .cookbook: ["rawJson", "report"],
        .image: ["embeddedMetadata", "images"],
        .imageJob: ["runtime", "result"],
        .run: ["input", "progress", "liveProgress", "progressHistory", "progressEventIds"],
        .shopOrder: ["rawPayload"],
        .sourceTransactionRecord: ["providerData", "identityProof", "identityResolution"],
        .transactionImport: ["coverage"],
        .vendor: ["orderEmailSenderPolicies"],
    ]

    /// Fallback top-level untyped keys when no entity key is supplied (omits `images` since typed
    /// records like Purchase carry ordinary `images` arrays).
    private static let fallbackUntypedKeys: Set<String> = [
        "providerData", "coverage", "rawPayload", "runtime", "result", "orderEmailSenderPolicies",
        "identityProof", "identityResolution", "embeddedMetadata", "input", "progress", "liveProgress",
        "progressHistory", "progressEventIds", "rawJson", "report",
    ]

    /// Normalized credential and private order-link field names matching `@cubby/schemas/record-redaction`.
    private static let secretFields: Set<String> = [
        "accesskey", "accesstoken", "apikey", "auth", "authorization", "authtoken", "bearer",
        "clientsecret", "credential", "credentials", "hmac", "idtoken", "key", "orderstatustoken",
        "orderstatusurl", "password", "permalinkurl", "privatekey", "pushregistration", "pushtoken",
        "refreshtoken", "secret", "sessionkey", "sessiontoken", "shopifyaccesstoken",
        "shopifyorderstatustoken", "sig", "signature", "signingkey", "statusurl", "token",
        "xamzcredential", "xamzsecuritytoken", "xamzsignature", "xgoogcredential", "xgoogsignature",
    ]

    private static let orderPathPattern =
        /(?:^|\/)(?:orders|order[-_]?status|checkouts)\/[^\/?#&]+/.ignoresCase()
    private static let embeddedLinkPattern =
        /(?:https?:\/\/|\/(?:orders|order[-_]?status|checkouts)\/|\/[^\s"'<>?]*\?)[^\s"'<>]*/
        .ignoresCase()
    private static let bearerAuthPattern = /\b(?:Bearer|Basic)\s+[\w.~+\/=-]+/.ignoresCase()

    package init(entity: EntityKey? = nil, raw: JSONValue) {
        let topLevelUntyped =
            entity.map { Self.rawJsonFieldsByEntity[$0] ?? [] } ?? Self.fallbackUntypedKeys
        let rawToken = raw["orderStatusToken"]?.stringValue
        let orderToken =
            rawToken.flatMap { !$0.isEmpty && $0 != "Recorded" ? $0 : nil }
        var omitted: Set<String> = []
        value = Self.project(
            raw, isRoot: true, untypedKeys: topLevelUntyped, orderToken: orderToken, omitted: &omitted)
        omittedKeys = omitted.sorted()
    }

    private static func project(
        _ value: JSONValue,
        isRoot: Bool,
        untypedKeys: Set<String>,
        orderToken: String?,
        omitted: inout Set<String>
    ) -> JSONValue {
        switch value {
        case .object(let fields):
            var projected: [String: JSONValue] = [:]
            for (key, field) in fields {
                if isRoot && untypedKeys.contains(key) {
                    omitted.insert(key)
                } else if !isSafeKey(key, orderToken: orderToken) {
                    continue
                } else if isSecretField(key) {
                    projected[key] = field == .null ? .null : .string("Recorded")
                } else {
                    projected[key] = project(
                        field, isRoot: false, untypedKeys: untypedKeys, orderToken: orderToken,
                        omitted: &omitted)
                }
            }
            return .object(projected)
        case .array(let values):
            return .array(
                values.map {
                    project(
                        $0, isRoot: false, untypedKeys: untypedKeys, orderToken: orderToken,
                        omitted: &omitted)
                })
        case .string(let text):
            return .string(redact(text, orderToken: orderToken))
        default:
            return value
        }
    }

    private static func normalize(_ name: String) -> String {
        name.lowercased().filter { $0 != "_" && $0 != "-" }
    }

    private static func isSecretField(_ name: String) -> Bool {
        secretFields.contains(normalize(name))
    }

    private static func isSafeKey(_ key: String, orderToken: String?) -> Bool {
        if let orderToken, key.contains(orderToken) { return false }
        return redact(key, orderToken: orderToken) == key
    }

    private static func redact(_ text: String, orderToken: String?) -> String {
        var result = text.replacing(embeddedLinkPattern) { match in
            redactLink(String(match.output))
        }
        if let orderToken {
            result = result.replacing(orderToken, with: "[Redacted]")
        }
        result = result.replacing(bearerAuthPattern, with: "[Redacted]")
        return result
    }

    private static func redactLink(_ link: String) -> String {
        let decoded = link.removingPercentEncoding ?? link
        if decoded.contains(orderPathPattern) {
            return "[Redacted]"
        }
        guard var components = URLComponents(string: link) else { return link }
        var changed = false
        if components.user != nil || components.password != nil {
            components.user = nil
            components.password = nil
            changed = true
        }
        if let items = components.queryItems,
            items.contains(where: { isSecretField($0.name.removingPercentEncoding ?? $0.name) })
        {
            let kept = items.filter { !isSecretField($0.name.removingPercentEncoding ?? $0.name) }
            components.queryItems = kept.isEmpty ? nil : kept
            changed = true
        }
        guard changed else { return link }
        return components.string ?? "[Redacted]"
    }
}

package struct StoredRecordView: View {
    let entity: EntityKey?
    let raw: JSONValue

    package init(entity: EntityKey? = nil, raw: JSONValue) {
        self.entity = entity
        self.raw = raw
    }

    package var body: some View {
        let projection = StoredRecordProjection(entity: entity, raw: raw)
        SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
            Text("Exactly what is saved, with IDs. An empty value is null, never 0.")
                .font(.footnote)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
            if !projection.omittedKeys.isEmpty {
                Text("Raw JSON with no fixed shape was left out.")
                    .font(.footnote.weight(.medium))
                Text(projection.omittedKeys.joined(separator: ", "))
                    .font(.cubbyCode)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            Text(RawEvidence.json(projection.value))
                .font(.cubbyCode)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("recordPage.storedRecord")
        }
    }
}
