import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

package extension ListPresentationChoice {
    var symbol: CubbyIcon {
        switch self {
        case .list: .list
        case .cards: .grid
        case .compact: .contactSheet
        }
    }
}

/// A manifest-backed card grid. The same rows that drive List drive both card densities, so
/// filters, searches, paging, refreshes, and server-resolved display images stay in one pipeline.
package struct EntityShelfView: View {
    package let descriptor: EntityDescriptor
    package let rows: [EntityRow]
    package var density: ListPresentationChoice
    package var section: AppSection
    package var usesColumn: Bool
    /// The list's Group by sections; each gets a header pinned while its cards scroll.
    package var sections: [EntityListSection]? = nil
    private let sectionIcon: ((EntityListSection) -> CubbyIcon?)?
    /// A section header's disclosure, "Filter to this" and "Hide"; none when absent.
    package var sectionActions: ((EntityListSection) -> EntityListSectionHeader.Actions)? = nil
    /// Optional row context menu (e.g. `EntityRowContextMenu` for declared list actions).
    package var rowContextMenu: ((EntityRow) -> AnyView)? = nil

    @Environment(AppModel.self) private var appModel
    @State private var openedRecord: RecordSelection?

    package init(
        descriptor: EntityDescriptor,
        rows: [EntityRow],
        density: ListPresentationChoice = .cards,
        section: AppSection = .browse,
        usesColumn: Bool = true,
        sections: [EntityListSection]? = nil,
        sectionIcon: ((EntityListSection) -> CubbyIcon?)? = nil,
        sectionActions: ((EntityListSection) -> EntityListSectionHeader.Actions)? = nil,
        rowContextMenu: ((EntityRow) -> AnyView)? = nil
    ) {
        self.descriptor = descriptor
        self.rows = rows
        self.density = density
        self.section = section
        self.usesColumn = usesColumn
        self.sections = sections
        self.sectionIcon = sectionIcon
        self.sectionActions = sectionActions
        self.rowContextMenu = rowContextMenu
    }

    private var columns: [GridItem] {
        [
            GridItem(
                .adaptive(minimum: minimumWidth, maximum: maximumWidth),
                spacing: gridSpacing,
                alignment: .top)
        ]
    }

    private var minimumWidth: CGFloat {
        density == .compact ? 96 : 160
    }

    private var maximumWidth: CGFloat {
        density == .compact ? 140 : 240
    }

    private var gridSpacing: CGFloat {
        density == .compact ? CubbyTokens.Space.sm : CubbyTokens.Space.md
    }

    package var body: some View {
        grid
            .navigationDestination(item: $openedRecord) { record in
                RouteDestinationView(route: .entityDetail(record.key, id: record.id))
            }
    }

    private var grid: some View {
        LazyVGrid(
            columns: columns, alignment: .leading, spacing: gridSpacing,
            pinnedViews: sections == nil ? [] : [.sectionHeaders]
        ) {
            if let sections {
                ForEach(sections) { section in
                    let actions = sectionActions?(section) ?? .init()
                    Section {
                        if !section.isParentGroup, !actions.collapsed { cards(section.rows) }
                    } header: {
                        EntityListSectionHeader(
                            section: section, entity: descriptor.key, icon: sectionIcon?(section),
                            actions: actions)
                    }
                }
            } else {
                cards(rows)
            }
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
    }

    private func cards(_ rows: [EntityRow]) -> some View {
        ForEach(rows) { row in
            destination(for: row)
                .contextMenu {
                    if let rowContextMenu {
                        rowContextMenu(row)
                    } else {
                        Button("Copy link", systemImage: CubbyIcon.link.systemName) {
                            Clipboard.copy(
                                appModel.webHandoff.url(.record(key: descriptor.key, id: row.id))
                                    .absoluteString)
                        }
                        Button("Copy shortcode", systemImage: CubbyIcon.copy.systemName) {
                            Clipboard.copy(row.id)
                        }
                        ShareLink(item: appModel.webHandoff.url(.record(key: descriptor.key, id: row.id)))
                    }
                }
                .accessibilityIdentifier(accessibilityIdentifier(for: row))
        }
    }

    @ViewBuilder
    private func destination(for row: EntityRow) -> some View {
        let facts = subtitleFacts(for: row)
        let card = ShelfCard(
            title: row.title,
            subtitle: subtitle(from: facts, row: row),
            subtitlePieces: facts.contains { $0.dateValue != nil } ? facts : nil,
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
    package func subtitleFacts(for row: EntityRow) -> [EntityRowPresentation.Fact] {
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
struct ShelfCard: View {
    let title: String
    let subtitle: String?
    var subtitlePieces: [EntityRowPresentation.Fact]? = nil
    let identifier: String
    let imageURL: URL?
    let symbol: CubbyIcon
    var emoji: String? = nil
    let density: ListPresentationChoice
    var selected = false

    var body: some View {
        VStack(alignment: .leading, spacing: density == .compact ? 4 : CubbyTokens.Space.sm) {
            GeometryReader { geometry in
                MediaCover(
                    url: imageURL,
                    size: min(geometry.size.width, geometry.size.height),
                    symbol: symbol, emoji: emoji)
            }
            .aspectRatio(1, contentMode: .fit)

            Text(title)
                .font(density == .compact ? .caption.weight(.semibold) : .body.weight(.semibold))
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(2)
                .multilineTextAlignment(.leading)

            if let subtitlePieces {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
            } else if let subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .padding(density == .compact ? 6 : CubbyTokens.Space.sm)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .fill(CubbyTokens.surface)
        )
        .overlay {
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .strokeBorder(
                    selected ? CubbyTokens.interaction : CubbyTokens.hairline,
                    lineWidth: selected ? 2 : CubbyTokens.hairlineWidth)
        }
        .contentShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var accessibilityLabel: String {
        let spokenSubtitle =
            subtitlePieces?.map { piece in
                let value = piece.dateValue.flatMap { DatePresentation.value($0)?.text } ?? piece.value
                return piece.label.map { "\($0): \(value)" } ?? value
            }.joined(separator: ", ") ?? subtitle
        let primaryTitle = title.isEmpty ? identifier : title
        return [primaryTitle, spokenSubtitle]
            .compactMap { value in
                guard let value, !value.isEmpty else { return nil }
                return value
            }
            .joined(separator: ", ")
    }
}
