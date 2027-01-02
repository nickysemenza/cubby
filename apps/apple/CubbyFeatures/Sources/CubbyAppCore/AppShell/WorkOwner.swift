import CubbyKit
import Foundation

/// Whose unsent work something on this device is: one account on one server. Photo commits, photo
/// import runs and count drafts are all kept under it, so work resumes only for the person who
/// made it. Until the server has named the account, the session credential stands in.
package struct WorkOwner: Hashable, Sendable {
    package let server: URL
    let identity: String

    init(server: URL, accountID: String) {
        self.server = server
        identity = "account:\(accountID)"
    }

    init(server: URL, credential: CubbyCredential?) {
        self.server = server
        identity =
            switch credential {
            case .some(.bearer(let token)), .some(.apiKey(let token)): token
            case nil: "signed-out"
            }
    }

    /// The directory and owner mark for photos.
    var photoKey: String { Self.digest("\(server.absoluteString)|\(identity)") }

    /// The `UserDefaults` namespace for recount and photo pass progress.
    package var draftNamespace: String { "\(CubbyBaseURL.host(of: server)).\(Self.digest(identity))" }

    private static func digest(_ value: String) -> String { Data(value.utf8).sha256Hex }
}

/// Progress through a recount or photo pass, kept in `UserDefaults` per `WorkOwner`.
package enum CountDrafts {
    private static func recountKey(_ owner: WorkOwner) -> String {
        "\(RecountSession.progressKeyPrefix)\(owner.draftNamespace)"
    }
    package static let photoPassPrefix = "cubby.photo-pass.v1."
    private static func photoPassPrefix(_ owner: WorkOwner) -> String {
        "\(photoPassPrefix)\(owner.draftNamespace)."
    }

    /// Moves `from`'s drafts to `to`. Where both have one, the account's own stays.
    static func move(from: WorkOwner, to: WorkOwner, in defaults: UserDefaults = .standard) {
        guard from.draftNamespace != to.draftNamespace else { return }
        RecountSession.moveProgress(from: recountKey(from), to: recountKey(to), in: defaults)
        for (key, suffix) in photoPasses(of: from, in: defaults) {
            let target = photoPassPrefix(to) + suffix
            if defaults.object(forKey: target) == nil {
                defaults.set(defaults.object(forKey: key), forKey: target)
            }
            defaults.removeObject(forKey: key)
        }
    }

    static func hasDrafts(_ owner: WorkOwner, in defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: recountKey(owner)) != nil || !photoPasses(of: owner, in: defaults).isEmpty
    }

    static func discard(_ owner: WorkOwner, in defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: recountKey(owner))
        for (key, _) in photoPasses(of: owner, in: defaults) { defaults.removeObject(forKey: key) }
    }

    private static func photoPasses(
        of owner: WorkOwner, in defaults: UserDefaults
    ) -> [(key: String, suffix: String)] {
        let prefix = photoPassPrefix(owner)
        return defaults.dictionaryRepresentation().keys.filter { $0.hasPrefix(prefix) }
            .map { ($0, String($0.dropFirst(prefix.count))) }
    }
}
