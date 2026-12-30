import CubbyKit
import SwiftUI

/// One counter per key, so reading one key's revision never observes writes to another.
@MainActor
final class EntityRevisions {
    @Observable
    @MainActor
    final class Counter {
        var value = 0
    }

    private let counters = Dictionary(uniqueKeysWithValues: EntityKey.allCases.map { ($0, Counter()) })

    func revision(of keys: Set<EntityKey>) -> Int {
        keys.reduce(0) { $0 + (counters[$1]?.value ?? 0) }
    }

    func record(_ keys: Set<EntityKey>) {
        for key in keys { counters[key]?.value += 1 }
    }
}

extension View {
    /// Rereads this screen after this app writes one of `keys`: at once while it is on screen,
    /// otherwise when it comes back. A write to anything else neither runs this view's body nor
    /// cancels a reread, as watching `entityMutationRevision` would.
    /// Pass `catchUp` when the content can outlive the view.
    /// Pass `ready: false` while the screen's own initial load is in flight so incoming changes
    /// remain unacknowledged and run one catch-up reload as soon as `ready` becomes `true`.
    package func reloadsForEntityChanges(
        of keys: Set<EntityKey>,
        catchUp: ScreenCatchUp? = nil,
        ready: Bool = true,
        reload: @escaping () async -> Void
    ) -> some View {
        modifier(EntityChangeReload(keys: keys, retained: catchUp, ready: ready, reload: reload))
    }
}

/// Evaluates one `EntityChangeReload` step against a `ScreenCatchUp`. Kept out of the view
/// modifier so mid-load deferral and post-settlement catch-up are directly unit-testable.
@MainActor
package enum EntityChangeReloadStep {
    package static func run(
        catchUp: ScreenCatchUp,
        keys: Set<EntityKey>,
        revision: Int,
        ready: Bool,
        reload: () async -> Void
    ) async {
        guard let seen = catchUp.writes, seen.keys == keys else {
            // The screen's own load covers what was written before it first appeared.
            catchUp.writes = (keys, revision)
            return
        }
        guard seen.revision != revision else { return }
        // Do not acknowledge a change while the screen is still loading; once `ready` flips true,
        // this step runs again and triggers one catch-up reload.
        guard ready else { return }
        await reload()
        // An interrupted reread is owed again.
        guard !Task.isCancelled else { return }
        catchUp.writes = (keys, revision)
    }
}

private struct EntityChangeReload: ViewModifier {
    struct Step: Equatable {
        let screen: ObjectIdentifier
        let keys: Set<EntityKey>
        let revision: Int
        let ready: Bool
    }

    let keys: Set<EntityKey>
    let retained: ScreenCatchUp?
    let ready: Bool
    let reload: () async -> Void
    @Environment(AppModel.self) private var appModel
    @State private var own = ScreenCatchUp()

    func body(content: Content) -> some View {
        let catchUp = retained ?? own
        let revision = appModel.entityRevision(of: keys)
        content.task(
            id: Step(
                screen: ObjectIdentifier(catchUp), keys: keys, revision: revision, ready: ready)
        ) {
            await EntityChangeReloadStep.run(
                catchUp: catchUp, keys: keys, revision: revision, ready: ready, reload: reload)
        }
    }
}
