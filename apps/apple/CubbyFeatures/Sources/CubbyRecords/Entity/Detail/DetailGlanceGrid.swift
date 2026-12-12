import Charts
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The record's glance under the action bar: one hero figure (the first declared summary cell,
/// full width at the display figure size) over up to two secondary figures parted by a hairline.
/// Every cell kind fits a grid cell as a label, one figure and one context line, so the glance
/// stays short regardless of what the declaration mixes. A cell that cannot be read as one figure
/// (a report without a server figure, a multi-field cell) takes the full width. A quiet line
/// beneath counts the summary facts the household has not confirmed yet.
struct DetailGlanceGrid: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var wide: Set<String> = []

    /// How many declared cells native reads as the glance.
    static let cellCount = 3

    private var subject: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }

    /// The declared cells in order, without field cells this record holds nothing for.
    private var cells: [DetailSummarySlot] {
        let visible = descriptor.presentation.summarySlots.filter { slot in
            guard case .fields(let keys) = slot.kind else { return true }
            // Invalid keys must stay visible as diagnostics rather than looking inapplicable.
            if keys.contains(where: { descriptor.field($0) == nil }) { return true }
            if keys.contains(where: { key in
                descriptor.field(key).flatMap { NativePresentationCoverage.detailHandoff($0) } != nil
            }) {
                return true
            }
            if descriptor.key == .usdaFood {
                return keys.contains { key in
                    guard let value = row.raw[key] else { return false }
                    return value != .null && value.arrayValue?.isEmpty != true
                }
            }
            return FieldsSectionView(descriptor: descriptor, row: row, keys: keys, summary: true)
                .hasVisibleRows
        }
        return Array(visible.prefix(Self.cellCount))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Self.spacing) {
            grid(cells)
            GlanceUnconfirmedNote(
                count: EntitySummaryFacts.unconfirmedCount(descriptor: descriptor, row: row))
        }
    }

    @ViewBuilder private func grid(_ cells: [DetailSummarySlot]) -> some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: Self.spacing) {
                    ForEach(Array(cells.enumerated()), id: \.element.id) { index, slot in
                        if index > 0 { Self.rowDivider }
                        cell(slot, hero: index == 0)
                    }
                }
            } else {
                Grid(
                    alignment: .topLeading, horizontalSpacing: Self.spacing,
                    verticalSpacing: Self.spacing
                ) {
                    ForEach(Array(rows(cells).enumerated()), id: \.element.first?.id) { index, pair in
                        if index > 0 { Self.rowDivider.gridCellUnsizedAxes(.horizontal) }
                        if pair.count == 2 {
                            GridRow {
                                cell(pair[0])
                                cell(pair[1]).glanceColumnRule(spacing: Self.spacing)
                            }
                        } else if let only = pair.first {
                            GridRow { cell(only, hero: index == 0).gridCellColumns(2) }
                        }
                    }
                }
            }
        }
        .buttonStyle(.borderless)
        .onPreferenceChange(GlanceCellWide.self) { wide = $0 }
    }

    /// The glance is flat on every platform: open cells on a shared grid. On iPhone and iPad the
    /// cells sit inside the grouped List's own sheet, so they part on hairlines rather than drawing
    /// nested rounded wells inside that rounded sheet.
    #if os(iOS)
        private static let spacing = CubbyTokens.sectionGap
    #else
        private static let spacing = CubbyTokens.Space.md
    #endif

    /// The hairline between glance rows on iPhone and iPad; the Mac keeps open rows.
    @ViewBuilder private static var rowDivider: some View {
        #if os(iOS)
            Rectangle()
                .fill(CubbyTokens.hairline)
                .frame(height: CubbyTokens.hairlineWidth)
                .accessibilityHidden(true)
        #endif
    }

    /// Declared order never changes. The hero stands alone; the secondary figures pair unless one
    /// asked for the full width.
    private func rows(_ cells: [DetailSummarySlot]) -> [[DetailSummarySlot]] {
        guard let hero = cells.first else { return [] }
        var rows: [[DetailSummarySlot]] = [[hero]]
        var index = 1
        while index < cells.count {
            if !isWide(cells[index]), index + 1 < cells.count, !isWide(cells[index + 1]) {
                rows.append([cells[index], cells[index + 1]])
                index += 2
            } else {
                rows.append([cells[index]])
                index += 1
            }
        }
        return rows
    }

    private func isWide(_ slot: DetailSummarySlot) -> Bool {
        if wide.contains(slot.id) { return true }
        guard case .fields(let keys) = slot.kind else { return false }
        return keys.count != 1 || descriptor.key == .usdaFood
            || keys.contains { descriptor.field($0) == nil }
    }

    private func cell(_ slot: DetailSummarySlot, hero: Bool = false) -> some View {
        content(slot)
            .environment(\.glanceFigureIsHero, hero)
            .glanceTile()
            .id("\(descriptor.key.rawValue)|\(row.id)|\(slot.id)")
            .accessibilityIdentifier("detail.summary.\(slot.id)")
    }

    @ViewBuilder private func content(_ slot: DetailSummarySlot) -> some View {
        switch slot.kind {
        case .fields(let keys):
            if let missing = keys.first(where: { descriptor.field($0) == nil }) {
                Text("Unsupported summary field: \(missing)").font(.caption).textSelection(.enabled)
            } else if let handoff = keys.compactMap({ key in
                descriptor.field(key).flatMap { NativePresentationCoverage.detailHandoff($0) }
            }).first {
                GlanceCell(label: slot.title) {
                    OpenOnWebButton(
                        target: handoff.target(key: descriptor.key, id: row.id), label: handoff.label)
                }
            } else if descriptor.key == .usdaFood {
                GlanceCell(label: slot.title) {
                    USDASummaryFields(descriptor: descriptor, row: row, keys: keys)
                }
            } else if keys.count == 1, let field = descriptor.field(keys[0]) {
                GlanceFieldCell(label: slot.title, field: field, row: row, subject: subject)
            } else {
                GlanceCell(label: slot.title) {
                    FieldsSectionView(descriptor: descriptor, row: row, keys: keys, summary: true)
                }
            }
        case .records(let viewKey):
            GlanceRecordsCell(label: slot.title, source: subject, viewKey: viewKey)
        case .report(let rawSlot):
            if let reportSlot = ReportSlot.allCases.first(where: { $0.rawValue == rawSlot }) {
                ReportDetailSlot(
                    slot: reportSlot, id: row.id,
                    host: ReportHost(entity: descriptor.key, row: row),
                    shownStatus: row.raw["status"]?.stringValue,
                    glance: .init(cellID: slot.id, label: slot.title))
            } else {
                Text("Unsupported summary report: \(rawSlot)").font(.caption).textSelection(.enabled)
            }
        case .chart(let viewKey):
            GlanceSpendCell(label: slot.title, source: subject, viewKey: viewKey)
        }
    }
}

