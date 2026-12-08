import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The long-press preview of a referenced record: its cover or mark, its name, and its kind. It
/// reads the one row lazily when shown, and draws what the reference already carries until then.
struct RecordPeek: View {
    let ref: RecordReference
    @Environment(AppModel.self) private var appModel
    @State private var row: EntityRow?
    @State private var failed = false

    private var descriptor: EntityDescriptor { EntityCatalog[ref.entity] }

    var body: some View {
        HStack(alignment: .top, spacing: FieldGuideTokens.Space.md) {
            Thumb(
                url: row?.imageURL ?? ref.imageURL, size: 72,
                symbol: row.map(descriptor.recordSymbol(in:)) ?? entitySymbol(for: ref.entity),
                emoji: row.flatMap(descriptor.recordEmoji(in:)) ?? ref.emoji, contentMode: .fill)
            VStack(alignment: .leading, spacing: FieldGuideTokens.Space.xs) {
                Text(title).font(.fieldGuideTitle).lineLimit(3)
                if let subtitle = row?.subtitle, !subtitle.isEmpty {
                    Text(subtitle).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                }
                HStack(spacing: FieldGuideTokens.Space.xs) {
                    DomainMark(ref.entity, style: .symbol, size: 11, hued: true)
                    Text(descriptor.singular)
                }
                .font(.caption).foregroundStyle(.secondary)
                if row == nil && !failed { LoadingIndicator(label: "Loading") }
            }
        }
        .padding(FieldGuideTokens.Space.md)
        .frame(minWidth: 280, idealWidth: 320, alignment: .topLeading)
        .task(id: ref) { await load() }
    }

    private var title: String {
        guard let row, row.title != row.id, !row.title.isEmpty else { return ref.label }
        return row.title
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
