import Foundation

/// One connected Chrome installation: a revocable per-member grant the Browser Companion
/// extension authenticates with. `grantedOrigins` is what Chrome reported it may read.
public struct BrowserCompanionGrantSummary: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let deviceLabel: String
    public let extensionVersion: String?
    public let grantedOrigins: [String]
    public let createdAt: Date
    public let revokedAt: Date?
    public let lastSeenAt: Date?
    public let lastCaptureAt: Date?
    public let captureCount: Int

    public init(
        id: String, deviceLabel: String, extensionVersion: String?, grantedOrigins: [String],
        createdAt: Date, revokedAt: Date?, lastSeenAt: Date?, lastCaptureAt: Date?, captureCount: Int
    ) {
        self.id = id
        self.deviceLabel = deviceLabel
        self.extensionVersion = extensionVersion
        self.grantedOrigins = grantedOrigins
        self.createdAt = createdAt
        self.revokedAt = revokedAt
        self.lastSeenAt = lastSeenAt
        self.lastCaptureAt = lastCaptureAt
        self.captureCount = captureCount
    }

    public var isActive: Bool { revokedAt == nil }
}

/// The member's Browser Companion defaults. Every connected browser follows these unless a
/// Vendor account overrides one on the web.
public struct BrowserCompanionSettingsState: Codable, Sendable, Hashable {
    public var passiveOrderCapture: Bool
    public var quietOrderListBackfill: Bool
    public var checkoutBadgeDetection: Bool
    public var livePopupMemory: Bool
    public var downloadPdfPrompt: Bool
    public var aiReceiptAutoSettle: Bool
    public var backgroundProductEnrichment: Bool
    public var backgroundOrderFetch: Bool
    public var backgroundDailyCap: Int
    public var macSignInNotifications: Bool
    public var approvedDomains: [String]
    public var deniedDomains: [String]

    public init(
        passiveOrderCapture: Bool, quietOrderListBackfill: Bool, checkoutBadgeDetection: Bool,
        livePopupMemory: Bool, downloadPdfPrompt: Bool, aiReceiptAutoSettle: Bool,
        backgroundProductEnrichment: Bool, backgroundOrderFetch: Bool, backgroundDailyCap: Int,
        macSignInNotifications: Bool, approvedDomains: [String], deniedDomains: [String]
    ) {
        self.passiveOrderCapture = passiveOrderCapture
        self.quietOrderListBackfill = quietOrderListBackfill
        self.checkoutBadgeDetection = checkoutBadgeDetection
        self.livePopupMemory = livePopupMemory
        self.downloadPdfPrompt = downloadPdfPrompt
        self.aiReceiptAutoSettle = aiReceiptAutoSettle
        self.backgroundProductEnrichment = backgroundProductEnrichment
        self.backgroundOrderFetch = backgroundOrderFetch
        self.backgroundDailyCap = backgroundDailyCap
        self.macSignInNotifications = macSignInNotifications
        self.approvedDomains = approvedDomains
        self.deniedDomains = deniedDomains
    }
}

/// A partial `PUT /api/capture/settings` body: only the fields that are set are sent.
public struct BrowserCompanionSettingsPatch: Encodable, Sendable, Hashable {
    public var macSignInNotifications: Bool?

    public init(macSignInNotifications: Bool? = nil) {
        self.macSignInNotifications = macSignInNotifications
    }
}

/// `GET /api/capture/grants`: every grant the member issued (revoked ones included) and their
/// Browser Companion defaults.
public struct BrowserCompanionOverview: Codable, Sendable, Hashable {
    public let grants: [BrowserCompanionGrantSummary]
    public let settings: BrowserCompanionSettingsState

    public init(grants: [BrowserCompanionGrantSummary], settings: BrowserCompanionSettingsState) {
        self.grants = grants
        self.settings = settings
    }

    /// Grants that still authenticate, most recently seen first.
    public var activeGrants: [BrowserCompanionGrantSummary] {
        grants.filter(\.isActive).sorted {
            ($0.lastSeenAt ?? $0.createdAt) > ($1.lastSeenAt ?? $1.createdAt)
        }
    }
}

/// `POST /api/capture/grants`: the new grant and its one-time connection code, shown once.
public struct CreateBrowserCompanionGrantResult: Codable, Sendable, Hashable {
    public let grant: BrowserCompanionGrantSummary
    public let connectionCode: String

    public init(grant: BrowserCompanionGrantSummary, connectionCode: String) {
        self.grant = grant
        self.connectionCode = connectionCode
    }
}