/// The quiet unconfirmed-facts line under the glance: a dashed circle and a count, never a banner.
private struct GlanceUnconfirmedNote: View {
    let count: Int

    var body: some View {
        if count > 0 {
            Label {
                Text(count == 1 ? "1 fact unconfirmed" : "\(ValueFormat.count(count)) facts unconfirmed")
            } icon: {
                Image(systemName: "circle.dashed")
            }
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .help("Summary values the household has not confirmed yet; confirm them from Properties.")
            .accessibilityIdentifier("detail.summary.unconfirmed")
        }
    }
}

extension EnvironmentValues {
    /// The glance's first cell reads its figure at the display figure size.
    @Entry var glanceFigureIsHero = false
}

/// Cells that cannot be read as one figure ask the grid for a full row.
struct GlanceCellWide: PreferenceKey {
    static let defaultValue: Set<String> = []
    static func reduce(value: inout Set<String>, nextValue: () -> Set<String>) {
        value.formUnion(nextValue())
    }
}

extension View {
    /// One glance cell's frame: an open, flat cell that fills its grid row so a pair of stats
    /// reads as one even band. No well, no rounded tile.
    fileprivate func glanceTile() -> some View {
        frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    /// The hairline between a pair of glance cells on iPhone and iPad, centred in the column gap.
    @ViewBuilder fileprivate func glanceColumnRule(spacing: CGFloat) -> some View {
        #if os(iOS)
            overlay(alignment: .leading) {
                Rectangle()
                    .fill(CubbyTokens.hairline)
                    .frame(width: CubbyTokens.hairlineWidth)
                    .offset(x: -spacing / 2)
                    .accessibilityHidden(true)
            }
        #else
            self
        #endif
    }
}

/// The glance cell frame: a quiet label over its content.
struct GlanceCell<Content: View>: View {
    let label: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.cubbyLabel)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .lineLimit(1)
            content
        }
    }
}

