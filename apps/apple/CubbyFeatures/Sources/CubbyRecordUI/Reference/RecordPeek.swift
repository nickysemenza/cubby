import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The preview of a referenced record: how it relates to what is on screen, then its cover, name,
/// state, declared summary facts and data quality. It reads the one row lazily when shown, and
/// draws what the reference already carries until then.
struct RecordPeek: View {
    let ref: RecordReference
    @Environment(AppModel.self) private var appModel
    @State private var row: EntityRow?
    @State private var failed = false

    private var descriptor: EntityDescriptor { EntityCatalog[ref.entity] }

    var body: some View {
        RecordPeekContent(ref: ref, row: row, failed: failed)
            .task(id: ref) { await load() }
    }

    private func load() async {
        guard ref.entity.nativeReadKind != .unavailable else {
            failed = true
            return
        }
        do {
            row = try await appModel.client.row(descriptor, id: ref.targetID)
            if row == nil { failed = true }
        } catch {
            failed = true
        }
    }
}

/// The preview as rendered from the reference and the current result of its lazy read.
package struct RecordPeekContent: View {
    let ref: RecordReference
    let row: EntityRow?
    let failed: Bool

    package init(ref: RecordReference, row: EntityRow?, failed: Bool) {
        self.ref = ref
        self.row = row
        self.failed = failed
    }

    private var descriptor: EntityDescriptor { EntityCatalog[ref.entity] }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if let relation { relation }
            identity
            if let row { facts(row) }
        }
        .padding(CubbyTokens.Space.md)
        .frame(minWidth: 280, idealWidth: 320, alignment: .topLeading)
    }

    /// "Vendor · $9.36": the link's own meaning comes before anything about the record itself.
    private var relation: Text? {
        let parts = [ref.relationship, ref.fact, ref.shownQualifier].compactMap { $0 }
            .filter { !$0.isEmpty }
        guard !parts.isEmpty else { return nil }
        return Text(parts.joined(separator: " · "))
            .font(.caption.weight(.medium).monospacedDigit())
            .foregroundStyle(CubbyTokens.graphiteSecondary)
    }

    private struct PeekFact: Identifiable {
        let id: String
        let label: String
        let value: String
    }

    /// The record's leading field figures and first reference facts, in declared order.
    private func summary(_ row: EntityRow) -> [PeekFact] {
        var facts: [PeekFact] = []
        var seen = Set<String>()
        func append(_ field: FieldDescriptor, label: String? = nil) {
            guard seen.insert(field.key).inserted,
                field.displayApplicabilityRefusal(in: row.raw) == nil,
                let value = EntityFieldValue.text(in: row.raw, field: field, surface: "detail")
            else { return }
            facts.append(PeekFact(id: field.key, label: label ?? field.label, value: value))
        }
        for section in descriptor.presentation.page.sections {
            switch section.body {
            case .figures(let figures):
                for figure in figures {
                    if case .fields(let keys) = figure.kind, keys.count == 1,
                        let field = descriptor.field(keys[0])
                    {
                        append(field, label: figure.title)
                    }
                }
            case .facts(let keys) where section.weight == .reference && !section.folded:
                for key in keys {
                    if let field = descriptor.field(key) { append(field) }
                    if facts.count >= 4 { return Array(facts.prefix(4)) }
                }
            default:
                break
            }
            if facts.count >= 4 { break }
        }
        return Array(facts.prefix(4))
    }

    @ViewBuilder private func facts(_ row: EntityRow) -> some View {
        let summary = summary(row)
        let quality = QualityScore(row: row.raw)
        if !summary.isEmpty || quality != nil {
            Rectangle().fill(CubbyTokens.hairline).frame(height: CubbyTokens.hairlineWidth)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                ForEach(summary) { fact in
                    LabeledContent(fact.label) {
                        Text(fact.value).monospacedDigit().foregroundStyle(CubbyTokens.foreground)
                            .multilineTextAlignment(.trailing)
                    }
                }
                if let quality {
                    LabeledContent("Quality") {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            if !quality.segments.isEmpty {
                                SegmentedScoreBar(segments: quality.segments, label: "Quality checks")
                                    .frame(width: 64)
                            }
                            Text(
                                [quality.figure, quality.statusLabel].compactMap { $0 }.joined(
                                    separator: " · ")
                            )
                            .monospacedDigit().foregroundStyle(CubbyTokens.foreground)
                        }
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(quality.spoken)
                }
            }
            .font(.caption)
        }
    }

    private var identity: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
            MediaCover(
                url: row?.imageURL ?? ref.imageURL, size: 72,
                symbol: row.map(descriptor.recordSymbol(in:)) ?? entitySymbol(for: ref.entity),
                emoji: row.flatMap(descriptor.recordEmoji(in:)) ?? ref.emoji, contentMode: .fill)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(title).font(.cubbyTitle).lineLimit(3)
                if let subtitle = row?.subtitle, !subtitle.isEmpty {
                    Text(subtitle).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                }
                HStack(spacing: CubbyTokens.Space.xs) {
                    DomainMark(ref.entity, style: .symbol, size: 11, hued: true)
                    Text(descriptor.singular)
                }
                .font(.caption).foregroundStyle(.secondary)
                if let state = row.flatMap({ descriptor.recordState(in: $0.raw) }) {
                    StatusPill(state: state)
                }
                if row == nil && !failed { LoadingIndicator(label: "Loading") }
                if failed {
                    Text("Couldn’t load more about this record.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var title: String {
        guard let row, row.title != row.id, !row.title.isEmpty else { return ref.label }
        return row.title
    }
}
