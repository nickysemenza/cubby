import CubbyAppCore
import CubbyCooking
import CubbyDesignSystem
import CubbyFinance
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The Summary lens: one curated sheet on the canvas that answers the human question a record
/// exists for, then hands back to the Full Record through the section menu. It dispatches on
/// the manifest's `detailSummaryLayout`: Recipe, Project and Meal have their own native views;
/// every other entity composes the shared Summary block kit from its declared fields, photos,
/// notes, dates, summary reports and relation counts. It never owns data the Full Record lacks.
struct EntitySummaryView: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var relationSections: [RelationSectionModel] = []
    var onAction: ((PlacedAction) -> Void)? = nil
    var actionsBusy = false
    /// Opens the Full Record, scrolled to the band or section id when one is given.
    var openFullRecord: (String?) -> Void = { _ in }

    @State private var galleryPhoto: GallerySelection?

    private struct GallerySelection: Identifiable {
        let id: String
        let cutout: Bool
    }

    private var presentation: EntityPresentation { descriptor.presentation }
    private var layout: DetailSummaryLayout { presentation.detailSummaryLayout }

    var body: some View {
        let facts = EntitySummaryFacts(descriptor: descriptor, row: row)
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.sectionGap) {
                SummaryRecordMasthead(descriptor: descriptor, row: row, facts: facts, layout: layout)
                if let onAction {
                    DetailActionBar(
                        entity: descriptor.key,
                        actions: ActionPlacement(entity: descriptor, row: row).actionBar,
                        busy: actionsBusy, perform: onAction)
                }
                layoutBody(facts)
                if descriptor.key == .product {
                    ProductGroupDetailSlot(row: row, inListSection: false)
                        .padding(.top, CubbyTokens.Space.sm)
                }
                if descriptor.key == .productCategory {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        Text("Catalog")
                            .font(.cubbyHeadline)
                            .foregroundStyle(CubbyTokens.foreground)
                            .accessibilityAddTraits(.isHeader)
                        CategoryCatalogView(
                            categoryId: row.id,
                            groupOnly: row.raw.recordValue("groupOnly")?.boolValue ?? false,
                            subtreeProductCount: row.raw.recordValue("productCount")?.doubleValue.map(
                                Int.init)
                        )
                    }
                    .padding(.top, CubbyTokens.Space.sm)
                }
                FullRecordBridgeFooterView(links: bridgeLinks) { openFullRecord($0.id) }
            }
            .padding(CubbyTokens.sheetInset)
            .sunroomSurface(.sheet)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .frame(maxWidth: 780)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .accessibilityIdentifier("detail.\(descriptor.key.rawValue).summary")
        .task(id: RelationSectionsLoadKey(rowID: row.id, sectionIDs: relationSections.map(\.id))) {
            await Self.loadRelationSections(relationSections)
        }
        .photoPreviewPresentation(item: $galleryPhoto) { photo in
            PhotoPreview(photos: facts.gallery, selectedID: photo.id, initialCutout: photo.cutout)
        }
    }

    private struct RelationSectionsLoadKey: Hashable {
        let rowID: String
        let sectionIDs: [String]
    }

    /// Loads every declared relation section in one parallel wave, preserving exact per-section
    /// `totalCount` metadata for both `connectedRows` and `bridgeLinks`.
    static func loadRelationSections(_ sections: [RelationSectionModel]) async {
        guard !sections.isEmpty else { return }
        await withDiscardingTaskGroup { group in
            for section in sections {
                group.addTask {
                    await section.list.loadInitial()
                }
            }
        }
    }

    @ViewBuilder private func layoutBody(_ facts: EntitySummaryFacts) -> some View {
        switch layout {
        case .recipe:
            RecipeSummaryView(row: row)
        case .project:
            ProjectSummaryView(
                descriptor: descriptor, row: row, photos: facts.photos, notes: facts.notes, arc: facts.arc,
                openRelations: { openFullRecord(DetailBandID.relations) }
            ) {
                select($0, cutout: $1)
            }
        case .meal:
            MealSummaryView(row: row)
        case .editorial, .passport, .receipt, .atlas, .fieldNote, .shelf, .dossierBrief:
            GenericSummaryLayout(
                layout: layout, descriptor: descriptor, row: row, facts: facts,
                connected: connectedRows, openFullRecord: openFullRecord
            ) { select($0, cutout: $1) }
        }
    }

    private func select(_ photo: SummaryPhoto, cutout: Bool) {
        galleryPhoto = GallerySelection(id: photo.id, cutout: cutout)
    }

    /// Each loaded, non-empty relation as a counted row (`Recipes 12`), in declared order.
    private var connectedRows: [SummaryConnectionRow] {
        Self.connectedRows(from: relationSections)
    }

    static func connectedRows(from relationSections: [RelationSectionModel]) -> [SummaryConnectionRow] {
        relationSections.compactMap { section in
            guard let total = section.list.meta?.totalCount, total > 0 else { return nil }
            return SummaryConnectionRow(
                id: section.id, label: section.title, count: total, entity: section.target.key)
        }
    }

    /// The counted ways back into the Full Record: its lead, Properties, Relations, Evidence,
    /// Trace and Activity, each opening the Full Record at that band's anchor.
    private var bridgeLinks: [SummaryBridgeLink] {
        Self.bridgeLinks(
            entity: descriptor.key, presentation: presentation, relationSections: relationSections)
    }

    static func bridgeLinks(
        entity: EntityKey? = nil,
        presentation: EntityPresentation,
        relationSections: [RelationSectionModel]
    ) -> [SummaryBridgeLink] {
        let bands = DetailBands(sections: presentation.detailSections) { _ in false }
        var links: [SummaryBridgeLink] = []
        if let lead = bands.lead {
            let count = relationSections.first { $0.id == lead.id }?.list.meta?.totalCount
            links.append(SummaryBridgeLink(id: lead.id, label: lead.title ?? "Overview", count: count))
        }
        if let first = bands.properties.first {
            links.append(SummaryBridgeLink(id: first.id, label: "Properties"))
        }
        let relationIDs = Set(bands.relations.map(\.id))
        let related = relationSections.filter { relationIDs.contains($0.id) }
        if !related.isEmpty {
            let counts = related.compactMap { $0.list.meta?.totalCount }
            links.append(
                SummaryBridgeLink(
                    id: DetailBandID.relations, label: "Relations",
                    count: counts.isEmpty ? nil : counts.reduce(0, +)))
        }
        if !bands.evidence.isEmpty {
            links.append(
                SummaryBridgeLink(id: DetailBandID.evidence, label: "Evidence", count: bands.evidence.count))
        }
        if let entity, RecordTraceModel.isTraced(entity) {
            links.append(SummaryBridgeLink(id: DetailBandID.trace, label: "Trace"))
        }
        if !presentation.activityRelations.isEmpty {
            links.append(SummaryBridgeLink(id: DetailBandID.activity, label: "Activity"))
        }
        return links
    }
}