/// One figure and its context line, the shape every loaded glance cell resolves to.
struct GlanceFigure: View {
    let figure: String
    var context: String? = nil
    var muted = false
    /// A figure that opens a record reads in the link colour.
    var linked = false
    @Environment(\.glanceFigureIsHero) private var isHero

    var body: some View {
        Text(figure)
            .font(isHero ? .cubbyFigure : Self.figureFont)
            .monospacedDigit()
            .foregroundStyle(
                muted
                    ? AnyShapeStyle(.secondary)
                    : linked ? AnyShapeStyle(CubbyTokens.interaction) : AnyShapeStyle(.primary)
            )
            .lineLimit(2)
            .minimumScaleFactor(0.85)
            .fixedSize(horizontal: false, vertical: true)
        if let context, !context.isEmpty {
            Text(context)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .lineLimit(Self.contextLines)
        }
    }

    /// A phone cell is half a screen wide: a headline figure keeps a breadcrumb such as
    /// `Home › Cedar Pantry` on one line where the title3 figure wrapped it.
    #if os(iOS)
        private static let figureFont = Font.headline
        private static let contextLines = 1
    #else
        private static let figureFont = Font.title3.weight(.semibold)
        private static let contextLines = 2
    #endif
}

/// A one-field cell: the field's value as the figure. A reference stays a link to its record,
/// and the row menu keeps Explain. Glance cells are read-only; the field edits from Properties.
private struct GlanceFieldCell: View {
    let label: String
    let field: FieldDescriptor
    let row: EntityRow
    let subject: EntityRef

    private var reference: RecordReference? {
        EntityFieldValue.reference(in: row.raw, field: field).map { RecordReference($0) }
    }

    private var text: String? {
        FieldEnvelopePresentation.allocatedReferenceLabel(
            in: row.raw, field: field, naming: ReferenceTitleStore.shared.name)
            ?? EntityFieldValue.text(in: row.raw, field: field, surface: "detail")
    }