/// A background capture paused because the retailer asked a person to sign in (`needs_human`).
/// It holds no order data; resuming lets the extension retry the same target.
public struct BrowserCaptureHandoff: Codable, Sendable, Hashable, Identifiable {
    public enum TargetKind: Sendable, Hashable, Codable {
        case orderDetail
        case productEnrichment
        /// A kind this build does not know; the handoff still shows and opens.
        case other(String)

        public init(from decoder: any Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            switch raw {
            case "order_detail": self = .orderDetail
            case "product_enrichment": self = .productEnrichment
            default: self = .other(raw)
            }
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .orderDetail: try container.encode("order_detail")
            case .productEnrichment: try container.encode("product_enrichment")
            case .other(let raw): try container.encode(raw)
            }
        }

        /// What the paused capture was finishing, for notification and row copy.
        public var noun: String {
            switch self {
            case .orderDetail: "order"
            case .productEnrichment: "product details"
            case .other: "capture"
            }
        }
    }

    public let id: String
    public let vendorName: String
    public let vendorAccountId: String?
    public let targetKind: TargetKind
    public let targetUrl: String
    public let reason: String
    public let createdAt: Date
    public let notifiedAt: Date?

    public init(
        id: String, vendorName: String, vendorAccountId: String?, targetKind: TargetKind, targetUrl: String,
        reason: String, createdAt: Date, notifiedAt: Date?
    ) {
        self.id = id
        self.vendorName = vendorName
        self.vendorAccountId = vendorAccountId
        self.targetKind = targetKind
        self.targetUrl = targetUrl
        self.reason = reason
        self.createdAt = createdAt
        self.notifiedAt = notifiedAt
    }

    /// The account this handoff pauses: its Vendor account, or the vendor's name when the
    /// server has not resolved one. One sign-in notification is shown per account.
    public var accountKey: String {
        if let vendorAccountId, !vendorAccountId.isEmpty { return vendorAccountId }
        return "vendor:\(vendorName.lowercased())"
    }

    /// `targetUrl` only when it is a plain `https` URL with a host and no embedded credentials;
    /// anything else is never opened.
    public var safeTargetURL: URL? {
        guard let components = URLComponents(string: targetUrl),
            components.scheme?.lowercased() == "https",
            let host = components.host, !host.isEmpty,
            components.user == nil, components.password == nil,
            let url = components.url
        else { return nil }
        return url
    }
}

/// `GET /api/capture/handoffs`.
public struct BrowserCaptureHandoffList: Codable, Sendable, Hashable {
    public let handoffs: [BrowserCaptureHandoff]
}

/// Which pending sign-in handoffs have already raised a notification on this device, so each
/// account pops exactly one until its handoff is resumed or resolved. Pure: the notification
/// coordinator persists it and talks to `UNUserNotificationCenter`.
public struct BrowserHandoffNotificationLedger: Codable, Sendable, Hashable {
    /// Account key → the handoff id its delivered notification announced.
    public private(set) var notified: [String: String]

    public init(notified: [String: String] = [:]) {
        self.notified = notified
    }

    public struct Plan: Sendable, Hashable {
        /// One handoff per account that has no notification yet: the oldest pending one.
        public let deliver: [BrowserCaptureHandoff]
        /// Accounts whose notification should be withdrawn: nothing is pending for them anymore.
        public let withdraw: [String]
    }

    /// An account already notified stays quiet while any of its handoffs is still pending,
    /// including the announced one; once none is pending its notification is withdrawn, and a
    /// later handoff for it notifies again.
    public func plan(for handoffs: [BrowserCaptureHandoff]) -> Plan {
        let byAccount = Dictionary(grouping: handoffs, by: \.accountKey)
        let withdraw = notified.keys.filter { byAccount[$0] == nil }.sorted()
        let deliver = byAccount.compactMap { account, pending -> BrowserCaptureHandoff? in
            guard notified[account] == nil else { return nil }
            return pending.min { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
        }
        .sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
        return Plan(deliver: deliver, withdraw: withdraw)
    }

    public mutating func record(_ handoff: BrowserCaptureHandoff) {
        notified[handoff.accountKey] = handoff.id
    }

    public mutating func forget(accounts: [String]) {
        for account in accounts { notified[account] = nil }
    }

    /// The account whose notification announced `handoffID`, if any.
    public func account(announcing handoffID: String) -> String? {
        notified.first { $0.value == handoffID }?.key
    }

    /// The `UNNotificationRequest` identifier for an account's sign-in notification. Stable per
    /// account, so a redelivery replaces rather than stacks.
    public static func notificationIdentifier(account: String) -> String {
        "browser-companion.sign-in.\(account)"
    }
}
