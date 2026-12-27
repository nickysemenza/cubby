import CubbyKit
import SwiftUI

extension View {
    /// Rereads this screen after this app writes one of `keys`: at once while it is on screen,
    /// otherwise when it comes back. A write to anything else neither runs this view's body nor
    /// cancels a reread, as watching `entityMutationRevision` would.
    package func reloadsForEntityChanges(
        of keys: Set<EntityKey>, reload: @escaping () async -> Void
    ) -> some View {
        modifier(EntityChangeReload(keys: keys, reload: reload))
    }
}

private struct EntityChangeReload: ViewModifier {
    struct Seen: Equatable {
        let keys: Set<EntityKey>
        let revision: Int
    }

    let keys: Set<EntityKey>
    let reload: () async -> Void
    @Environment(AppModel.self) private var appModel
    @State private var seen: Seen?

    func body(content: Content) -> some View {
        let current = Seen(keys: keys, revision: appModel.entityRevision(of: keys))
        content.task(id: current) {
            // The screen's own load covers what was written before it first appeared.
            if let seen, seen.keys == keys, seen != current {
                await reload()
                // An interrupted reread is owed again.
                guard !Task.isCancelled else { return }
            }
            seen = current
        }
    }
}