/// The shared masthead over every Summary: domain and kind, the title (serif for the
/// story-shaped layouts), the declared breadcrumb or subtitle as its dek, state and kind pills,
/// and the declared summary figures as its meta strip where the layout has no figure strip.
private struct SummaryRecordMasthead: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let facts: EntitySummaryFacts
    let layout: DetailSummaryLayout

    private var editorial: Bool {
        switch layout {
        case .editorial, .fieldNote, .shelf, .recipe, .meal, .project: true
        case .passport, .receipt, .atlas, .dossierBrief: false
        }
    }

    /// Layouts that draw the summary figures as a hero strip keep the masthead's meta strip empty.
    private var meta: [SummaryFigure] {
        switch layout {
        case .recipe, .meal, .shelf, .fieldNote: Array(facts.figures.prefix(5))
        default: []
        }
    }

    private var dek: String? {
        if let key = descriptor.presentation.heroBreadcrumb, let field = descriptor.field(key),
            let text = EntityFieldValue.text(in: row.raw, field: field, surface: "detail")
        {
            return text
        }
        return row.subtitle
    }

    var body: some View {
        let path = RecordBreadcrumb(row: row)
        let subtitle = dek.flatMap { text in
            path.links.contains { $0.id == text || $0.title == text } ? nil : text
        }
        let kind = descriptor.recordKind(in: row.raw)
        let state = descriptor.recordState(in: row.raw)
        SummaryMastheadView(
            domain: descriptor.key.domain,
            eyebrow: "\(descriptor.key.domain.title) · \(descriptor.singular)",
            title: row.title, dek: subtitle, meta: meta,
            editorial: editorial
        ) {
            if let kind { StatusPill(kind: kind) }
            if let state { StatusPill(state: state, size: .header) }
        }
        path
    }
}

