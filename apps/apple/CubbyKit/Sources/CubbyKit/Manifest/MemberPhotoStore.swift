import CubbyAPI
import Foundation
import Observation

/// Household member avatar URLs keyed by `LedgerParty` shortcode, loaded once per session from
/// `ledgerParty.memberLogins` and shared across every avatar surface (no fetch per row).
@MainActor @Observable
public final class MemberPhotoStore {
    private var photosByPartyID: [String: URL] = [:]
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var loadedGeneration: Int?
    @ObservationIgnored private var inFlight: Task<Void, Never>?

    public init() {}

    /// The member's avatar URL, or nil when none is linked or loaded yet.
    public func photoURL(for ledgerPartyID: String?) -> URL? {
        guard let ledgerPartyID, !ledgerPartyID.isEmpty else { return nil }
        return photosByPartyID[ledgerPartyID]
    }

    /// Loads `ledgerParty.memberLogins` once for the current session/host; subsequent calls are no-ops
    /// until `bind` or `reset` advances the generation.
    public func loadOnce(client: CubbyClient) async {
        let gen = generation
        if loadedGeneration == gen { return }
        if let existing = inFlight {
            await existing.value
            return
        }
        let task = Task { @MainActor [weak self] in
            defer { self?.inFlight = nil }
            do {
                let output = try await client.native_ledgerParty_memberLogins()
                guard let self, self.generation == gen else { return }
                var next: [String: URL] = [:]
                for user in output.users {
                    guard let party = user.ledgerParty,
                        let raw = user.image?.trimmingCharacters(in: .whitespacesAndNewlines),
                        !raw.isEmpty,
                        let url = URL(string: raw, relativeTo: client.baseURL)?.absoluteURL
                    else { continue }
                    next[party.shortcode] = url
                }
                self.photosByPartyID = next
                self.loadedGeneration = gen
            } catch {
                // Leave loadedGeneration unset so a later retry or foreground pass can populate
                // photos once the connection recovers; avatars degrade cleanly to initials.
            }
        }
        inFlight = task
        await task.value
    }

    /// Rebinds to a new host/client, dropping any previously cached member photos.
    public func bind(_ client: CubbyClient) {
        _ = client
        reset()
    }

    /// Drops cached photos when the session ends or switches host.
    public func reset() {
        generation += 1
        loadedGeneration = nil
        inFlight?.cancel()
        inFlight = nil
        photosByPartyID = [:]
    }

    /// Populates member photos directly for previews and tests.
    public func seed(_ photos: [String: URL]) {
        photosByPartyID = photos
        loadedGeneration = generation
    }
}
