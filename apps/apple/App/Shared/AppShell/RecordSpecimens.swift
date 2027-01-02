import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import CubbyKit
import CubbyRecordUI
import Foundation
import SwiftUI

enum RecordSpecimens {
    static let entries =
        references + ScheduleSpecimens.entries + RecordDetailSpecimens.entries + ToolSpecimens.entries

    private static let references: [DesignSystemCatalogEntry] = [
        .rendered(
            "recordMark", layer: .entityChrome,
            title: "EntityIdentityMark",
            files: ["CubbyRecordUI/Reference/EntityIdentityMark.swift"],
            summary: "Leading emoji, cover image, entity corner badge, and fallback entity glyph."
        ) { RecordMarkSpecimen(config: $0) },
        .rendered(
            "recordPeek", layer: .entityChrome,
            title: "RecordPeek",
            files: ["CubbyRecordUI/Reference/RecordPeek.swift"],
            summary: "Record preview with loaded facts, loading, and unavailable states."
        ) { RecordPeekSpecimen(config: $0) },
        .rendered(
            "recordReferenceLink", layer: .entityChrome,
            title: "RecordReferenceLink",
            files: ["CubbyRecordUI/Reference/RecordReferenceLink.swift"],
            summary: "Inline, chip, and field references for live, current, deleted, and merged records."
        ) { RecordReferenceLinkSpecimen(config: $0) },
    ]
}

private struct RecordMarkSpecimen: View {
    let config: KitchenSinkConfig

    // A synthetic 32 × 32 cover carried inline so the thumbnail loader stays offline.
    private static let coverURL = URL(
        string: "data:image/png;base64,"
            + "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAN0lEQVR4nGNwyg+iKWIYtWDUAppaUBJuQCQ"
            + "atWAIWvD+/Cwy0KgFoxaMWjBqwagFNEOjFowACwCia1nIpoRJzQAAAABJRU5ErkJggg=="
    )

    var body: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            sample(
                "Emoji",
                ref: RecordReference(entity: .recipe, id: "RCP-8K3M", title: "Pea soup", emoji: "🥣")
            )
            sample(
                "Cover",
                ref: RecordReference(
                    entity: .product, id: "PRD-7M4P", title: "Loose-leaf tea", imageURL: Self.coverURL)
            )
            sample(
                "Cover + badge",
                ref: RecordReference(
                    entity: .purchase, id: "PUR-7M4P", title: "Corner market", imageURL: Self.coverURL),
                entityBadge: true
            )
            sample(
                "Emoji + badge",
                ref: RecordReference(entity: .project, id: "PRJ-4K2M", title: "Pantry", emoji: "🏠"),
                entityBadge: true
            )
            sample(
                "Person + badge",
                ref: RecordReference(entity: .ledgerParty, id: "LPY-2D9F", title: "Alex Morgan"),
                entityBadge: true
            )
            sample(
                "Entity glyph",
                ref: RecordReference(entity: .task, id: "TSK-3K8P", title: "Sand the bench"),
                entityBadge: true
            )
        }
    }

    private func sample(
        _ label: String, ref: RecordReference, entityBadge: Bool = false
    ) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            EntityIdentityMark(ref: ref, size: config.pick(16, 28), entityBadge: entityBadge)
            Text(label)
        }
    }
}

private struct RecordPeekSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        let ref = RecordReference(
            entity: .task,
            id: "TSK-3K8P",
            title: config.pick(
                "Sand the potting bench",
                "Sand and seal the outdoor potting bench before installing the new seed trays"
            ),
            fact: "45 min",
            relationship: "Next task"
        )
        let row = EntityRow(
            id: ref.id,
            title: ref.label,
            subtitle: "Garden workshop",
            imageURL: nil,
            raw: .object([
                "status": .string("in_progress"),
                "due": .object(["start": .string("2027-04-17"), "end": .null]),
                "dataQuality": .object([
                    "score": .number(75),
                    "passed": .number(3),
                    "missing": .number(1),
                    "status": .string("needs_data"),
                ]),
            ])
        )

        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            RecordPeekContent(ref: ref, state: .loaded(row))
            Divider()
            RecordPeekContent(ref: ref, state: .loading)
            Divider()
            RecordPeekContent(ref: ref, state: .deleted)
            Divider()
            RecordPeekContent(
                ref: ref,
                state: .failed(KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase)),
                onRetry: {}
            )
        }
    }
}

private struct RecordReferenceLinkSpecimen: View {
    let config: KitchenSinkConfig
    @State private var openedTitle: String?

    var body: some View {
        let recipe = RecordReference(
            entity: .recipe, id: "RCP-8K3M", title: "Pea soup", emoji: "🥣")
        let product = RecordReference(
            entity: .product,
            id: "PRD-7M4P",
            title: config.pick("Loose-leaf tea", "Spring harvest jasmine green tea in a refillable tin"),
            qualifier: "Sample Tea Co.",
            emoji: "🍵",
            fact: "80 g"
        )
        let current = RecordReference(
            entity: .recipe, id: recipe.id, title: recipe.title, emoji: recipe.emoji, state: .current)
        let deleted = RecordReference(
            entity: .product, id: "PRD-2C6R", title: "Sample tea sachets", state: .deleted)
        let merged = RecordReference(
            entity: .product, id: "PRD-6P4K", title: "Jasmine tea", emoji: product.emoji,
            state: .merged(survivor: product.id)
        )

        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            sample("Inline") { link(recipe) }
            sample("Live chip") { link(product, style: .chip) }
            sample("Field") { link(product, style: .field) }
            sample("Current") { link(current, style: .chip) }
            sample("Deleted") { link(deleted, style: .chip) }
            sample("Merged") { link(merged, style: .chip, destination: product.label) }

            if let openedTitle {
                Text("Opened in specimen: \(openedTitle)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func sample<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
            content()
        }
    }

    private func link(
        _ ref: RecordReference, style: RecordReferenceLink.Style = .inline, destination: String? = nil
    ) -> some View {
        RecordReferenceLink(ref: ref, style: style, hasMenu: false) {
            openedTitle = destination ?? ref.label
        }
    }
}
