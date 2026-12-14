import CubbyAPI
import Foundation

// The Browser Companion's wire models are generated from the `browserCompanion` operation
// contract (`CubbyAPI`); these extensions add what the settings screen reads from them.

extension BrowserCompanionGrantSummary {
    /// Whether this browser's key still authenticates.
    public var isActive: Bool { revokedAt == nil }
}

extension BrowserCompanionOverview {
    /// Grants that still authenticate, most recently seen first.
    public var activeGrants: [BrowserCompanionGrantSummary] {
        grants.filter(\.isActive).sorted {
            ($0.lastSeenAt ?? $0.createdAt) > ($1.lastSeenAt ?? $1.createdAt)
        }
    }
}