struct SummaryConnectionRow: Identifiable, Hashable {
    let id: String
    let label: String
    let count: Int
    let entity: EntityKey
}

/// What a record connects to, as aligned counts. Counts of different kinds share no whole, so
/// they are never drawn as parts of one bar.
private struct SummaryConnections: View {
    let title: String
    let rows: [SummaryConnectionRow]
    let open: () -> Void

    var body: some View {
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                CubbySectionHeader(title, style: .editorial)
                VStack(spacing: 0) {
                    ForEach(rows) { row in
                        Button(action: open) {
                            HStack(spacing: CubbyTokens.Space.sm) {
                                DomainMark(row.entity, style: .symbol, size: 11, hued: true)
                                Text(row.label).font(.subheadline)
                                    .foregroundStyle(CubbyTokens.interaction)
                                Spacer(minLength: CubbyTokens.Space.sm)
                                Text(ValueFormat.count(row.count)).font(.cubbyData)
                                    .foregroundStyle(CubbyTokens.foreground)
                            }
                            .frame(minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityElement(children: .combine)
                        .accessibilityHint("Opens Relations")
                        SheetCardDivider(inset: 0)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The seven manifest-driven layouts, each an ordering of the same honest blocks so that a
/// record with sparse data collapses to what it has rather than empty frames.
private struct GenericSummaryLayout: View {
    let layout: DetailSummaryLayout
    let descriptor: EntityDescriptor
    let row: EntityRow
    let facts: EntitySummaryFacts
    let connected: [SummaryConnectionRow]
    let openFullRecord: (String?) -> Void
    let onPhoto: (SummaryPhoto, Bool) -> Void

    private enum Block: Hashable {
        case figures, photos, narrative, facts(String), receipt, arc, connected(String), reports
    }

    private var blocks: [Block] {
        switch layout {
        case .editorial:
            [.figures, .narrative, .photos, .facts("Details"), .reports, .connected("Connected")]
        case .passport: [.photos, .figures, .facts("Spec sheet"), .reports, .connected("Connected")]
        case .receipt: [.figures, .receipt, .reports, .photos, .connected("Connected")]
        case .atlas: [.photos, .connected("What's here"), .figures, .facts("Details"), .reports]
        case .fieldNote: [.photos, .arc, .figures, .narrative, .facts("Field notes")]
        case .shelf: [.photos, .connected("On the shelf"), .narrative, .facts("Details"), .reports]
        case .dossierBrief, .recipe, .project, .meal:
            [.figures, .facts("At a glance"), .reports, .connected("Connected"), .narrative]
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.sectionGap) {
            ForEach(blocks, id: \.self) { block in
                view(for: block)
            }
        }
    }

    @ViewBuilder private func view(for block: Block) -> some View {
        switch block {
        case .figures:
            // The fieldNote and shelf mastheads already carry the figures as their meta strip.
            if let hero = facts.figures.first, layout != .fieldNote, layout != .shelf {
                HeroFigureStripView(hero: hero, secondary: Array(facts.figures.dropFirst().prefix(3)))
            }
        case .photos:
            CompactPhotoGridView(photos: facts.photos, onSelect: onPhoto)
        case .narrative:
            if let notes = facts.notes { NarrativeBlockView(markdown: notes) }
        case .facts(let title):
            if !facts.factLines.isEmpty {
                #if os(iOS)
                    SummaryFactsList(title: title, descriptor: descriptor, row: row, lines: facts.factLines)
                #else
                    ReceiptLedgerView(title: title, lines: facts.factLines, value: receiptValue)
                #endif
            }
        case .receipt:
            ReceiptLedgerView(
                title: "Receipt", lines: facts.factLines + (facts.totalLine.map { [$0] } ?? []),
                stamp: stamp, value: receiptValue)
        case .arc:
            if let arc = facts.arc {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    CubbySectionHeader("Season", style: .editorial)
                    MilestoneArcView(
                        start: arc.start, end: arc.end, milestones: arc.milestones,
                        tint: descriptor.key.domain.color)
                }
            }
        case .connected(let title):
            SummaryConnections(title: title, rows: connected) {
                openFullRecord(DetailBandID.relations)
            }
        case .reports:
            if !facts.reports.isEmpty { reports }
        }
    }

    private func receiptValue(_ line: ReceiptLine) -> some View {
        SummaryFieldValue(descriptor: descriptor, row: row, line: line) {
            ReceiptAmountText(line: line)
        }
    }

    private var reports: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(facts.reports, id: \.id) { report in
                ReportDetailSlot(
                    slot: report.slot, id: row.id, host: ReportHost(entity: descriptor.key, row: row),
                    shownStatus: row.raw["status"]?.stringValue,
                    glance: .init(cellID: report.id, label: report.title))
            }
        }
    }

    /// A receipt's stamp is the record's own declared state, in its words.
    private var stamp: ReceiptStamp? {
        guard let state = descriptor.recordState(in: row.raw) else { return nil }
        switch state.phase {
        case .finished: return ReceiptStamp(text: state.label, tone: .positive)
        case .needs: return ReceiptStamp(text: state.label, tone: .warning, symbol: .warning)
        case .active: return ReceiptStamp(text: state.label, tone: .neutral, symbol: .notStarted)
        }
    }
}

#if os(iOS)
    private struct SummaryFactsList: View {
        let title: String
        let descriptor: EntityDescriptor
        let row: EntityRow
        let lines: [ReceiptLine]
        @State private var expanded = false

        var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader(title, style: .editorial)
                ForEach(lines.prefix(expanded ? lines.count : 6)) { line in
                    LabeledContent {
                        SummaryFieldValue(descriptor: descriptor, row: row, line: line) {
                            Text(line.amount).multilineTextAlignment(.trailing).textSelection(.enabled)
                        }
                    } label: {
                        AttributeLabel(line.label, icon: line.icon ?? .info)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    .font(.subheadline)
                    .fixedSize(horizontal: false, vertical: true)
                }
                if lines.count > 6 {
                    Button(expanded ? "Show less" : "Show all \(lines.count) fields") { expanded.toggle() }
                        .frame(minHeight: CubbyTokens.touchTarget)
                }
            }
        }
    }
#endif

/// A Summary line's value: linked records by name, options as pills, and everything else as text.
/// The line's own `amount` holds a reference's shortcode, so it is never printed for one.
private struct SummaryFieldValue<Plain: View>: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let line: ReceiptLine
    @ViewBuilder let text: () -> Plain

    var body: some View {
        let field = descriptor.field(line.id)
        if let field, let target = field.reference, target.multiple,
            let items = field.surfaceValue(in: row.raw, surface: "detail")?.arrayValue
        {
            let links = items.compactMap { item -> RecordReference? in
                guard let id = item["id"]?.stringValue ?? item.stringValue else { return nil }
                return RecordReference(
                    entity: target.entity, id: id, title: item["name"]?.stringValue,
                    emoji: item["emoji"]?.stringValue, relationship: line.label)
            }
            VStack(alignment: .trailing, spacing: 0) {
                ForEach(links, id: \.id) { link in
                    RecordReferenceLink(ref: link, alignment: .trailing)
                        .frame(minHeight: CubbyTokens.touchTarget)
                }
            }
        } else if let field, let reference = EntityFieldValue.reference(in: row.raw, field: field) {
            RecordReferenceLink(
                ref: RecordReference(reference, relationship: line.label), alignment: .trailing
            )
            .frame(minHeight: CubbyTokens.touchTarget)
        } else if let field,
            let option = EntityFieldValue.option(in: row.raw, field: field, surface: "detail"),
            let pill = StatusPill(text: line.amount, option: option)
        {
            pill
        } else {
            text()
        }
    }
}
