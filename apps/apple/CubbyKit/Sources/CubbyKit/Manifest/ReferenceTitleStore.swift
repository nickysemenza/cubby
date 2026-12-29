import Foundation
import Observation

/// Names for references that arrive as a bare code. A payload that names a record without its
/// title (a Needs you card's compared records) asks here, as web's `EntityRefLink` does: every
/// pill drawn in the same pass joins one `entity.list` read per entity, and the answer is kept
/// for the session so a second appearance costs nothing.
@MainActor @Observable
public final class ReferenceTitleStore {
    /// What a pill shows for one record. Every part is nil for a record the server no longer has.
    public struct Title: Hashable, Sendable {
        public let title: String?
        public let emoji: String?
        public let qualifier: String?
        public let fact: String?
    }

    private struct Key: Hashable {
        let entity: EntityKey
        let id: String
    }

    /// The app's one store. Text built outside a view (a list row's fact, an allocation label)
    /// has no environment to reach a store through, so pills and text share this one.
    public static let shared = ReferenceTitleStore()

    private static let chunkSize = 100

    private var titles: [Key: Title] = [:]
    @ObservationIgnored private var asked: Set<Key> = []
    @ObservationIgnored private var waiting: [EntityKey: Set<String>] = [:]
    @ObservationIgnored private var flush: Task<Void, Never>?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var client: CubbyClient?

    public init() {}

    /// The resolved title, or nil until `request` has answered.
    public func title(for entity: EntityKey, id: String) -> Title? {
        titles[Key(entity: entity, id: id)]
    }

    /// The record's name when it is known. An unknown one is queued and reads nil for now, so
    /// text that falls back to a placeholder names itself on the next pass. Reading this in a
    /// view body is safe: queuing touches nothing a view observes.
    public func name(for entity: EntityKey, id: String) -> String? {
        if let found = title(for: entity, id: id) { return found.title }
        request(entity, id: id)
        return nil
    }

    /// Queues one record's title. Repeat calls and entities without a kernel read do nothing.
    public func request(_ entity: EntityKey, id: String) {
        let key = Key(entity: entity, id: id)
        guard let client, entity.nativeReadKind == .kernel, !id.isEmpty, asked.insert(key).inserted
        else { return }
        waiting[entity, default: []].insert(id)
        guard flush == nil else { return }
        flush = Task { [weak self] in
            // Long enough for a screen's pills to join the batch, short enough to read as instant.
            try? await Task.sleep(for: .milliseconds(15))
            guard !Task.isCancelled else { return }
            await self?.drain(client: client)
        }
    }

    /// Reads through `client` from now on, forgetting what another host or member answered.
    public func bind(_ client: CubbyClient) {
        reset()
        self.client = client
    }

    private func reset() {
        generation += 1
        flush?.cancel()
        flush = nil
        titles = [:]
        asked = []
        waiting = [:]
    }

    private func drain(client: CubbyClient) async {
        let batch = waiting
        let generation = generation
        waiting = [:]
        flush = nil
        await withTaskGroup(of: (EntityKey, [String], [EntityRow]?).self) { group in
            for (entity, ids) in batch {
                let descriptor = EntityCatalog[entity]
                let ordered = ids.sorted()
                for start in stride(from: 0, to: ordered.count, by: Self.chunkSize) {
                    let chunk = Array(ordered[start..<min(start + Self.chunkSize, ordered.count)])
                    group.addTask {
                        let rows = try? await client.rows(
                            descriptor, ids: chunk, fields: descriptor.referenceTitleFields)
                        return (entity, chunk, rows)
                    }
                }
            }
            for await (entity, ids, rows) in group where generation == self.generation {
                guard let rows else {
                    // A failed read is retried the next time one of its pills appears.
                    for id in ids { asked.remove(Key(entity: entity, id: id)) }
                    continue
                }
                let descriptor = EntityCatalog[entity]
                let found = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                for id in ids {
                    titles[Key(entity: entity, id: id)] =
                        found[id].map(descriptor.referenceTitle(in:))
                        ?? Title(title: nil, emoji: nil, qualifier: nil, fact: nil)
                }
            }
        }
    }
}

extension EntityDescriptor {
    /// The fields a pill reads, so its title read carries nothing else.
    var referenceTitleFields: [String] {
        [titleField, recordEmojiField, recordQualifierField, recordFact?.field].compactMap { $0 }
    }

    func referenceTitle(in row: EntityRow) -> ReferenceTitleStore.Title {
        ReferenceTitleStore.Title(
            title: row.title == row.id ? nil : row.title, emoji: recordEmoji(in: row),
            qualifier: recordQualifier(in: row), fact: recordFactText(in: row))
    }

    /// The declared qualifier's value (an order's vendor), when the row carries it.
    public func recordQualifier(in row: EntityRow) -> String? {
        guard let field = recordQualifierField, let value = row.raw.recordValue(field) else { return nil }
        let text = value.stringValue ?? value["name"]?.stringValue
        return text?.isEmpty == false ? text : nil
    }

    /// The declared pill fact as text: money, or the day a date, range or instant falls on.
    public func recordFactText(in row: EntityRow) -> String? {
        guard let fact = recordFact, let value = row.raw.recordValue(fact.field) else { return nil }
        switch fact.format {
        case .currency:
            return value.doubleValue.map(ValueFormat.currency)
        case .date, .timestamp:
            // A date range is told by the day it starts.
            guard let text = value.stringValue ?? value["start"]?.stringValue else { return nil }
            return DatePresentation.absolute(of: text, compact: true)
        }
    }
}
