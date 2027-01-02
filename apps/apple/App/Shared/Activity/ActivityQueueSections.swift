import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// How Activity words the companion worker's phase. Every phase has its own sentence, so a quiet
/// device always says why it is quiet.
extension CompanionImageWorkerActivity {
    var statusTitle: String {
        if isRemotelyPausedWhileWaiting { return "Paused from the web" }
        switch phase {
        case .stopped: return "Not running"
        case .automaticWorkOff: return "Automatic work is off"
        case .backgrounded: return "Waiting for the app to be open"
        case .asleep: return "Paused while this Mac sleeps"
        case .connecting: return "Disconnected — reconnecting"
        case .idle: return "Connected — no image work waiting"
        case .pulling: return "Checking for image work"
        case .processing:
            return processingCount > 1 ? "Processing \(processingCount) image jobs" : "Processing 1 image job"
        case .updateRequired: return "Update required to process images"
        }
    }

    private var isRemotelyPausedWhileWaiting: Bool {
        remotePaused && (phase == .idle || phase == .pulling)
    }

    var statusSymbol: CubbyIcon {
        if isRemotelyPausedWhileWaiting { return .paused }
        switch phase {
        case .stopped: return .stop
        case .automaticWorkOff: return .blocked
        case .backgrounded: return .waiting
        case .asleep: return .nightMode
        case .connecting: return .offline
        case .idle: return .approve
        case .pulling: return .download
        case .processing: return .settings
        case .updateRequired: return .update
        }
    }

    var showsStatusInWork: Bool {
        if statusNeedsAttention || lastError != nil { return true }
        switch phase {
        case .backgrounded, .asleep, .pulling, .processing: return true
        case .stopped, .automaticWorkOff, .connecting, .idle, .updateRequired: return false
        }
    }

    /// Phases the member can act on (update, reconnect) read as warnings.
    var statusNeedsAttention: Bool {
        phase == .updateRequired || phase == .connecting || remotePaused || undeliveredResults > 0
    }
}

/// The first row of Activity's "This device" section: the companion worker's live phase, its
/// last error, and results set aside after failed deliveries.
struct CompanionWorkerStatusRow: View {
    let activity: CompanionImageWorkerActivity

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Label(activity.statusTitle, icon: activity.statusSymbol)
                    .font(.headline)
                    .foregroundStyle(activity.statusNeedsAttention ? CubbyTokens.warningInk : .primary)
                if activity.phase == .connecting || activity.phase == .pulling {
                    LoadingIndicator.spinner(label: "Working")
                }
            }
            if activity.phase == .connecting {
                CompanionConnectionProgress(activity: activity)
            }
            if activity.phase == .updateRequired {
                Text("Update Cubby from TestFlight. Other devices keep processing images meanwhile.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if activity.undeliveredResults > 0 {
                Text(
                    activity.undeliveredResults == 1
                        ? "1 result waiting to deliver"
                        : "\(activity.undeliveredResults) results waiting to deliver"
                )
                .font(.caption)
                if let error = activity.deliveryError {
                    Text(error).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                }
            }
            if let error = activity.lastError, activity.phase != .updateRequired {
                Text(error).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .accessibilityElement(children: .combine)
    }
}

/// While reconnecting: which attempt this is and when the next one starts, so a device that
/// cannot subscribe shows that it is still trying and how often.
private struct CompanionConnectionProgress: View {
    let activity: CompanionImageWorkerActivity

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Text(detail(now: context.date))
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
        }
    }

    private func detail(now: Date) -> String {
        guard activity.connectionAttempt > 0 else { return "Connecting to Cubby…" }
        let attempt = "Attempt \(activity.connectionAttempt) failed"
        guard let next = activity.nextConnectAt else { return "\(attempt) · trying again now" }
        let seconds = max(0, Int(next.timeIntervalSince(now).rounded(.up)))
        return "\(attempt) · next try in \(seconds)s"
    }
}
