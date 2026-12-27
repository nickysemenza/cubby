import CubbyKit
import SwiftUI

extension View {
    /// Rereads this screen when the server changed an image it shows. Only the modifier watches the
    /// log, so an image elsewhere never runs this view's body, which would close its open menus.
    package func reloadsForImageChanges(
        catchUp: ScreenCatchUp? = nil,
        where concerns: @escaping (ImageChanges) async -> Bool, reload: @escaping () async -> Void
    ) -> some View {
        modifier(ImageChangeReload(retained: catchUp, concerns: concerns, reload: reload))
    }

    /// Delivers missed and live image changes straight to a model that owns its own rereads.
    package func reloadsForImageChanges(
        catchUp: ScreenCatchUp? = nil,
        receive: @escaping (ImageChanges) -> Void
    ) -> some View {
        modifier(ImageChangeDelivery(retained: catchUp, receive: receive))
    }
}

/// The latest image changes. A screen that was covered or updated late reads all it missed.
@Observable
@MainActor
package final class ImageChangeLog {
    package private(set) var revision = 0
    @ObservationIgnored private var recent: [ImageChanges] = []
    private static let limit = 50

    func append(_ change: ImageChanges) {
        recent = (recent + [change]).suffix(Self.limit)
        revision += 1
    }

    /// Changes no longer kept read as "any image may have changed".
    func changes(since last: Int) -> ImageChanges {
        let missed = revision - last
        guard missed <= recent.count else { return ImageChanges(status: nil, pictures: nil) }
        return recent.suffix(missed).reduce(into: ImageChanges(status: [], pictures: [])) { $0.merge($1) }
    }
}

private struct ImageChangeDelivery: ViewModifier {
    struct Step: Equatable {
        let screen: ObjectIdentifier
        let revision: Int
    }

    let retained: ScreenCatchUp?
    let receive: (ImageChanges) -> Void
    @Environment(AppModel.self) private var appModel
    @State private var own = ScreenCatchUp()

    func body(content: Content) -> some View {
        let log = appModel.imageChanges
        let catchUp = retained ?? own
        let step = Step(screen: ObjectIdentifier(catchUp), revision: log.revision)
        content.onChange(of: step, initial: true) {
            let last = catchUp.images
            catchUp.images = log.revision
            guard let last, last < log.revision else { return }
            receive(log.changes(since: last))
        }
    }
}

private struct ImageChangeReload: ViewModifier {
    let retained: ScreenCatchUp?
    let concerns: (ImageChanges) async -> Bool
    let reload: () async -> Void
    @State private var reloader = ImageChangeReloader()

    func body(content: Content) -> some View {
        content.modifier(
            ImageChangeDelivery(retained: retained) { change in
                reloader.receive(change, concerns: concerns, reload: reload)
            }
        )
    }
}

/// One reread at a time. What rings meanwhile is judged against the rows that reread brought.
@MainActor
final class ImageChangeReloader {
    private var pending: ImageChanges?
    private var task: Task<Void, Never>?
    /// The latest screen's, so a change that arrives after it moved on rereads what it shows now.
    private var screen: (concerns: (ImageChanges) async -> Bool, reload: () async -> Void)?

    func receive(
        _ change: ImageChanges, concerns: @escaping (ImageChanges) async -> Bool,
        reload: @escaping () async -> Void
    ) {
        if pending == nil { pending = change } else { pending?.merge(change) }
        screen = (concerns, reload)
        guard task == nil else { return }
        task = Task {
            while let next = pending, let screen {
                pending = nil
                if await screen.concerns(next) { await screen.reload() }
            }
            screen = nil
            task = nil
        }
    }
}

extension ImageChanges {
    /// A row-change predicate for a list of `key`. A filtered Images list may gain a member
    /// from any image change, even when none of its current rows match.
    nonisolated package func rowChange(for key: EntityKey, filtered: Bool = false) -> RowChange {
        if key == .image && filtered { return .all }
        return RowChange { rows in concerns(rows, of: key) }
    }

    /// An image's own row shows its status; any other row shows only pictures.
    nonisolated package func concerns(_ rows: some Sequence<EntityRow>, of key: EntityKey) -> Bool {
        rows.contains { (key == .image && concerns($0.id)) || showsChangedPicture($0.raw) }
    }

    /// Whether `value` names a changed picture, or any image when it is not known which changed.
    nonisolated package func showsChangedPicture(_ value: JSONValue) -> Bool {
        switch value {
        case .string(let text): pictures?.contains(text) ?? text.hasPrefix("IMG-")
        case .array(let values): values.contains(where: showsChangedPicture)
        case .object(let fields): fields.values.contains(where: showsChangedPicture)
        case .null, .bool, .number: false
        }
    }
}
