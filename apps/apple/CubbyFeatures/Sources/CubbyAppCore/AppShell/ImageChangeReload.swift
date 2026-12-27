import CubbyKit
import SwiftUI

extension View {
    /// Rereads this screen when the server changed an image it shows. Only the modifier watches the
    /// log, so an image elsewhere never runs this view's body, which would close its open menus.
    package func reloadsForImageChanges(
        where concerns: @escaping (ImageChanges) async -> Bool, reload: @escaping () async -> Void
    ) -> some View {
        modifier(ImageChangeReload(concerns: concerns, reload: reload))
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

private struct ImageChangeReload: ViewModifier {
    let concerns: (ImageChanges) async -> Bool
    let reload: () async -> Void
    @Environment(AppModel.self) private var appModel
    @State private var reloader = ImageChangeReloader()

    func body(content: Content) -> some View {
        let log = appModel.imageChanges
        content.onChange(of: log.revision) { last, _ in
            reloader.receive(log.changes(since: last), concerns: concerns, reload: reload)
        }
    }
}

/// One reread at a time. What rings meanwhile is judged against the rows that reread brought.
@MainActor
final class ImageChangeReloader {
    private var pending: ImageChanges?
    private var task: Task<Void, Never>?

    func receive(
        _ change: ImageChanges, concerns: @escaping (ImageChanges) async -> Bool,
        reload: @escaping () async -> Void
    ) {
        if pending == nil { pending = change } else { pending?.merge(change) }
        guard task == nil else { return }
        task = Task {
            while let next = pending {
                pending = nil
                if await concerns(next) { await reload() }
            }
            task = nil
        }
    }
}

extension ImageChanges {
    /// Waits for a load in flight first: it may bring the image as it was before the change.
    @MainActor package func concerns(_ list: GenericEntityListModel) async -> Bool {
        await list.settle()
        return concerns(list.loadedRows)
    }

    /// An image's own row shows its status; any other row shows only its picture.
    package func concerns(_ rows: some Sequence<EntityRow>) -> Bool {
        guard let pictures else { return true }
        return rows.contains { concerns($0.id) || $0.raw.names(pictures) }
    }
}

extension JSONValue {
    fileprivate func names(_ ids: Set<String>) -> Bool {
        switch self {
        case .string(let value): ids.contains(value)
        case .array(let values): values.contains { $0.names(ids) }
        case .object(let fields): fields.values.contains { $0.names(ids) }
        case .null, .bool, .number: false
        }
    }
}
