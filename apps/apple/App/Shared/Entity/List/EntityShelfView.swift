import CubbyKit
import SwiftUI

extension ListPresentationChoice {
    var symbol: String {
        switch self {
        case .list: "list.bullet"
        case .cards: "square.grid.2x2"
        case .compact: "square.grid.3x3"
        }
    }
}

/// A manifest-backed card grid. The same rows that drive List drive both card densities, so
/// filters, searches, paging, refreshes, and server-resolved display images stay in one pipeline.
struct EntityShelfView: View {
    let descriptor: EntityDescriptor
    let rows: [EntityRow]
    var density: ListPresentationChoice = .cards
    var section: AppSection = .browse
    var usesColumn = true
    var subtitleOverride: ((EntityRow) -> String?)? = nil
    /// The list's Group by sections; each gets a header pinned while its cards scroll.
    var sections: [EntityListSection]? = nil
    /// A section header's disclosure, "Filter to this" and "Hide"; none when absent.
    var sectionActions: ((EntityListSection) -> EntityListSectionHeader.Actions)? = nil

    @Environment(AppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var openedRecord: RecordSelection?

    private var columns: [GridItem] {
        [
            GridItem(
                .adaptive(minimum: minimumWidth, maximum: maximumWidth),
                spacing: gridSpacing,
                alignment: .top)
        ]
    }

    private var minimumWidth: CGFloat {
        if dynamicTypeSize.isAccessibilitySize {
            return density == .compact ? 144 : 200
        }
        return density == .compact ? 96 : 160
    }

    private var maximumWidth: CGFloat {
        if dynamicTypeSize.isAccessibilitySize {
            return density == .compact ? 220 : 280
        }
        return density == .compact ? 140 : 240
    }

    private var gridSpacing: CGFloat {
        density == .compact ? FieldGuideTokens.Space.sm : FieldGuideTokens.Space.md
    }

    var body: some View {
        grid
            .navigationDestination(item: $openedRecord) { record in
                RouteDestinationView(route: .entityDetail(record.key, id: record.id))
            }
    }

    @ViewBuilder private var grid: some View {
        if let sections {
            LazyVGrid(
                columns: columns, alignment: .leading, spacing: gridSpacing,
                pinnedViews: [.sectionHeaders]
            ) {
                ForEach(sections) { section in
                    let actions = sectionActions?(section) ?? .init()
                    Section {
                        if !actions.collapsed { cards(section.rows) }
                    } header: {
                        EntityListSectionHeader(section: section, entity: descriptor.key, actions: actions)
                    }
                }
            }
            .padding(.horizontal, FieldGuideTokens.Space.md)
            .padding(.vertical, FieldGuideTokens.Space.sm)
        } else {
            LazyVGrid(columns: columns, alignment: .leading, spacing: gridSpacing) {
                cards(rows)
            }
            .padding(.horizontal, FieldGuideTokens.Space.md)
            .padding(.vertical, FieldGuideTokens.Space.sm)
        }
    }

    private func cards(_ rows: [EntityRow]) -> some View {
        ForEach(rows) { row in
            destination(for: row)
                .contextMenu {
                    Button("Copy link", systemImage: "link") {
                        Clipboard.copy(
                            appModel.webHandoff.url(.record(key: descriptor.key, id: row.id)).absoluteString)
                    }
                    Button("Copy shortcode", systemImage: "number") { Clipboard.copy(row.id) }
                    ShareLink(item: appModel.webHandoff.url(.record(key: descriptor.key, id: row.id)))
                }
                .accessibilityIdentifier(accessibilityIdentifier(for: row))
        }
    }

    @ViewBuilder
    private func destination(for row: EntityRow) -> some View {
        let override = subtitleOverride?(row)
        let facts = override == nil ? subtitleFacts(for: row) : []
        let card = EntityCard(
            title: row.title,
            subtitle: override ?? subtitle(from: facts, row: row),
            subtitlePieces: subtitleOverride == nil && facts.contains { $0.dateValue != nil } ? facts : nil,
            identifier: row.id,
            imageURL: row.imageURL,
            symbol: descriptor.recordSymbol(in: row),
            emoji: descriptor.recordEmoji(in: row),
            density: density,
            selected: isSelected(row)
        )

        Button {
            if section == .search { RecentEntities.record(row.id) }
            appModel.navigator.open(
                RecordSelection(key: descriptor.key, id: row.id),
                from: usesColumn
                    ? .column(section, compactDestination: $openedRecord) : .stack($openedRecord))
        } label: {
            card
        }
        .buttonStyle(.plain)
    }

    private func isSelected(_ row: EntityRow) -> Bool {
        #if os(macOS)
            usesColumn
                && appModel.navigator.selectedRecords[section]
                    == RecordSelection(key: descriptor.key, id: row.id)
        #else
            false
        #endif
    }

    private func accessibilityIdentifier(for row: EntityRow) -> String {
        if section == .search { return "search.result.\(row.id)" }
        return "browse.\(descriptor.key.rawValue).\(density.rawValue).\(row.id)"
    }

    /// The declared subtitle fields with a value, read once per card for both the pieces and
    /// the joined string.
    func subtitleFacts(for row: EntityRow) -> [EntityRowPresentation.Fact] {
        descriptor.presentation.shelfSubtitle.compactMap { key -> EntityRowPresentation.Fact? in
            guard let fact = EntityRowPresentation.fact(key, descriptor: descriptor, row: row) else {
                return nil
            }
            return EntityRowPresentation.Fact(
                id: fact.id, label: fact.dateValue == nil ? nil : fact.label, segments: fact.segments,
                isDate: fact.isDate, dateValue: fact.dateValue)
        }
    }

    private func subtitle(from facts: [EntityRowPresentation.Fact], row: EntityRow) -> String? {
        facts.isEmpty ? row.subtitle : facts.map(\.value).joined(separator: " · ")
    }
}

/// The visual card is deliberately data-only so Browse and global Search can share identical
/// geometry and accessibility behavior without coupling their different navigation records.
struct EntityCard: View {
    let title: String
    let subtitle: String?
    var subtitlePieces: [EntityRowPresentation.Fact]? = nil
    let identifier: String
    let imageURL: URL?
    let symbol: String
    var emoji: String? = nil
    let density: ListPresentationChoice
    var selected = false
    var loadingDetails = false
    var failedDetails = false

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(alignment: .leading, spacing: density == .compact ? 4 : FieldGuideTokens.Space.sm) {
            GeometryReader { geometry in
                Thumb(
                    url: imageURL,
                    size: min(geometry.size.width, geometry.size.height),
                    symbol: symbol, emoji: emoji)
            }
            .aspectRatio(1, contentMode: .fit)

            Text(title)
                .font(density == .compact ? .caption.weight(.semibold) : .body.weight(.semibold))
                .foregroundStyle(FieldGuideTokens.graphite)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                .multilineTextAlignment(.leading)

            if let subtitlePieces {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(subtitlePieces) { piece in
                        if let date = piece.dateValue {
                            if let label = piece.label { Text("\(label):") }
                            DateDisplay(date)
                        } else {
                            Text(piece.value)
                        }
                    }
                }
                .font(.caption)
                .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
            } else if let subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
            }
            if loadingDetails || failedDetails {
                Text(loadingDetails ? "Loading details…" : "Some details unavailable")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .padding(density == .compact ? 6 : FieldGuideTokens.Space.sm)
        .background(
            RoundedRectangle(cornerRadius: FieldGuideTokens.radiusPanel)
                .fill(FieldGuideTokens.surface)
        )
        .overlay {
            RoundedRectangle(cornerRadius: FieldGuideTokens.radiusPanel)
                .strokeBorder(
                    selected ? FieldGuideTokens.interaction : FieldGuideTokens.hairline,
                    lineWidth: selected ? 2 : FieldGuideTokens.hairlineWidth)
        }
        .contentShape(RoundedRectangle(cornerRadius: FieldGuideTokens.radiusPanel))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var accessibilityLabel: String {
        let spokenSubtitle =
            subtitlePieces?.map { piece in
                piece.label.map { "\($0): \(piece.value)" } ?? piece.value
            }.joined(separator: ", ") ?? subtitle
        return [
            title, spokenSubtitle, identifier, loadingDetails ? "Loading details" : nil,
            failedDetails ? "Some details unavailable" : nil,
        ]
        .compactMap { value in
            guard let value, !value.isEmpty else { return nil }
            return value
        }
        .joined(separator: ", ")
    }
}

#Preview("Cards", traits: .modifier(SignedInPreview())) {
    NavigationStack {
        ScrollView {
            EntityShelfView(
                descriptor: EntityCatalog[.product], rows: EntityScreenFixture.product.listPage.items,
                density: .cards)
        }
        .fieldGuideScreen()
        .navigationTitle("Products")
    }
}

#Preview("Run identity icons", traits: .modifier(SignedInPreview())) {
    let descriptor = EntityCatalog[.run]
    let rows = ["vendor", "purchase", "product", "inventory", "image", "run"].enumerated().compactMap {
        index, entity in
        descriptor.row(from: [
            "id": .string("RUN-PREVIEW\(index)"),
            "displayName": .string("Sample \(entity) work"),
            "iconEntity": .string(entity),
            "purpose": "background", "status": "completed",
        ])
    }
    NavigationStack {
        ScrollView {
            EntityShelfView(descriptor: descriptor, rows: rows, density: .cards)
        }
        .fieldGuideScreen()
        .navigationTitle("Runs")
    }
    .frame(width: 900, height: 650)
}

#Preview("Compact · accessibility", traits: .modifier(SignedInPreview())) {
    NavigationStack {
        ScrollView {
            EntityShelfView(
                descriptor: EntityCatalog[.product], rows: EntityScreenFixture.product.listPage.items,
                density: .compact)
        }
        .fieldGuideScreen()
        .navigationTitle("Products")
    }
    .environment(\.dynamicTypeSize, .accessibility3)
}
