import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The Summary lens: one curated sheet on the canvas that answers the human question a record
/// exists for, then hands back to the Full Record through counted bridge chips. It dispatches on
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

    @State private var galleryPhoto: PhotoAttachment?

    private var presentation: EntityPresentation { descriptor.presentation }
    private var layout: DetailSummaryLayout { presentation.detailSummaryLayout }

    var body: some View {
        let facts = EntitySummaryFacts(descriptor: descriptor, row: row)
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                SummaryRecordMasthead(descriptor: descriptor, row: row, facts: facts, layout: layout)
                if let onAction {
                    DetailActionBar(
                        entity: descriptor.key,
                        actions: ActionPlacement(entity: descriptor, row: row).actionBar,
                        busy: actionsBusy, perform: onAction)
                }
                layoutBody(facts)
                FullRecordBridgeFooterView(links: bridgeLinks) { openFullRecord($0?.id) }
            }
            .padding(CubbyTokens.Space.lg)
            .sunroomSurface(.sheet)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .frame(maxWidth: 780)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .captureButtonClearance()
        .accessibilityIdentifier("detail.\(descriptor.key.rawValue).summary")
        .task(id: row.id) {
            for section in relationSections { await section.list.loadInitial() }
        }
        .photoPreviewPresentation(item: $galleryPhoto) { photo in
            PhotoPreview(photos: facts.gallery, selectedID: photo.id)
        }
    }

    @ViewBuilder private func layoutBody(_ facts: EntitySummaryFacts) -> some View {
        switch layout {
        case .recipe:
            RecipeSummaryView(row: row)
        case .project:
            ProjectSummaryView(descriptor: descriptor, row: row, facts: facts, openFullRecord: openFullRecord)
            {
                select($0, in: facts)
            }
        case .meal:
            MealSummaryView(row: row)
        case .editorial, .passport, .receipt, .atlas, .fieldNote, .shelf, .dossierBrief:
            GenericSummaryLayout(
                layout: layout, descriptor: descriptor, row: row, facts: facts,
                connected: connectedRows, openFullRecord: openFullRecord
            ) { select($0, in: facts) }
        }
    }

    private func select(_ photo: SummaryPhoto, in facts: EntitySummaryFacts) {
        galleryPhoto = facts.gallery.first { $0.id == photo.id }
    }

    /// Each loaded, non-empty relation as a counted row (`Recipes 12`), in declared order.
    private var connectedRows: [SummaryBreakdownRow] {
        relationSections.enumerated().compactMap { index, section in
            guard let total = section.list.meta?.totalCount, total > 0 else { return nil }
            return SummaryBreakdownRow(
                id: section.id, label: section.title, value: Double(total),
                valueText: ValueFormat.count(total), tone: .category(index))
        }
    }

    /// The counted ways back into the Full Record: its lead, Properties, Relations, Evidence and
    /// Activity, each opening the Full Record at that band's anchor.
    private var bridgeLinks: [SummaryBridgeLink] {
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
        let kind = descriptor.recordKind(in: row.raw)
        let state = descriptor.recordState(in: row.raw)
        SummaryMastheadView(
            domain: descriptor.key.domain,
            eyebrow: "\(descriptor.key.domain.title) · \(descriptor.singular)",
            title: row.title, dek: dek, meta: meta, editorial: editorial
        ) {
            if let kind { StatusPill(kind: kind) }
            if let state { StatusPill(state: state, size: .header) }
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
    let connected: [SummaryBreakdownRow]
    let openFullRecord: (String?) -> Void
    let onPhoto: (SummaryPhoto) -> Void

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
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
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
            if !facts.factLines.isEmpty { ReceiptLedgerView(title: title, lines: facts.factLines) }
        case .receipt:
            ReceiptLedgerView(
                title: "Receipt", lines: facts.factLines + (facts.totalLine.map { [$0] } ?? []),
                stamp: stamp)
        case .arc:
            if let arc = facts.arc {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    SummaryBlockHeader("Season")
                    MilestoneArcView(
                        start: arc.start, end: arc.end, milestones: arc.milestones,
                        tint: descriptor.key.domain.color)
                }
            }
        case .connected(let title):
            StackedBreakdownView(title: title, rows: connected) { _ in
                openFullRecord(DetailBandID.relations)
            }
        case .reports:
            if !facts.reports.isEmpty { reports }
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
        case .needs: return ReceiptStamp(text: state.label, tone: .warning, symbol: "hand.raised")
        case .active: return ReceiptStamp(text: state.label, tone: .neutral, symbol: "circle.dashed")
        }
    }
}
