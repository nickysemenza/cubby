import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The current state of a record preview's lazy read, distinct from what the reference itself
/// already carries (its title, mark, cover, and relationship).
package enum RecordPeekState {
    case loading
    case loaded(EntityRow)
    case deleted
    case failed(ErrorDiagnostic, isRetrying: Bool = false)
}

/// The preview of a referenced record: how it relates to what is on screen, then its cover, name,
/// state, declared summary facts and data quality. It reads the one row lazily when shown, and
/// draws what the reference already carries until then. Set `interactive: true` in hosts that
/// accept taps (macOS popovers); iOS context-menu previews are non-interactive.
struct RecordPeek: View {
    let ref: RecordReference
    var interactive = false
    @Environment(AppModel.self) private var appModel
    @State private var state: RecordPeekState = .loading

    private var descriptor: EntityDescriptor { EntityCatalog[ref.entity] }

    var body: some View {
        RecordPeekContent(
            ref: ref,
            state: state,
            onRetry: interactive ? { await retry() } : nil
        )
        .task(id: ref) { await load() }
    }

    private func load() async {
        if ref.state == .deleted {
            state = .deleted
            return
        }
        guard ref.entity.nativeReadKind != .unavailable else {
            state = .failed(.from(message: "Preview isn't available for \(descriptor.singular)."))
            return
        }
        do {
            if let fetched = try await appModel.client.row(descriptor, id: ref.targetID) {
                state = .loaded(fetched)
            } else {
                state = .deleted
            }
        } catch {
            guard !Task.isCancelled else { return }
            state = .failed(ErrorDiagnostic(error: error))
        }
    }

    private func retry() async {
        if case .failed(let diagnostic, _) = state {
            state = .failed(diagnostic, isRetrying: true)
        } else {
            state = .loading
        }
        await load()
    }
}

/// The preview as rendered from the reference and the current result of its lazy read.
package struct RecordPeekContent: View {
    let ref: RecordReference
    let state: RecordPeekState
    let onRetry: (@MainActor () async -> Void)?

    package init(
        ref: RecordReference,
        state: RecordPeekState,
        onRetry: (@MainActor () async -> Void)? = nil
    ) {
        self.ref = ref
        self.state = state
        self.onRetry = onRetry
    }

    private var descriptor: EntityDescriptor { EntityCatalog[ref.entity] }

    private var row: EntityRow? {
        if case .loaded(let row) = state { return row }
        return nil
    }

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
                if let state = row.flatMap({ descriptor.recordState(for: $0) }) {
                    StatusPill(state: state)
                }
                statusView
            }
        }
    }

    @ViewBuilder private var statusView: some View {
        switch state {
        case .loading:
            LoadingIndicator()
        case .loaded:
            EmptyView()
        case .deleted:
            Text(SharedCopy.RecordPreview.deleted(label: descriptor.singular))
                .font(.caption)
                .italic()
                .foregroundStyle(.secondary)
        case .failed(let diagnostic, let isRetrying):
            if let onRetry {
                InlineLoadFailure(
                    title: descriptor.singular.lowercased(),
                    diagnostic: diagnostic,
                    isRetrying: isRetrying,
                    retry: onRetry
                )
            } else {
                Label {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(SharedCopy.Failure.couldNotLoad(title: descriptor.singular.lowercased()))
                            .font(.caption.weight(.medium))
                        Text(diagnostic.summary)
                            .font(.caption)
                    }
                } icon: {
                    Image(.warning)
                }
                .foregroundStyle(CubbyTokens.warningInk)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var title: String {
        guard let row, row.title != row.id, !row.title.isEmpty else { return ref.label }
        return row.title
    }
}
