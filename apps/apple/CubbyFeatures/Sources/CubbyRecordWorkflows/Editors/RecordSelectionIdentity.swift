import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Fields and picker sheets batch unresolved choices by entity.
/// Failed or missing reads never replace the saved value or expose its identifier as a name.
@MainActor
@Observable
package final class RecordSelectionResolver {
    package init() {}

    fileprivate struct Selection {
        var rows: [String: EntityRow] = [:]
        var missing: Set<String> = []
        var errors: [String: String] = [:]
    }

    private weak var client: CubbyClient?
    private var hasBoundClient = false
    private var entity: EntityKey?
    private var bindingGeneration = 0
    private var selections: [EntityKey: Selection] = [:]

    package var rows: [String: EntityRow] { activeSelection.rows }
    package var missing: Set<String> { activeSelection.missing }
    package var errors: [String: String] { activeSelection.errors }

    private var activeSelection: Selection {
        entity.map(selection(for:)) ?? Selection()
    }

    fileprivate func selection(for entity: EntityKey) -> Selection {
        selections[entity] ?? Selection()
    }

    fileprivate func isBound(to client: CubbyClient) -> Bool {
        self.client === client
    }

    package func title(_ id: String, descriptor: EntityDescriptor) -> String {
        let selection = selection(for: descriptor.key)
        if selection.missing.contains(id) { return "Missing \(descriptor.singular.lowercased())" }
        if selection.errors[id] != nil { return "Unavailable \(descriptor.singular)" }
        guard let row = selection.rows[id] else { return "Loading \(descriptor.singular.lowercased())…" }
        return descriptor.pickerTitle(of: row)
    }

    package func remember(_ row: EntityRow, entity: EntityKey) {
        if self.entity == nil { self.entity = entity }
        selections[entity, default: Selection()].rows[row.id] = row
        selections[entity, default: Selection()].missing.remove(row.id)
        selections[entity, default: Selection()].errors[row.id] = nil
    }

    package func resolve(
        _ ids: [String], descriptor: EntityDescriptor, client: CubbyClient, retry: Bool = false
    )
        async
    {
        guard !Task.isCancelled else { return }
        let entity = descriptor.key
        if self.client !== client {
            if hasBoundClient { selections.removeAll() }
            self.client = client
            hasBoundClient = true
            bindingGeneration += 1
        }
        if self.entity != entity {
            self.entity = entity
            bindingGeneration += 1
        }
        let generation = bindingGeneration
        let stored = selection(for: entity)
        var seen = Set<String>()
        let unread = ids.filter { id in
            guard seen.insert(id).inserted else { return false }
            // A failed read is read again whenever its surface re-runs this task.
            return retry || (stored.rows[id] == nil && !stored.missing.contains(id))
        }
        guard !unread.isEmpty else { return }
        let batch = descriptor.key.nativeReadKind == .kernel && descriptor.key.httpActions.contains(.list)
        let limit = batch ? 100 : 1
        for start in stride(from: 0, to: unread.count, by: limit) {
            guard !Task.isCancelled, generation == bindingGeneration else { return }
            let chunk = Array(unread[start..<min(start + limit, unread.count)])
            for id in chunk { selections[entity, default: Selection()].errors[id] = nil }
            do {
                let fetched: [EntityRow]
                if batch {
                    fetched = try await client.rows(
                        descriptor, ids: chunk, fields: descriptor.selectionFields)
                } else {
                    // Dedicated detail APIs such as USDA Food do not accept an ID list.
                    fetched = try await client.row(descriptor, id: chunk[0]).map { [$0] } ?? []
                }
                try Task.checkCancellation()
                guard generation == bindingGeneration else { return }
                let found = Set(fetched.map(\.id))
                for row in fetched { remember(row, entity: entity) }
                for id in chunk where !found.contains(id) {
                    selections[entity, default: Selection()].missing.insert(id)
                }
            } catch {
                guard !Task.isCancelled, generation == bindingGeneration else { return }
                Diagnostics.report(error, context: "picker.selection")
                for id in chunk { selections[entity, default: Selection()].errors[id] = error.userMessage }
            }
        }
    }
}

package struct RecordSelectionIdentity: View {
    let id: String
    let descriptor: EntityDescriptor
    let resolver: RecordSelectionResolver
    /// Nil where the identity sits inside a button, which cannot hold a Retry of its own.
    var retry: (@MainActor () async -> Void)?

    package init(
        id: String, descriptor: EntityDescriptor, resolver: RecordSelectionResolver,
        retry: (@MainActor () async -> Void)? = nil
    ) {
        self.id = id
        self.descriptor = descriptor
        self.resolver = resolver
        self.retry = retry
    }

    package var body: some View {
        let selection = resolver.selection(for: descriptor.key)
        if let row = selection.rows[id] {
            HStack(spacing: CubbyTokens.Space.sm) {
                MediaCover(
                    url: row.imageURL, size: RecordRowMetrics.thumbnail,
                    symbol: descriptor.recordSymbol(in: row), emoji: descriptor.recordEmoji(in: row))
                Text(resolver.title(id, descriptor: descriptor))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else if selection.missing.contains(id) {
            Label(resolver.title(id, descriptor: descriptor), icon: .unfiled)
                .foregroundStyle(.secondary)
        } else if let message = selection.errors[id] {
            if let retry {
                InlineLoadFailure(message: message, retry: retry)
            } else {
                Label(resolver.title(id, descriptor: descriptor), icon: .warning)
                    .foregroundStyle(.secondary)
            }
        } else {
            LoadingIndicator(label: "Loading selection")
        }
    }
}

/// A stored selection for a field that holds only the id: it reads the record itself. The whole
/// field re-picks it, so a failed read stays a plain label and is read again on reappearance.
package struct StoredRecordSelection: View {
    package let id: String
    package let entity: EntityKey

    @Environment(AppModel.self) private var appModel
    @State private var resolver = RecordSelectionResolver()

    package init(id: String, entity: EntityKey) {
        self.id = id
        self.entity = entity
    }

    private struct Read: Hashable {
        let id: String
        let entity: EntityKey
        let client: ObjectIdentifier
    }

    package var body: some View {
        let descriptor = EntityCatalog[entity]
        let client = appModel.client
        // The stack keeps one `.task` identity while the content changes state.
        HStack {
            if resolver.isBound(to: client) {
                RecordSelectionIdentity(id: id, descriptor: descriptor, resolver: resolver)
            } else {
                LoadingIndicator(label: "Loading selection")
            }
        }
        .task(id: Read(id: id, entity: entity, client: ObjectIdentifier(client))) {
            await resolver.resolve([id], descriptor: descriptor, client: client)
        }
    }
}

extension EntityDescriptor {
    /// A row's name, falling back when the source only has its ID.
    func pickerTitle(of row: EntityRow) -> String {
        row.title == row.id || row.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "Unnamed \(singular)" : row.title
    }

    /// Keep the same title, thumbnail and record-specific glyph as a picked list row.
    var selectionFields: [String] {
        var fields = [titleField, "displayCover"]
        for key in [
            recordEmojiField, recordGlyph?.field, recordIconEntityField,
        ].compactMap({ $0 }) where !fields.contains(key) && field(key) != nil {
            fields.append(key)
        }
        return fields
    }
}
