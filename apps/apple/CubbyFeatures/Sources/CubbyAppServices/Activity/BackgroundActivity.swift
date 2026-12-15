import Foundation

/// One unit of work the native app is doing right now, on this device or on the server. Field
/// names deliberately mirror the server `ActivityRun` (`packages/schemas/src/activity.ts`) so a
/// later change can post these server-side without a reshape.
package struct BackgroundActivity: Identifiable, Hashable, Sendable {
    package enum Kind: String, Hashable, Sendable {
        case companionJob
        case libraryScan
        case hashRepair
        case classificationSweep
        case metadataSync
        case upload
        case healthImport
    }

    package enum Phase: String, Hashable, Sendable {
        case queued
        case running
        case finishing
    }

    /// Where tapping this activity should take the user. Only `.serverRun` deep-links into the
    /// shared Activity list's server-side run detail — device-local work (a library scan, a hash
    /// repair, a classification sweep, a manual photo upload) links to its
    /// own `.localActivity` id instead, resolved against whatever is currently reporting activities.
    package enum Link: Hashable, Sendable {
        case serverRun(String)
        case localActivity(String)
        case photos
        case activity
    }

    package let id: String
    package let kind: Kind
    package let title: String
    package let phase: Phase
    /// `0...1`, or `nil` for indeterminate work.
    package var progress: Double?
    package var detail: String?
    package let startedAt: Date
    package let link: Link
    package let isUserInitiated: Bool
    package let isCancellable: Bool

    package init(
        id: String, kind: Kind, title: String, phase: Phase, progress: Double? = nil,
        detail: String? = nil, startedAt: Date, link: Link, isUserInitiated: Bool, isCancellable: Bool
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.phase = phase
        self.progress = progress
        self.detail = detail
        self.startedAt = startedAt
        self.link = link
        self.isUserInitiated = isUserInitiated
        self.isCancellable = isCancellable
    }
}

package extension BackgroundActivity {
    /// The Apple Health import, whose detail is the Health screen itself.
    static let healthImportID = "apple-health-import"
}

package extension BackgroundActivity.Kind {
    /// The device-local Photos-screen work `BackgroundActivityCenter.slice(_:)` scopes a
    /// Photos-screen strip to, so it can never phrase things differently from the iOS bar or the
    /// macOS sidebar — both read the same `primary`/`aggregateProgress`/`summary` logic, just over
    /// a filtered `visibleActivities`.
    static let photoLibrary: Set<Self> = [.libraryScan, .hashRepair, .classificationSweep, .metadataSync]

    /// The work iOS keeps running together after the member leaves Cubby. Photo imports are not
    /// here: they upload through their own background session and Live Activity.
    static let deviceSync: Set<Self> = photoLibrary.union([.companionJob, .healthImport])
}

package func imageSkipReasonText(_ reason: String) -> String {
    switch reason {
    case "no_subject": "Apple found no foreground subject."
    case "unsupported_format": "This image format is unsupported for the operation."
    case "not_suitable":
        "The image was already transparent, or a previous eligibility policy skipped subject lift."
    case "Image is attached only as label evidence":
        "The previous label-only policy skipped subject lift. Queue missing processing to retry."
    default: reason
    }
}
