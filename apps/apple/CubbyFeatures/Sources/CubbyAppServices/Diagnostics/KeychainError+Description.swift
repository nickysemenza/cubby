import CubbyKit
import Foundation
import Security

/// Sign-in stores its credential in the keychain; a refusal there surfaced as
/// "CubbyKit.KeychainError error 1". `ErrorDiagnostic` reads `errorDescription`, so the notice
/// says what happened in words and keeps the OSStatus for the report.
nonisolated extension KeychainError: @retroactive LocalizedError {
    public var errorDescription: String? {
        let detail = SecCopyErrorMessageString(status, nil) as String?
        let reason: String =
            switch status {
            case errSecInteractionNotAllowed:
                "Cubby can't reach the keychain while this device is locked. Unlock it and try again."
            case errSecUserCanceled, errSecAuthFailed:
                "Keychain access was cancelled, so Cubby couldn't save your sign-in."
            case errSecMissingEntitlement:
                "This build of Cubby isn't allowed to use the keychain, so it couldn't save your sign-in."
            default:
                "Cubby couldn't save your sign-in to the keychain."
            }
        return detail.map { "\(reason) (\($0), \(status))" } ?? "\(reason) (\(status))"
    }
}
