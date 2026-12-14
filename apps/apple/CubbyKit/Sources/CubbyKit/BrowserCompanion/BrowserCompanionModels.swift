import CubbyAPI
import Foundation

// The Browser Companion's wire models are generated from the `browserCompanion` operation
// contract (`CubbyAPI`); these extensions add what the settings screen and sign-in
// notifications read from them.

extension BrowserCompanionGrantSummary {
    /// Whether this browser's key still authenticates.
    public var isActive: Bool { revokedAt == nil }
}

extension VendorAccountBrowserPolicy: Identifiable {
    public var id: String { vendorAccountId }
}

extension BrowserCompanionOverview {
    /// Grants that still authenticate, most recently seen first.
    public var activeGrants: [BrowserCompanionGrantSummary] {
        grants.filter(\.isActive).sorted {
            ($0.lastSeenAt ?? $0.createdAt) > ($1.lastSeenAt ?? $1.createdAt)
        }
    }
}

extension BrowserTaskKind {
    /// What the paused capture was finishing, for notification and row copy.
    public var noun: String {
        switch self {
        case .orderDetail: "order"
        case .productEnrichment: "product details"
        case .unrecognized: "capture"
        }
    }
}

/// A background capture paused because the store needs a person (`needs_human`), at most one
/// per Vendor account. It holds no order data; resuming lets the extension retry the same target.
extension BrowserHandoff {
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
        case .other, .unrecognized: "Needs a look"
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
        case nil, .other, .unrecognized: nil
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
        public let deliver: [BrowserHandoff]
        /// Accounts whose notification should be withdrawn: nothing is pending for them anymore.
        public let withdraw: [String]
    }

    /// An account already notified stays quiet while any of its handoffs is still pending,
    /// including the announced one; once none is pending its notification is withdrawn, and a
    /// later handoff for it notifies again.
    public func plan(for handoffs: [BrowserHandoff]) -> Plan {
        let byAccount = Dictionary(grouping: handoffs, by: \.accountKey)
        let withdraw = notified.keys.filter { byAccount[$0] == nil }.sorted()
        let deliver = byAccount.compactMap { account, pending -> BrowserHandoff? in
            guard notified[account] == nil else { return nil }
            return pending.min { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
        }
        .sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
        return Plan(deliver: deliver, withdraw: withdraw)
    }

    public mutating func record(_ handoff: BrowserHandoff) {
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
