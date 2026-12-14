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

/// One VendorAccount override, in Cubby's FieldResolution shape: `inherit` while the account
/// follows the member default, `explicit` once set on the web.
public struct BrowserPolicyResolution: Codable, Sendable, Hashable {
    public let mode: String
    public let storedValue: Bool?
    public let value: Bool
    public let fallbackValue: Bool
    public let source: String
    public let matchesFallback: Bool
    public let canReset: Bool

    public init(
        mode: String, storedValue: Bool?, value: Bool, fallbackValue: Bool, source: String,
        matchesFallback: Bool, canReset: Bool
    ) {
        self.mode = mode
        self.storedValue = storedValue
        self.value = value
        self.fallbackValue = fallbackValue
        self.source = source
        self.matchesFallback = matchesFallback
        self.canReset = canReset
    }
}

/// How one VendorAccount's captures are doing.
public struct BrowserCaptureHealth: Codable, Sendable, Hashable {
    public let lastCaptureAt: Date?
    public let needsHumanCount: Int
    /// Whether a live connected browser holds a host permission for the vendor.
    public let chromePermissionHealthy: Bool

    public init(lastCaptureAt: Date?, needsHumanCount: Int, chromePermissionHealthy: Bool) {
        self.lastCaptureAt = lastCaptureAt
        self.needsHumanCount = needsHumanCount
        self.chromePermissionHealthy = chromePermissionHealthy
    }
}

/// One VendorAccount's capture policy, layered over the member defaults. Edited on the web.
public struct VendorAccountBrowserPolicy: Codable, Sendable, Hashable, Identifiable {
    public let vendorAccountId: String
    public let vendorId: String
    public let vendorName: String
    public let accountLabel: String
    public let vendorDomains: [String]
    /// Domains of the vendor's known sibling store.
    public let siblingDomains: [String]
    public let passiveCapture: BrowserPolicyResolution
    public let quietBackfill: BrowserPolicyResolution
    public let backgroundFetch: BrowserPolicyResolution
    public let health: BrowserCaptureHealth

    public var id: String { vendorAccountId }

    public init(
        vendorAccountId: String, vendorId: String, vendorName: String, accountLabel: String,
        vendorDomains: [String], siblingDomains: [String], passiveCapture: BrowserPolicyResolution,
        quietBackfill: BrowserPolicyResolution, backgroundFetch: BrowserPolicyResolution,
        health: BrowserCaptureHealth
    ) {
        self.vendorAccountId = vendorAccountId
        self.vendorId = vendorId
        self.vendorName = vendorName
        self.accountLabel = accountLabel
        self.vendorDomains = vendorDomains
        self.siblingDomains = siblingDomains
        self.passiveCapture = passiveCapture
        self.quietBackfill = quietBackfill
        self.backgroundFetch = backgroundFetch
        self.health = health
    }
}

/// `GET /api/capture/grants`: everything the settings screen shows: the member's defaults, the
/// hosts the companion never reads, every grant (revoked ones included), each VendorAccount's
/// policy and the open sign-in handoffs.
public struct BrowserCompanionOverview: Codable, Sendable, Hashable {
    public var settings: BrowserCompanionSettingsState
    public let builtInDeniedDomains: [String]
    public let grants: [BrowserCompanionGrantSummary]
    public let vendorAccounts: [VendorAccountBrowserPolicy]
    public let handoffs: [BrowserCaptureHandoff]