    var body: some View {
        GlanceCell(label: label) {
            if let reason = field.displayApplicabilityRefusal(in: row.raw) {
                GlanceFigure(figure: "—", muted: true)
                    .help(reason)
                    .accessibilityLabel("\(field.label): Not applicable. \(reason)")
            } else if let reference {
                #if os(iOS)
                    RecordReferenceLink(ref: reference, style: .field, hasMenu: false)
                #else
                    NavigationLink(value: reference.route) {
                        VStack(alignment: .leading, spacing: 2) {
                            GlanceFigure(figure: reference.label, linked: true)
                        }
                        .frame(minHeight: CubbyTokens.touchTarget, alignment: .topLeading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                #endif
            } else {
                GlanceFigure(figure: text ?? "Unknown", muted: text == nil)
                    .textSelection(.enabled)
            }
        }
        .accessibilityElement(children: .combine)
        .modifier(
            FieldExplanationPresenter(
                field: field, subject: subject,
                menuActions: reference.map { ref in AnyView(Section { RecordReferenceMenuItems(ref: ref) }) })
        )
    }
}

/// A connected-records cell: one record reads as its name and links to it; several read as a
/// count with the first names beneath, linking to the view's complete list.
private struct GlanceRecordsCell: View {
    let label: String
    let source: EntityRef
    let viewKey: String
    @Environment(AppModel.self) private var appModel
    @Environment(\.detailRefreshToken) private var detailRefreshToken
    @State private var page: ConnectedRecordsOutput?
    @State private var failure: String?

    private var others: [ConnectedRecord] {
        // The record itself is never one of its own connections.
        (page?.items ?? []).filter {
            $0.target.entityKind != source.entity || $0.target.entityId != source.id
        }
    }

    private var noun: String {
        let target = EntityCatalog[source.entity].presentation.connectedViews
            .first { $0.key == viewKey }?.target
        return target.map { EntityCatalog[$0].plural.lowercased() } ?? "records"
    }

    var body: some View {
        GlanceCell(label: label) {
            if let page {
                if page.totalCount == 0 {
                    GlanceFigure(figure: "None", muted: true)
                } else if page.totalCount == 1, let only = others.first {
                    let ref = RecordReference(
                        entity: only.target.entityKind, id: only.target.entityId, title: only.target.label)
                    link(ref.route) { GlanceFigure(figure: ref.label, linked: true) }
                        .modifier(RecordReferenceMenu(ref: ref))
                } else {
                    link(.connectedRecords(source, viewKey: viewKey)) {
                        GlanceFigure(
                            figure: "\(ValueFormat.count(page.totalCount)) \(noun)",
                            context: names(total: page.totalCount))
                    }
                }
            } else if let failure {
                InlineLoadFailure(message: failure) { await load() }
            } else {
                LoadingIndicator(label: "Loading \(label)")
            }
        }
        .task(id: "\(source.stableKey)|\(viewKey)|\(detailRefreshToken)") { await load() }
        // A1: refetch only for a mutation of the record or the view's target entity, not every
        // write anywhere in the household.
        .task(id: appModel.entityMutationRevision) {
            guard page != nil || failure != nil, appModel.entityMutationRevision > 0,
                !appModel.entityMutationKeys.isDisjoint(with: relevantKeys)
            else { return }
            await load()
        }
    }

    private var relevantKeys: Set<EntityKey> {
        var keys: Set<EntityKey> = [source.entity]
        if let target = EntityCatalog[source.entity].presentation.connectedViews
            .first(where: { $0.key == viewKey })?.target
        {
            keys.insert(target)
        }
        return keys
    }

    private func link<Label: View>(_ route: Route, @ViewBuilder label: () -> Label) -> some View {
        NavigationLink(value: route) {
            VStack(alignment: .leading, spacing: 2) { label() }
                .frame(minHeight: CubbyTokens.touchTarget, alignment: .topLeading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
    }

    private func names(total: Int) -> String {
        let shown = others.prefix(2).map(\.target.label)
        let rest = total - shown.count
        return (shown + (rest > 0 && !shown.isEmpty ? ["+\(ValueFormat.count(rest))"] : []))
            .joined(separator: ", ")
    }

    private func load() async {
        do {
            let next = try await appModel.client.connectedRecords(source: source, viewKey: viewKey, limit: 3)
            try Task.checkCancellation()
            page = next
            failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "detail.summary.records")
            failure = error.userMessage
        }
    }
}

/// A chart cell: twelve months of Expense spend as its total over a bare twelve-bar spark. The
/// figure carries the meaning; the spark is shape only and hidden from accessibility.
private struct GlanceSpendCell: View {
    let label: String
    let source: EntityRef
    let viewKey: String
    @Environment(AppModel.self) private var appModel
    @State private var points: MonthlyExpenseSpendOutput?
    @State private var failure: String?

    var body: some View {
        GlanceCell(label: label) {
            if let points {
                GlanceFigure(figure: ValueFormat.currency(Double(points.reduce(0) { $0 + $1.cents }) / 100))
                MonthlySpendSpark(points: points)
            } else if let failure {
                InlineLoadFailure(message: failure) { await load() }
            } else {
                LoadingIndicator(label: "Loading \(label)")
            }
        }
        .accessibilityElement(children: .combine)
        .task(id: "\(source.stableKey)|\(viewKey)") { await load() }
        // A1: monthly Expense spend changes only when an Expense or the record itself does.
        .task(id: appModel.entityMutationRevision) {
            guard points != nil || failure != nil, appModel.entityMutationRevision > 0,
                !appModel.entityMutationKeys.isDisjoint(with: [source.entity, .expense])
            else { return }
            await load()
        }
    }

    private func load() async {
        do {
            let next = try await appModel.client.monthlyExpenseSpend(
                .init(
                    source: EntityGraphRootInput(entityKind: source.entity, entityId: source.id),
                    viewKey: viewKey))
            try Task.checkCancellation()
            points = next
            failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "detail.summary.chart")
            failure = error.userMessage
        }
    }
}

/// Signed monthly bars around zero without axes, sized for one glance cell.
private struct MonthlySpendSpark: View {
    let points: MonthlyExpenseSpendOutput
    @ScaledMetric(relativeTo: .caption) private var height: CGFloat = 18

    var body: some View {
        Chart(points, id: \.month) { point in
            BarMark(
                x: .value("Month", point.month),
                yStart: .value("Zero", min(0, point.cents)),
                yEnd: .value("Spend", max(0, point.cents))
            )
            .foregroundStyle(
                point.cents < 0
                    ? CubbyTokens.graphiteSecondary.opacity(0.55) : CubbyTokens.interaction)
        }
        .chartXAxis(.hidden)
        .chartYAxis(.hidden)
        .chartLegend(.hidden)
        .frame(height: height)
        .frame(maxWidth: 140, alignment: .leading)
        .accessibilityHidden(true)
    }
}
