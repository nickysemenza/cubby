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

    /// Rows any resolver has read or a picker has chosen, so a just-picked record and the same
    /// selection on another surface name themselves without another read.
    private static var known: [String: EntityRow] = [:]

    package private(set) var rows: [String: EntityRow] = [:]
    package private(set) var missing: Set<String> = []
    package private(set) var errors: [String: String] = [:]

    package func title(_ id: String, descriptor: EntityDescriptor) -> String {
        if missing.contains(id) { return "Missing \(descriptor.singular.lowercased())" }
        if errors[id] != nil { return "Unavailable \(descriptor.singular)" }
        guard let row = rows[id] else { return "Loading \(descriptor.singular.lowercased())…" }
        guard row.title != id, !row.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            return "Unnamed \(descriptor.singular)"
        }
        return row.title
    }

    package func remember(_ row: EntityRow) {
        Self.known[row.id] = row
        rows[row.id] = row
        missing.remove(row.id)
        errors[row.id] = nil
    }

    package func resolve(
        _ ids: [String], descriptor: EntityDescriptor, client: CubbyClient, retry: Bool = false
    )
        async
    {
        var seen = Set<String>()
        let unread = ids.filter { id in
            guard seen.insert(id).inserted else { return false }
            if !retry, rows[id] == nil, let known = Self.known[id] { remember(known) }
            // A failed read is read again whenever its surface re-runs this task.
            return retry || (rows[id] == nil && !missing.contains(id))
        }
        guard !unread.isEmpty else { return }
        let batch = descriptor.key.nativeReadKind == .kernel && descriptor.key.httpActions.contains(.list)
        let limit = batch ? 100 : 1
        for start in stride(from: 0, to: unread.count, by: limit) {
            guard !Task.isCancelled else { return }
            let chunk = Array(unread[start..<min(start + limit, unread.count)])
            for id in chunk { errors[id] = nil }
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
                let found = Set(fetched.map(\.id))
                for row in fetched { remember(row) }
                for id in chunk where !found.contains(id) { missing.insert(id) }
            } catch {
                guard !Task.isCancelled else { return }
                Diagnostics.report(error, context: "picker.selection")
                for id in chunk { errors[id] = error.userMessage }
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
    @Environment(\.dynamicTypeSize) private var textSize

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
        if let row = resolver.rows[id] {
            HStack(spacing: CubbyTokens.Space.sm) {
                Thumb(
                    url: row.imageURL, size: RecordRowMetrics.thumbnail,
                    symbol: descriptor.recordSymbol(in: row), emoji: descriptor.recordEmoji(in: row))
                Text(resolver.title(id, descriptor: descriptor))
                    .lineLimit(textSize.isAccessibilitySize ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else if resolver.missing.contains(id) {
            Label(resolver.title(id, descriptor: descriptor), systemImage: "questionmark.folder")
                .foregroundStyle(.secondary)
        } else if let message = resolver.errors[id] {
            if let retry {
                InlineLoadFailure(message: message, retry: retry)
            } else {
                Label(resolver.title(id, descriptor: descriptor), systemImage: "exclamationmark.triangle")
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

    package var body: some View {
        let descriptor = EntityCatalog[entity]
        // The stack keeps one `.task` identity while the content changes state.
        HStack {
            RecordSelectionIdentity(id: id, descriptor: descriptor, resolver: resolver)
        }
        .task(id: id) {
            await resolver.resolve([id], descriptor: descriptor, client: appModel.client)
        }
    }
}

private extension EntityDescriptor {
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