    public init(
        settings: BrowserCompanionSettingsState, builtInDeniedDomains: [String],
        grants: [BrowserCompanionGrantSummary], vendorAccounts: [VendorAccountBrowserPolicy],
        handoffs: [BrowserCaptureHandoff]
    ) {
        self.settings = settings
        self.builtInDeniedDomains = builtInDeniedDomains
        self.grants = grants
        self.vendorAccounts = vendorAccounts
        self.handoffs = handoffs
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

/// A background capture paused because the store needs a person (`needs_human`), at most one
/// per Vendor account. It holds no order data; resuming lets the extension retry the same target.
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

    /// Why the extension stopped (`BrowserTaskFailureReason` on the wire).
    public enum Reason: Sendable, Hashable, Codable {
        case loginRequired
        case captcha
        case notFound
        case layoutChanged
        case network
        case deniedDomain
        /// The page read back as a receipt Cubby held for the member's review.
        case heldForReview
        /// The landed page was not the order or Product the task expected.
        case identityMismatch
        /// The server's own catch-all (`other`).
        case other
        /// A reason this build does not know; the handoff still shows and opens.
        case unknown(String)

        private static let wire: [(Reason, String)] = [
            (.loginRequired, "login_required"), (.captcha, "captcha"), (.notFound, "not_found"),
            (.layoutChanged, "layout_changed"), (.network, "network"), (.deniedDomain, "denied_domain"),
            (.heldForReview, "held_for_review"), (.identityMismatch, "identity_mismatch"),
            (.other, "other"),
        ]

        public init(rawValue: String) {
            self = Self.wire.first { $0.1 == rawValue }?.0 ?? .unknown(rawValue)
        }

        public var rawValue: String {
            if case .unknown(let raw) = self { return raw }
            return Self.wire.first { $0.0 == self }?.1 ?? "other"
        }

        public init(from decoder: any Decoder) throws {
            self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            try container.encode(rawValue)
        }
    }

    public let id: String
    public let vendorAccountId: String?
    public let vendorName: String?
    public let accountLabel: String?
    public let targetKind: TargetKind
    /// Null when the server gave no specific reason.
    public let reason: Reason?
    /// A verified store URL to open; never a link from mail.
    public let resumeUrl: String?
    public let createdAt: Date
    public let notifiedAt: Date?

    public init(
        id: String, vendorAccountId: String?, vendorName: String?, accountLabel: String?,
        targetKind: TargetKind, reason: Reason?, resumeUrl: String?, createdAt: Date, notifiedAt: Date?
    ) {
        self.id = id
        self.vendorAccountId = vendorAccountId
        self.vendorName = vendorName
        self.accountLabel = accountLabel
        self.targetKind = targetKind
        self.reason = reason
        self.resumeUrl = resumeUrl
        self.createdAt = createdAt
        self.notifiedAt = notifiedAt
    }

    /// The name to show: the account's label, else its vendor's, else a generic store.
    public var displayName: String {
        for name in [accountLabel, vendorName] {
            if let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
                return name
            }
        }
        return "Store"
    }

    /// Whether signing in (or passing the store's person check) is what clears this pause. A
    /// pause with no reason is treated as one, as the server defaults a `needs_human` to
    /// `login_required`.
    public var needsSignIn: Bool {
        switch reason {
        case nil, .loginRequired, .captcha: true
        default: false
        }
    }

    /// A short label for the pause, matching Cubby web.
    public var reasonLabel: String {
        switch reason {
        case nil: "Paused"
        case .loginRequired: "Sign-in required"
        case .captcha: "Verification check"
        case .notFound: "Page not found"
        case .layoutChanged: "Page layout changed"
        case .network: "Network error"
        case .deniedDomain: "Blocked domain"
        case .heldForReview: "Held for review"
        case .identityMismatch: "Page didn't match order"
        case .other, .unknown: "Needs a look"
        }
    }

    /// Why the capture paused, as a sentence; nil when the server gave no specific reason.
    public var reasonDescription: String? {
        switch reason {
        case .loginRequired: "The store asked you to sign in."
        case .captcha: "The store asked you to confirm you're a person."
        case .notFound: "The store's page wasn't found."
        case .layoutChanged: "The store's page looked different than expected."
        case .network: "The store's page didn't load."
        case .deniedDomain: "That site is on your block list."
        case .heldForReview: "Cubby is holding this order for your review."
        case .identityMismatch: "The page that opened wasn't the order Cubby expected."
        case nil, .other, .unknown: nil
        }
    }

    /// The row and notification title: a sign-in prompt, or a check for anything else.
    public var title: String {
        needsSignIn ? "Sign in to \(displayName)" : "Check \(displayName)"
    }

    /// The account this handoff pauses: its Vendor account, else the handoff itself, as the
    /// server dedupes them. One sign-in notification is shown per account.
    public var accountKey: String {
        if let vendorAccountId, !vendorAccountId.isEmpty { return vendorAccountId }
        return "handoff:\(id)"
    }

    /// `resumeUrl` only when it is a plain `https` URL with a host and no embedded credentials;
    /// anything else is never opened.
    public var safeResumeURL: URL? { resumeUrl.flatMap(Self.safeURL) }

    /// `raw` only when it is a plain `https` URL with a host and no embedded credentials.
    public static func safeURL(_ raw: String) -> URL? {
        guard let components = URLComponents(string: raw),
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

/// `POST /api/capture/handoffs/:id/resume`. A handoff that is no longer open answers 404.
public struct BrowserCaptureHandoffResumeResult: Codable, Sendable, Hashable {
    public let resumed: Bool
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
