// Dependency-free on purpose: the iOS widget extension compiles this file directly (project.yml),
// as it does HouseholdPulseSnapshot.swift, so the app and the widget share one queue identity.

/// The companion image queue's `BackgroundActivity` id, which its Live Activity also carries.
nonisolated public enum DeviceWorkIdentity {
    public static let imageQueueActivityID = "companion-image-queue"
}
