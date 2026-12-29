import CubbyKit
import Foundation

/// A web view the pool can keep between screens.
@MainActor
package protocol HostedRecordRetaining: AnyObject {
    var isDirty: Bool { get }
    var isUsable: Bool { get }
    var isWarm: Bool { get }
    var canonicalPath: HostedRecordPath? { get }
    func setVisible(_ visible: Bool)
    func stop()
}

package extension HostedRecordRetaining {
    var canonicalPath: HostedRecordPath? { nil }
}

/// Which hosted record web views stay alive while no screen shows them: pages covered by a pushed
/// screen, unsaved drafts whose screen is gone, and one preloaded spare. Never more than `capacity`
/// in all. A page on screen is its screen's own and does not count.
@MainActor
package final class HostedRecordPool<Host: HostedRecordRetaining> {
    package enum Source { case retained, spare, new }

    @MainActor
    private struct Entry {
        let host: Host
        /// The route the owner uses, which can still name a merged record.
        let path: HostedRecordPath
        var canonicalPath: HostedRecordPath { host.canonicalPath ?? path }
        /// The screen it belongs to; nil for a draft whose screen is gone.
        var owner: UUID?
        var isVisible: Bool
    }

    package static var capacity: Int { 3 }

    /// Least recently shown first.
    private var entries: [Entry] = []
    package private(set) var spare: Host?

    package init() {}

    package var hiddenCount: Int { entries.count { !$0.isVisible } + (spare == nil ? 0 : 1) }

    /// The web view for `owner`'s screen: the one it already has, else a detached draft of the same
    /// record, else the spare when it is ready, else a new one.
    package func show(_ path: HostedRecordPath, owner: UUID, make: () -> Host) -> (host: Host, source: Source)
    {
        discardUnusable()
        for entry in entries where entry.owner == owner && entry.path != path && entry.canonicalPath != path {
            retire(entry.host)
        }
        let kept =
            entries.firstIndex { $0.owner == owner }
            ?? entries.firstIndex { $0.owner == nil && $0.host.isDirty && $0.canonicalPath == path }
        let host: Host
        let source: Source
        if let kept {
            host = entries.remove(at: kept).host
            source = .retained
        } else if let ready = spare, ready.isWarm {
            host = ready
            spare = nil
            source = .spare
        } else {
            host = make()
            source = .new
        }
        entries.append(Entry(host: host, path: path, owner: owner, isVisible: true))
        host.setVisible(true)
        trim()
        return (host, source)
    }

    /// `owner`'s screen is covered, or its tab is hidden. It keeps its web view while there is room.
    @discardableResult
    package func hide(owner: UUID) -> Host? {
        guard let index = entries.firstIndex(where: { $0.owner == owner }) else { return nil }
        let host = entries[index].host
        entries[index].isVisible = false
        host.setVisible(false)
        trim()
        return host
    }

    /// `owner`'s screen is gone. Only an unsaved draft outlives it.
    package func release(owner: UUID) {
        guard let index = entries.firstIndex(where: { $0.owner == owner }) else { return }
        entries[index].owner = nil
        entries[index].isVisible = false
        entries[index].host.setVisible(false)
        trim()
    }

    /// Whether a new spare would fit without pushing out something better.
    package var hasRoomForSpare: Bool {
        discardUnusable()
        return spare == nil && hiddenCount < Self.capacity
    }

    package func keepSpare(_ host: Host) {
        host.setVisible(false)
        spare?.stop()
        spare = host
        trim()
    }

    /// Memory is short: everything hidden goes except unsaved drafts.
    package func dropClean() {
        spare?.stop()
        spare = nil
        for entry in entries where !entry.isVisible && !entry.host.isDirty { retire(entry.host) }
    }

    /// Drops what is no longer worth keeping, then the least valuable until the rest fits: the
    /// longest-hidden clean record, then a clean list, then the spare, then the oldest draft (which
    /// the web page has also saved in its own storage).
    package func trim() {
        discardUnusable()
        for entry in entries where entry.owner == nil && !entry.host.isDirty { retire(entry.host) }
        while hiddenCount > Self.capacity {
            let clean = entries.filter { !$0.isVisible && !$0.host.isDirty }
            // Losing its place costs a member more in a long list than in a record.
            if let covered = clean.first(where: { $0.path.id != nil }) ?? clean.first {
                retire(covered.host)
            } else if let unused = spare {
                unused.stop()
                spare = nil
            } else if let draft = entries.first(where: { !$0.isVisible }) {
                retire(draft.host)
            }
        }
    }

    private func discardUnusable() {
        if let unused = spare, !unused.isUsable {
            unused.stop()
            spare = nil
        }
        for entry in entries where !entry.host.isUsable { retire(entry.host) }
    }

    private func retire(_ host: Host) {
        entries.removeAll { $0.host === host }
        host.stop()
    }
}
