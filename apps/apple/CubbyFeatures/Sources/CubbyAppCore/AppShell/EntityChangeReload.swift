import CubbyKit
import SwiftUI

extension View {
    /// Rereads this screen after this app writes one of `keys`: at once while it is on screen,
    /// otherwise when it comes back. A write to anything else neither runs this view's body nor
    /// cancels a reread, as watching `entityMutationRevision` would.
    /// Pass `catchUp` when the content can outlive the view.
    package func reloadsForEntityChanges(
        of keys: Set<EntityKey>, catchUp: ScreenCatchUp? = nil, reload: @escaping () async -> Void
    ) -> some View {
        modifier(EntityChangeReload(keys: keys, retained: catchUp, reload: reload))
    }
}

private struct EntityChangeReload: ViewModifier {
    struct Step: Equatable {
        let screen: ObjectIdentifier
        let keys: Set<EntityKey>
        let revision: Int
    }

    let keys: Set<EntityKey>
    let retained: ScreenCatchUp?
    let reload: () async -> Void
    @Environment(AppModel.self) private var appModel
    @State private var own = ScreenCatchUp()

    func body(content: Content) -> some View {
        let catchUp = retained ?? own
        let revision = appModel.entityRevision(of: keys)
        content.task(id: Step(screen: ObjectIdentifier(catchUp), keys: keys, revision: revision)) {
            // The screen's own load covers what was written before it first appeared.
            if let seen = catchUp.writes, seen.keys == keys, seen.revision != revision {
                await reload()
                // An interrupted reread is owed again.
                guard !Task.isCancelled else { return }
            }
            catchUp.writes = (keys, revision)
        }
    }
}
