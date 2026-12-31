import CubbyAPI
import CubbyAPISupport
import CubbyAppCore
import CubbyAppServices
import CubbyCooking
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

// MARK: - Section placement & shared frame

enum RecordPagePlace {
    case main
    case side
}

/// The shared visual container for one planned section: heading, count, trailing actions,
/// optional fold with a one-line summary, and explicit pending / error / empty / ready states.
struct RecordPageSectionFrame<Actions: View, Content: View>: View {
    let section: DetailPagePlanner.PlannedSection
    let place: RecordPagePlace
    var displayTitle: String? = nil
    var countText: String? = nil
    var summaryLine: String? = nil
    var isExpanded: Binding<Bool>? = nil
    var failureMessage: String? = nil
    var onRetry: (@MainActor @Sendable () async -> Void)? = nil
    /// Bodies that say for themselves that they are loading skip the outer placeholder, so they
    /// mount. A failure is always the frame's, unless its section passes none.
    var loadsItself = false
    @ViewBuilder let actions: Actions
    @ViewBuilder let content: Content
    @Environment(\.keepsFoldedContent) private var keepsFoldedContent

    var body: some View {
        let open = isExpanded?.wrappedValue ?? true
        VStack(alignment: .leading, spacing: 0) {
            if let isExpanded {
                foldedHeader(isExpanded: isExpanded)
            } else {
                headerRow
            }
            // One place for the body, folded or not, so its state outlives the fold.
            if open || keepsFoldedContent {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) { bodyContent }
                    .padding(.top, open ? CubbyTokens.Space.sm : 0)
                    .keptMounted(hidden: !open)
            }
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .fill(CubbyTokens.surface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("recordPage.section.\(section.id)")
    }

    private var headerRow: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Text(displayTitle ?? section.title)
                .font(place == .side ? .subheadline.weight(.semibold) : .headline)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            if let countText, !countText.isEmpty {
                Text(countText)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Spacer(minLength: CubbyTokens.Space.xs)
            actions
        }
        .frame(minHeight: 24)
    }

    private func foldedHeader(isExpanded: Binding<Bool>) -> some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Button {
                isExpanded.wrappedValue.toggle()
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Image(isExpanded.wrappedValue ? .chevronDown : .chevronRight)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                            Text(displayTitle ?? section.title)
                                .font(place == .side ? .subheadline.weight(.semibold) : .headline)
                                .foregroundStyle(CubbyTokens.foreground)
                            if let countText, !countText.isEmpty {
                                Text(countText)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                        if !isExpanded.wrappedValue, let summaryLine, !summaryLine.isEmpty {
                            Text(summaryLine)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isHeader)
            .accessibilityValue(isExpanded.wrappedValue ? "Expanded" : "Collapsed")
            actions
        }
    }

    @ViewBuilder
    private var bodyContent: some View {
        if let failureMessage, let onRetry {
            InlineLoadFailure(message: failureMessage, retry: onRetry)
        }
        if section.state == .pending && !loadsItself {
            LoadingIndicator(label: "Loading \(section.title)")
        } else if section.state == .error && !loadsItself {
            if failureMessage == nil, let onRetry {
                InlineLoadFailure(message: "Couldn’t load \(section.title.lowercased()).", retry: onRetry)
            }
        } else {
            content
        }
    }
}

// MARK: - Key Figures

/// Key figures card at the top of the facts rail (and under the hero on iPhone): up to 3 values,
/// with optional qualifiers ("including subcategories") and section jump targets.
///
/// Every figure kind (`fields`, `records`, `report`, `chart`) shares one layout. Three non-chart
/// figures (such as Run's Records changed, Took, and AI cost) sit in one compact 3-column row at
/// default text sizes and fall back to stacked rows for accessibility text sizes.
struct RecordPageFiguresView: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    /// Figures whose last read failed, whatever they still show.
    let retry: [String]
    let figures: [RecordPageFigure]
    let loads: RecordPageLoadStore
    let loadOf: (String) -> DetailPagePlanner.ReadLoad?
    let relationSections: [RelationSectionModel]
    let connectedRecords: ConnectedRecordsPreviewModel?
    var reportBatch: ReportBatchModel? = nil
    var reportBatches: ReportBatchStore? = nil
    let onJump: (String) -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var usesCompactRow: Bool {
        figures.count >= 2 && figures.count <= 3
            && !dynamicTypeSize.isAccessibilitySize
            && !figures.contains {
                if case .chart = $0.kind { true } else { false }
            }
    }

    private func isLiveWallTime(_ figure: RecordPageFigure) -> Bool {
        guard descriptor.key == .run, case .fields(let keys) = figure.kind else { return false }
        return keys.first == "wallTime"
    }

    /// Human section title for VoiceOver jump hints, never a raw section id.
    static func jumpTitle(for sectionID: String, in descriptor: EntityDescriptor) -> String {
        if sectionID == DetailPagePlanner.headerID { return descriptor.singular }
        return descriptor.presentation.page.sections.first { $0.id == sectionID }?.title ?? sectionID
    }

    var body: some View {
        if !figures.isEmpty {
            SheetCard(padding: CubbyTokens.Space.md, spacing: 0) {
                if usesCompactRow {
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(figures.enumerated()), id: \.element.outputKey) {
                            index, figure in
                            if index > 0 {
                                Rectangle()
                                    .fill(CubbyTokens.hairline)
                                    .frame(width: CubbyTokens.hairlineWidth)
                                    .padding(.horizontal, CubbyTokens.Space.sm)
                            }
                            compactFigureItem(figure)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                } else {
                    ForEach(Array(figures.enumerated()), id: \.element.outputKey) { index, figure in
                        if index > 0 {
                            Separator()
                                .padding(.vertical, CubbyTokens.Space.sm)
                        }
                        figureRow(figure)
                    }
                }
                if let message = loads.failureMessage(
                    for: retry, relationSections: relationSections,
                    connectedRecords: connectedRecords, reportBatch: reportBatch,
                    reportBatches: reportBatches)
                {
                    InlineLoadFailure(message: message) {
                        await loads.retry(
                            outputs: retry, client: appModel.client,
                            relationSections: relationSections,
                            connectedRecords: connectedRecords, reportBatch: reportBatch,
                            reportBatches: reportBatches)
                    }
                    .padding(.top, CubbyTokens.Space.sm)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("recordPage.figures")
        }
    }

    private struct ResolvedFigureReading {
        let value: String?
        let context: String?
        let isLoading: Bool
        let isError: Bool
    }

    private func reading(for figure: RecordPageFigure) -> ResolvedFigureReading {
        switch figure.kind {
        case .fields(let keys):
            if descriptor.key == .run && keys.first == "chargedCost" {
                let value = RunFieldPresentation.aiCostLabel(in: row.raw)
                return ResolvedFigureReading(
                    value: value,
                    context: RecordPageFigureFormatting.visibleContext(
                        value: value, context: figure.qualifier),
                    isLoading: false, isError: false)
            }
            let field = keys.first.flatMap(descriptor.field)
            let valueText: String = {
                guard let field else { return "—" }
                if field.displayApplicabilityRefusal(in: row.raw) != nil { return "—" }
                if let ref = EntityFieldValue.reference(in: row.raw, field: field) {
                    return RecordReference(ref).label
                }
                return EntityFieldValue.text(in: row.raw, field: field, surface: "detail") ?? "—"
            }()
            return ResolvedFigureReading(
                value: valueText,
                context: RecordPageFigureFormatting.visibleContext(
                    value: valueText, context: figure.qualifier),
                isLoading: false, isError: false)

        case .records:
            return reading(figure) { $0.count.map { ValueFormat.count($0) } }

        case .report(let rawSlot):
            let slot = ReportSlot(rawValue: rawSlot)
            let presentation = loads.resolveReportBatch(
                for: slot, reportBatch: reportBatch, reportBatches: reportBatches
            )?.presentation(for: slot)
            if slot == .productStockSummary, let presentation {
                let stock = Self.readProductStockSummary(presentation)
                return reading(figure, context: stock.context) { _ in stock.value }
            }
            if slot == .productSellers, let presentation {
                let context = presentation.glance?.context ?? Self.readProductSellerContext(presentation)
                let fallback = presentation.isEmpty ? "None" : "View"
                return reading(figure, context: context) { _ in
                    presentation.glance?.figure ?? fallback
                }
            }
            let fallback: String? = presentation.map { $0.isEmpty ? "None" : "View" }
            return reading(figure, context: presentation?.glance?.context) { _ in
                presentation?.glance?.figure ?? fallback
            }

        case .chart:
            return reading(figure) { _ in nil }
        }
    }

    private static func readProductStockSummary(
        _ presentation: ReportPresentation
    ) -> (value: String, context: String?) {
        var units: String?
        var isService = true
        var places: [ReportPresentation.RecordRow] = []
        var placeCount = 0
        for block in presentation.blocks {
            switch block {
            case .stats(_, let figures):
                isService = false
                // Stock in other units, such as `1 oz`, arrives as words without a count.
                units = figures.first.flatMap { figure in
                    figure.value.map { ValueFormat.count($0, maxFractionDigits: 3) }
                        ?? (figure.text == "—" ? nil : figure.text)
                }
            case .records(let records):
                places = records.rows
                placeCount = records.totalCount ?? records.rows.count
            default:
                break
            }
        }
        let value: String =
            if isService {
                "Service"
            } else if let units {
                units
            } else if placeCount > 0 {
                "\(ValueFormat.count(placeCount)) \(placeCount == 1 ? "place" : "places")"
            } else {
                "0"
            }
        let context: String? = {
            guard let place = places.first else { return nil }
            var parts = [place.title]
            if let line = place.lines.first?.text, !line.isEmpty {
                parts.append("in \(line)")
            }
            if placeCount > 1 {
                parts.append("+\(ValueFormat.count(placeCount - 1)) more")
            }
            return parts.joined(separator: " ")
        }()
        return (value, context)
    }

    private static func readProductSellerContext(_ presentation: ReportPresentation) -> String? {
        let rows = presentation.blocks.flatMap { block -> [ReportPresentation.RecordRow] in
            if case .records(let records) = block { return records.rows }
            return []
        }
        guard let seller = rows.first else { return nil }
        var parts = [seller.title]
        if let order = rows.first(where: { $0.entity == .purchase }), !order.title.isEmpty {
            parts.append(order.title)
        }
        return parts.joined(separator: " · ")
    }

    /// A value the page has read, or why there is none: still loading, failed, or read and unknown,
    /// which draws "—" and never 0.
    private func reading(
        _ figure: RecordPageFigure, context: String? = nil,
        value: (DetailPagePlanner.ReadLoad) -> String?
    ) -> ResolvedFigureReading {
        let load = loadOf(figure.outputKey) ?? .pending
        let value = value(load)
        return ResolvedFigureReading(
            value: value,
            context: RecordPageFigureFormatting.visibleContext(
                value: value, context: context ?? figure.qualifier),
            isLoading: value == nil && load.state == .pending, isError: load.state == .error)
    }

    @ViewBuilder
    private func compactFigureItem(_ figure: RecordPageFigure) -> some View {
        let reading = reading(for: figure)
        let body = VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(figure.title)
                .font(.caption)
                .foregroundStyle(
                    figure.jump != nil ? CubbyTokens.interaction : CubbyTokens.foregroundSecondary
                )
                .underline(figure.jump != nil, color: CubbyTokens.hairlineStrong)
                .lineLimit(1)
                .truncationMode(.tail)
            if reading.isLoading {
                LoadingIndicator.spinner(label: "Loading \(figure.title)")
                    .frame(minHeight: 20, alignment: .leading)
            } else if isLiveWallTime(figure) {
                RunLiveWallTimeText(row: row, font: .headline, color: CubbyTokens.foreground)
            } else {
                Text(reading.value ?? "—")
                    .font(.headline.monospacedDigit())
                    .foregroundStyle(
                        reading.isError ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                    )
                    .lineLimit(3)
                    .minimumScaleFactor(0.85)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let context = reading.context, !context.isEmpty {
                Text(context)
                    .font(.caption2)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
        figureJumpWrapper(for: figure, fullWidth: true) { body }
    }

    @ViewBuilder
    private func figureRow(_ figure: RecordPageFigure) -> some View {
        figureJumpWrapper(for: figure, fullWidth: false) { figureContent(figure) }
    }

    @ViewBuilder
    private func figureJumpWrapper<Content: View>(
        for figure: RecordPageFigure, fullWidth: Bool, @ViewBuilder content: () -> Content
    ) -> some View {
        if let jump = figure.jump {
            Button {
                onJump(jump)
            } label: {
                content()
                    .frame(
                        maxWidth: fullWidth ? .infinity : nil,
                        minHeight: CubbyTokens.hitTarget,
                        alignment: fullWidth ? .leading : .center
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Jumps to \(Self.jumpTitle(for: jump, in: descriptor))")
            .accessibilityIdentifier("recordPage.figure.\(figure.outputKey)")
        } else {
            content()
                .accessibilityIdentifier("recordPage.figure.\(figure.outputKey)")
        }
    }

    @ViewBuilder
    private func figureContent(_ figure: RecordPageFigure) -> some View {
        switch figure.kind {
        case .chart(let viewKey):
            let chart = loads.charts[viewKey]
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    figureHeading(figure, subtext: figure.qualifier)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    if let points = chart?.value {
                        Text(ValueFormat.currency(PeriodSeries.total(points)))
                            .font(.headline.monospacedDigit())
                            .foregroundStyle(CubbyTokens.foreground)
                    } else if chart?.error != nil {
                        Text("—")
                            .font(.headline)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    } else {
                        LoadingIndicator(label: "Loading \(figure.title)")
                    }
                }
                if let note = PlotAdapter.suggestedNote(chart?.value ?? []) {
                    Text(note).font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if let points = chart?.value, !points.isEmpty {
                    let avg = PeriodSeries.settledAverage(points, excludeLast: true)
                    let peak = PeriodSeries.peak(points)
                    let resting =
                        avg.map { "\(ValueFormat.currency($0)) a month" } ?? "\(points.count) months"
                    SparkStrip(
                        points: points,
                        mark: .bar,
                        label: figure.title,
                        resting: resting,
                        meta: peak.map { "peak \($0.valueText)" },
                        height: 24,
                        tint: CubbyTokens.info,
                        isPartialLastBucket: true
                    )
                }
            }

        case .fields, .records, .report:
            let reading = reading(for: figure)
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                figureHeading(figure, subtext: reading.context)
                Spacer(minLength: CubbyTokens.Space.sm)
                if reading.isLoading {
                    LoadingIndicator(label: "Loading \(figure.title)")
                } else if isLiveWallTime(figure) {
                    RunLiveWallTimeText(row: row, font: .headline, color: CubbyTokens.foreground)
                } else {
                    Text(reading.value ?? "—")
                        .font(.headline.monospacedDigit())
                        .foregroundStyle(
                            reading.isError ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                        )
                        .multilineTextAlignment(.trailing)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func figureHeading(_ figure: RecordPageFigure, subtext: String?) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(figure.title)
                .font(.subheadline)
                .foregroundStyle(
                    figure.jump != nil ? CubbyTokens.interaction : CubbyTokens.foregroundSecondary
                )
                .underline(figure.jump != nil, color: CubbyTokens.hairlineStrong)
            if let subtext, !subtext.isEmpty {
                Text(subtext)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }
}

// MARK: - Section Renderer

/// Draws one `DetailPagePlanner.PlannedSection` on `RecordPageView`.
struct RecordPageSectionView: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let section: DetailPagePlanner.PlannedSection
    let place: RecordPagePlace
    var usesInlinePurchaseReceipt = false
    let loads: RecordPageLoadStore
    let relationSections: [RelationSectionModel]
    let connectedRecords: ConnectedRecordsPreviewModel?
    let missingFieldChecks: [String: DetailQualityModel.Check]
    let reportBatch: ReportBatchModel?
    var reportBatches: ReportBatchStore? = nil
    let runSession: RunConsoleSession?
    /// Optional slice of fact rows when splitting facts across iPhone's "All details" fold.
    var factSlice: Range<Int>? = nil
    /// Fact keys owned elsewhere on compact phone (such as Task's quick-tap Due/Assignee card).
    var excludedFactKeys: Set<String> = []
    var showsUnrecordedSummary = true
    var isExpanded: Binding<Bool>? = nil
    let onChanged: () -> Void
    var onAction: ((PlacedAction) -> Void)? = nil
    /// Runs the page's one Add dispatcher with actions this section was permitted.
    let onAdd: ([String]) -> Void
    let onOpenFullSection: (String) -> Void
    let onOpenPhotosSheet: () -> Void
    let onOpenConnections: () -> Void
    var onOpenCategorySpending: () -> Void = {}

    @Environment(AppModel.self) private var appModel
    @Environment(\.detailRefreshToken) private var detailRefreshToken
    @State private var selectedPhoto: PhotoSelection?

    private struct PhotoSelection: Identifiable { let id: String }

    private var subject: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }

    private var countText: String? {
        guard let count = section.count, count > 0 else { return nil }
        return ValueFormat.count(count)
    }

    private var declaredSection: RecordPageSection? {
        descriptor.presentation.page.sections.first { $0.id == section.id }
    }

    private func reportBatch(for slot: ReportSlot) -> ReportBatchModel? {
        loads.resolveReportBatch(for: slot, reportBatch: reportBatch, reportBatches: reportBatches)
    }

    private var summaryLine: String? {
        switch section.body {
        case .facts(let fields), .details(let fields):
            return RecordPageFoldedSummary.factsSummary(
                descriptor: descriptor, row: row, fields: fields)
        case .report(let rawSlot, _):
            if !rawSlot.isEmpty {
                let slot = ReportSlot(rawValue: rawSlot)
                if let presentation = reportBatch(for: slot)?.presentation(for: slot) {
                    if let digest = presentation.digest, !digest.isEmpty { return digest }
                    if let figure = presentation.glance?.figure, !figure.isEmpty { return figure }
                    if !presentation.isEmpty {
                        return "\(ValueFormat.count(presentation.blocks.count)) items"
                    }
                }
            }
            if let summary = declaredSection?.loadOnOpen?.summary, !summary.isEmpty {
                return RecordPageFoldedSummary.factsSummaryIfRecorded(
                    descriptor: descriptor, row: row, fields: summary)
            }
            return countText.map { "\($0) items" }
        case .custom(_, _, _):
            if let slot = firstReportSlot,
                let presentation = reportBatch(for: slot)?.presentation(for: slot)
            {
                if let digest = presentation.digest, !digest.isEmpty { return digest }
                if let figure = presentation.glance?.figure, !figure.isEmpty { return figure }
            }
            if let summary = declaredSection?.loadOnOpen?.summary, !summary.isEmpty {
                return RecordPageFoldedSummary.factsSummaryIfRecorded(
                    descriptor: descriptor, row: row, fields: summary)
            }
            return countText.map { "\($0) items" }
        case .relation:
            return countText.map { "\($0) records" }
        case .activity:
            return countText.map { "\($0) recent events" } ?? "Recent changes and linked activity"
        case .photos:
            return countText.map { "\($0) photos" }
        case .documents:
            return countText.map { "\($0) documents" }
        default:
            return countText
        }
    }

    private var failureMessage: String? {
        loads.failureMessage(
            for: section.retry,
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            reportBatch: reportBatch,
            reportBatches: reportBatches)
    }

    private var retryAction: (@MainActor @Sendable () async -> Void)? {
        guard !section.retry.isEmpty else { return nil }
        let retryOutputs = section.retry
        return { @MainActor in
            await loads.retry(
                outputs: retryOutputs,
                client: appModel.client,
                relationSections: relationSections,
                connectedRecords: connectedRecords,
                reportBatch: reportBatch,
                reportBatches: reportBatches)
        }
    }

    var body: some View {
        switch section.body {
        case .figures:
            EmptyView()

        case .facts(let fields), .details(let fields):
            if descriptor.key == .task && section.id == "dependencies" {
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: nil,
                    summaryLine: summaryLine,
                    isExpanded: isExpanded,
                    failureMessage: failureMessage,
                    onRetry: retryAction,
                    loadsItself: true
                ) {
                    EmptyView()
                } content: {
                    TaskDependencyCardContent(
                        descriptor: descriptor, row: row, onAction: onAction)
                }
            } else if descriptor.key == .usdaFood {
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: nil,
                    summaryLine: summaryLine,
                    isExpanded: isExpanded,
                    failureMessage: failureMessage,
                    onRetry: retryAction
                ) {
                    EmptyView()
                } content: {
                    USDASummaryFields(descriptor: descriptor, row: row, keys: fields)
                }
            } else {
                let shownKeys =
                    excludedFactKeys.isEmpty ? fields : fields.filter { !excludedFactKeys.contains($0) }
                let fieldsView = FieldsSectionView(
                    descriptor: descriptor,
                    row: row,
                    keys: shownKeys,
                    exactKeys: true,
                    rowSlice: factSlice,
                    showsUnrecordedSummary: showsUnrecordedSummary,
                    showsFieldIcons: false,
                    missingFieldChecks: missingFieldChecks
                )
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: nil,
                    summaryLine: summaryLine,
                    isExpanded: isExpanded,
                    failureMessage: failureMessage,
                    onRetry: retryAction
                ) {
                    EmptyView()
                } content: {
                    if section.state == .empty && missingFieldChecks.isEmpty {
                        emptyLine("Nothing recorded yet.")
                    } else {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            fieldsView
                        }
                    }
                }
            }

        case .relation(let spec):
            relationSection(spec: spec)

        case .report(let rawSlot, let explains):
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: countText,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction,
                loadsItself: true
            ) {
                headerExplain(explains)
            } content: {
                if !rawSlot.isEmpty {
                    reportSlot(ReportSlot(rawValue: rawSlot), rowLimit: section.rows)
                } else {
                    emptyLine("Unsupported report: \(rawSlot)")
                }
            }

        case .chart(let viewKey):
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: nil,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction,
                loadsItself: true
            ) {
                EmptyView()
            } content: {
                let chart = loads.charts[viewKey]
                GlanceSpendCell(
                    label: section.title, source: subject, viewKey: viewKey,
                    shared: .init(points: chart?.value, failed: chart?.error != nil) {
                        await loads.loadChart(viewKey: viewKey, client: appModel.client)
                    })
            }

        case .timeline:
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: countText,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction,
                loadsItself: true
            ) {
                EmptyView()
            } content: {
                if let timeline = loads.timeline.value {
                    if timeline.groups.isEmpty && (timeline.rows ?? []).isEmpty
                        && loads.timelineQuery.from == nil && loads.timelineQuery.to == nil
                        && loads.timelineQuery.pageIndex == 0
                    {
                        if loads.timeline.error == nil { emptyLine("No timeline events yet.") }
                    } else {
                        EntityTimelineView(
                            timeline: timeline,
                            query: loads.timelineQuery,
                            isLoading: loads.isLoadingTimeline
                        ) { next in
                            Task { await loads.updateTimelineQuery(next, client: appModel.client) }
                        }
                    }
                } else if loads.timeline.error == nil {
                    LoadingIndicator(label: "Loading timeline")
                }
            }

        case .custom(let customID, _, let explains):
            customSection(customID: customID, explains: explains)

        case .connected:
            connectedSection

        case .photos:
            photosSection

        case .documents:
            documentsSection

        case .activity:
            activitySection
        }
    }

    /// One report the page reads in its shared batch, whose failure the frame draws; a cursor-paged
    /// report reads on its own and draws its own.
    private func reportSlot(
        _ slot: ReportSlot, hidesWhenEmpty: Bool = false,
        rowLimit: Int? = nil,
        transform: ((ReportPresentation) -> ReportPresentation)? = nil
    ) -> ReportDetailSlot {
        ReportDetailSlot(
            slot: slot,
            id: row.id,
            host: ReportHost(entity: descriptor.key, row: row, onChanged: onChanged),
            shownStatus: row.raw["status"]?.stringValue,
            hidesWhenEmpty: hidesWhenEmpty,
            showsFailure: RunReportBatch.pagedSlots.contains(slot),
            rowLimit: rowLimit,
            onShowAll: showAll,
            transform: transform
        )
    }

    // MARK: Relation

    @ViewBuilder
    private func relationSection(spec: RelationSectionSpec) -> some View {
        let model = relationSections.first { $0.id == section.id || $0.spec.relation == spec.relation }
        let isReceipt = isPurchaseReceipt
        // The receipt states its totals under its lines.
        let headingCount =
            isReceipt
            ? model?.effectiveDirectCount.map { ValueFormat.count($0) }
            : model?.headingCountText(rowsHeld: held(model) != nil)
        RecordPageSectionFrame(
            section: section,
            place: place,
            displayTitle: isReceipt ? "Receipt lines" : nil,
            countText: headingCount ?? countText,
            summaryLine: summaryLine,
            isExpanded: isExpanded,
            failureMessage: failureMessage,
            onRetry: retryAction,
            loadsItself: true
        ) {
            HStack(spacing: CubbyTokens.Space.sm) {
                if let model, model.spec.plan.subtree != nil {
                    Button {
                        Task { await model.setIncludesDescendants(!model.includesDescendants) }
                    } label: {
                        Text("Include descendants")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(
                                model.includesDescendants
                                    ? CubbyTokens.foreground
                                    : CubbyTokens.interaction
                            )
                            .padding(.horizontal, CubbyTokens.Space.xs)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(
                                RoundedRectangle(
                                    cornerRadius: CubbyTokens.Radius.chip, style: .continuous
                                )
                                .fill(model.includesDescendants ? CubbyTokens.well : Color.clear)
                            )
                    }
                    .buttonStyle(.plain)
                    .compactHitTarget()
                    .accessibilityAddTraits(model.includesDescendants ? .isSelected : [])
                    .accessibilityIdentifier("recordPage.relation.descendants.\(section.id)")
                }
                if let model,
                    section.emptyActions.contains("create:\(model.target.key.rawValue)"),
                    model.spec.plan.seed != nil
                {
                    Button {
                        onAdd(["create:\(model.target.key.rawValue)"])
                    } label: {
                        Label("Add", icon: .add)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                    .buttonStyle(.plain)
                    .compactHitTarget()
                    .accessibilityLabel("Add \(section.title.lowercased())")
                    .accessibilityIdentifier("recordPage.relation.add.\(section.id)")
                }
            }
        } content: {
            if let model {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    if !spec.contextFields.isEmpty {
                        FieldsSectionView(
                            descriptor: descriptor,
                            row: row,
                            keys: spec.contextFields,
                            exactKeys: true,
                            showsUnrecordedSummary: false,
                            showsFieldIcons: false
                        )
                    }
                    relationRows(model: model)
                    if isReceipt {
                        Separator()
                        let totals = PurchaseReceiptTotals(
                            row: row, heldLineCount: held(model) == nil ? nil : model.list.listedCount)
                        // Beside a facts column the figures card there keeps this link target.
                        if usesInlinePurchaseReceipt { totals.id("totals") } else { totals }
                    }
                }
            } else {
                LoadingIndicator(label: "Loading \(section.title)")
            }
        }
    }

    /// A purchase's expenses read as its receipt on every device.
    private var isPurchaseReceipt: Bool { descriptor.key == .purchase && section.id == "expenses" }

    private func held(_ model: RelationSectionModel?) -> HeldRows? {
        model.flatMap { HeldRows(limit: section.rows, total: $0.list.listedCount) }
    }

    @ViewBuilder
    private func relationRows(model: RelationSectionModel) -> some View {
        RecordPageList(
            list: model.list, limit: section.rows, noun: model.target.plural.lowercased(),
            empty: model.spec.empty ?? "None yet.", sectionID: section.id,
            onShowAll: showAll,
            arrange: isPurchaseReceipt ? PurchaseReceipt.ordered : { $0 },
            onLoadedMore: { await model.loadConnectionEvidence() }
        ) { shownRows in
            if descriptor.key == .planting && model.target.key == .gardenEntry {
                journalRows(shownRows, model: model)
            } else {
                RelatedRecordsLayout { tableWidth in
                    switch (tableWidth, isPurchaseReceipt) {
                    case (let width?, true):
                        PurchaseReceiptTable(
                            lines: shownRows, products: receiptProducts, purchase: row, available: width
                        ) { rowCommand($0, model: model) }
                    case (let width?, false):
                        relationTable(shownRows, model: model, width: width)
                    case (nil, _):
                        compactRows(shownRows, model: model)
                    }
                }
            }
        }
    }

    /// The purchase's loaded Products, whose own quality gaps a receipt line reports.
    private var receiptProducts: [String: EntityRow] {
        Dictionary(
            (relationSections.first { $0.id == "products" }?.list.rows ?? []).map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first })
    }

    private func rowCommand(_ item: EntityRow, model: RelationSectionModel) -> some View {
        RelationRowCommand(entity: model.target.key, row: item) {
            Task { await model.refresh() }
        }
    }

    private func hasRowCommand(_ item: EntityRow, model: RelationSectionModel) -> Bool {
        ActionPlacement(entity: model.target, row: item).rowCommand != nil
    }

    private func relationTable(
        _ rows: [EntityRow], model: RelationSectionModel, width: CGFloat
    ) -> some View {
        let target = model.target
        let supplied = model.suppliedContextFields
        let agreed = model.spec.columns ?? EntityRowPresentation.defaultColumns(descriptor: target)
        let fields = agreed.compactMap { id in
            target.fields.first { ($0.columnId ?? $0.key) == id || $0.key == id }
        }
        return RelatedRecordTable(
            nameHeader: "Name", nameWidth: .title, columns: fields.map(RelatedTableColumn.init),
            rows: rows, available: width, route: { .entityDetail(target.key, id: $0.id) }
        ) { item in
            HStack(spacing: 0) {
                rowCommand(item, model: model)
                NavigationLink(value: Route.entityDetail(target.key, id: item.id)) {
                    EntityRowView(
                        key: target.key, row: item, columns: agreed, contextFields: supplied,
                        showsFallbackImage: !hasRowCommand(item, model: model), role: .tableName)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("relation.row.\(target.key.rawValue).\(item.id)")
            }
        } cell: { item, column in
            if let field = target.field(column.id) {
                EntityTableCell(
                    descriptor: target, field: field, row: item,
                    fact: EntityRowPresentation.fact(field.key, descriptor: target, row: item).map {
                        EntityRowPresentation.aligned($0, descriptor: target, row: item)
                    },
                    wraps: true)
            }
        } below: { item in
            indirectPathsView(for: item, in: model)
        }
    }

    private func compactRows(_ rows: [EntityRow], model: RelationSectionModel) -> some View {
        let contextFields = model.suppliedContextFields
        let products = isPurchaseReceipt ? receiptProducts : [:]
        return LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    Separator()
                }
                let hasCommand = hasRowCommand(item, model: model)
                if isPurchaseReceipt {
                    HStack(alignment: .top, spacing: 0) {
                        rowCommand(item, model: model)
                        PurchaseReceiptLine(
                            row: item, columns: model.spec.columns, contextFields: contextFields,
                            product: PurchaseReceipt.product(for: item).flatMap { products[$0.id] },
                            purchase: row,
                            showsFallbackImage: !hasCommand
                        )
                    }
                    .padding(.vertical, CubbyTokens.Space.xs)
                } else {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack(spacing: 0) {
                            rowCommand(item, model: model)
                            NavigationLink(
                                value: Route.entityDetail(model.target.key, id: item.id)
                            ) {
                                EntityRowView(
                                    key: model.target.key,
                                    row: item,
                                    columns: model.spec.columns
                                        ?? EntityRowPresentation.defaultColumns(descriptor: model.target),
                                    contextFields: contextFields,
                                    showsFallbackImage: !hasCommand,
                                    role: .related
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier(
                                "relation.row.\(model.target.key.rawValue).\(item.id)")
                        }
                        indirectPathsView(for: item, in: model)
                        if usesInlinePurchaseReceipt && model.target.key == .product {
                            PurchaseReceiptGaps(product: PurchaseReceipt.gaps(in: item, entity: .product))
                        }
                    }
                    .padding(.vertical, CubbyTokens.Space.xs)
                }
            }
        }
    }

    private func journalRows(_ rows: [EntityRow], model: RelationSectionModel) -> some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    Separator()
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    EntityJournalEntryRow(
                        descriptor: model.target,
                        row: item,
                        columns: model.spec.columns,
                        contextFields: model.suppliedContextFields
                    )
                    .accessibilityIdentifier(
                        "relation.row.\(model.target.key.rawValue).\(item.id)")
                    indirectPathsView(for: item, in: model)
                }
            }
        }
    }

    @ViewBuilder
    private func indirectPathsView(for item: EntityRow, in model: RelationSectionModel) -> some View {
        if model.hasIndirectConnections,
            let paths = model.connectionEvidence[item.id]?.paths,
            !paths.isEmpty
        {
            RecordPathView(paths: paths)
        }
    }

    // MARK: Custom sections (small map from custom section id to view)

    @ViewBuilder
    private func customSection(customID: String, explains: String?) -> some View {
        switch customID {
        case "productCategory.catalog":
            let groupOnly = row.raw.recordValue("groupOnly")?.boolValue ?? false
            let subtreeCount = row.raw.recordValue("productCount")?.doubleValue.map(Int.init)
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: countText,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: nil,
                onRetry: nil,
                loadsItself: true
            ) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    if section.emptyActions.contains("create:product") {
                        Button {
                            onAdd(["create:product"])
                        } label: {
                            Label("Add", icon: .add)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(CubbyTokens.interaction)
                        }
                        .buttonStyle(.plain)
                        .compactHitTarget()
                        .accessibilityLabel("Add product")
                        .accessibilityIdentifier("recordPage.catalog.add")
                    }
                }
            } content: {
                CategoryCatalogView(
                    categoryId: row.id,
                    groupOnly: groupOnly,
                    subtreeProductCount: subtreeCount,
                    refreshToken: detailRefreshToken,
                    showsSubcategories: false,
                    rowLimit: section.rows,
                    onOpenAll: showAll,
                    onLoadState: { load in
                        loads.setCustomLoad("relation:products", load)
                    }
                )
            }

        case "productCategory.spending-classification":
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: nil,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction
            ) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    headerExplain(explains)
                    CategorySpendingHeaderAction(onOpen: onOpenCategorySpending)
                }
            } content: {
                CategorySpendingSection(row: row)
            }

        case "run.work":
            runWorkSection

        case "run.children":
            runChildrenSection

        case "run.evidence":
            if row.raw["purpose"]?.stringValue == "purchase_repair" {
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: nil,
                    summaryLine: "Visited pages and staged evidence",
                    isExpanded: isExpanded
                ) {
                    EmptyView()
                } content: {
                    handoffRow(
                        label: "Review repair evidence on web",
                        sectionKey: RecordSectionKey.Run.evidence
                    )
                }
            }

        case "run.trace":
            runTraceSection

        case "run.changes":
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: countText,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction,
                loadsItself: true
            ) {
                EmptyView()
            } content: {
                reportSlot(.runChanges)
            }

        case "run.telemetry":
            runTelemetrySection

        case "product.product-group":
            ProductGroupDetailSlot(row: row, inListSection: false) { load in
                loads.setCustomLoad("view:product-group", load)
            }

        case "recipe.workflow":
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: countText,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction,
                loadsItself: true
            ) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    headerExplain(explains)
                    viewAllButton
                }
            } content: {
                RecipeWorkflowDetailSlot(
                    row: row,
                    reportBatch: reportBatch,
                    onSettingChange: { setting in
                        Task { await loads.setReportSetting(setting) }
                    }
                )
            }

        case "cookbook.toc":
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: countText,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction,
                loadsItself: true
            ) {
                headerExplain(explains)
            } content: {
                CookbookContentsSlot(
                    cookbookID: row.id,
                    extraction: FieldEnvelope.of(row.raw, key: "needsReextract"),
                    rowLimit: section.rows,
                    onOpenAll: showAll,
                    showsExtractionReport: false
                )
            }

        case "meal.composition":
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: countText,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction,
                loadsItself: true
            ) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    headerExplain(explains)
                    viewAllButton
                }
            } content: {
                MealCompositionSlot(row: row, onChanged: onChanged)
            }

        case "purchase.financial-settlement":
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: countText,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                failureMessage: failureMessage,
                onRetry: retryAction,
                loadsItself: true
            ) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    headerExplain(explains)
                    viewAllButton
                }
            } content: {
                reportSlot(.purchaseFinancialSettlement) {
                    RecordPageNotice.raisedReportWarnings(
                        slot: .purchaseFinancialSettlement, in: $0
                    ).filtered
                }
            }

        case "purchase.reconciliation":
            let handoff = DetailSlotRegistry.handoff(slot: customID, row: row)
            RecordPageSectionFrame(
                section: section,
                place: place,
                countText: nil,
                summaryLine: summaryLine,
                isExpanded: isExpanded,
                loadsItself: true
            ) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    headerExplain(explains)
                    customAddButton
                }
            } content: {
                if let handoff {
                    handoffRow(
                        label: handoff.label,
                        target: handoff.target(key: descriptor.key, id: row.id)
                    )
                } else {
                    handoffRow(
                        label: "Review reconciliation on web",
                        sectionKey: RecordSectionKey.Purchase.reconciliation
                    )
                }
            }

        default:
            // Respect `native-coverage.ts` handoffs first (even when the section's `draws`
            // includes reports used for figures/summaries), then mount any native slot from
            // `DetailSlotRegistry`, then a generic report slot, then a typed web handoff.
            if let handoff = DetailSlotRegistry.handoff(slot: customID, row: row) {
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: nil,
                    summaryLine: summaryLine,
                    isExpanded: isExpanded,
                    loadsItself: true
                ) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        headerExplain(explains)
                        customAddButton
                    }
                } content: {
                    handoffRow(
                        label: handoff.label,
                        target: handoff.target(key: descriptor.key, id: row.id)
                    )
                }
            } else if let slotView = DetailSlotRegistry.view(
                slot: customID, row: row, onChanged: onChanged)
            {
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: countText,
                    summaryLine: summaryLine,
                    isExpanded: isExpanded,
                    failureMessage: failureMessage,
                    onRetry: retryAction,
                    loadsItself: true
                ) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        headerExplain(explains)
                        customAddButton
                        viewAllButton
                    }
                } content: {
                    slotView
                }
            } else if let slot = firstReportSlot {
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: countText,
                    summaryLine: summaryLine,
                    isExpanded: isExpanded,
                    failureMessage: failureMessage,
                    onRetry: retryAction,
                    loadsItself: true
                ) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        headerExplain(explains)
                        customAddButton
                        viewAllButton
                    }
                } content: {
                    // Only a report that is the section's list counts its rows; others stay whole.
                    reportSlot(slot, rowLimit: section.count == nil ? nil : section.rows)
                }
            } else if let key = RecordSectionKey(entity: descriptor.key, rawValue: section.id) {
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: nil,
                    summaryLine: summaryLine,
                    isExpanded: isExpanded,
                    loadsItself: true
                ) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        headerExplain(explains)
                        customAddButton
                    }
                } content: {
                    handoffRow(
                        label: "Open \(section.title.lowercased()) on web",
                        sectionKey: key
                    )
                }
            }
        }
    }

    // MARK: Run custom sections

    @ViewBuilder
    private var runWorkSection: some View {
        let purpose = row.raw["purpose"]?.stringValue ?? ""
        let status = row.raw["status"]?.stringValue ?? ""
        let isLive = section.opening == .live
        let isEnded = RunWorkPresentation.isEnded(in: row.raw)
        let workHandoffs = RunWorkPresentation.workHandoffs(runID: row.id, purpose: purpose)
        let showsPhotoProgress = RunWorkPresentation.shouldShowPhotoProgress(
            in: row.raw, review: runSession?.review)
        let photos = runSession.map(RunPhotoReview.init(session:)) ?? .pending
        let emptyPhotoBatchMessage = RunWorkPresentation.emptyPhotoBatchMessage(
            in: row.raw, photos: photos)
        // A finished photo run says nothing about its photos until its review has answered.
        let awaitsPhotos = RunWorkPresentation.awaitsPhotoReview(in: row.raw)
        let photosFailed = awaitsPhotos && photos == .failed
        // When `needs_review`, the repair notice at the top of the page already carries its action.
        let showsRepairLink = purpose == "purchase_repair" && status != "needs_review"
        let declaredDraws = declaredSection?.draws ?? []
        let orderedSlots = RunWorkPresentation.orderedWorkSlots(
            declaredDraws: declaredDraws, isLive: isLive)
        let visibleSlots = orderedSlots.filter { slot in
            // A photo run that ended/failed with zero uploaded photos shows its failure once and
            // the empty-batch line with no zero-count progress blocks.
            if emptyPhotoBatchMessage != nil, slot != .runOpenWork { return false }
            guard let presentation = reportBatch(for: slot)?.presentation(for: slot) else { return false }
            let filtered = RunWorkPresentation.filterWorkReport(
                slot: slot, report: presentation, isLive: isLive, isEnded: isEnded)
            return !filtered.blocks.isEmpty
        }
        let openWorkSlots = visibleSlots.filter { $0 == .runOpenWork }
        let currentWorkSlots = visibleSlots.filter { $0 != .runOpenWork }
        let isStillLoading =
            (reportBatch.map { !$0.isLoaded && $0.loadError == nil } ?? false)
            || (awaitsPhotos && photos == .pending)
        let hasLiveContent =
            showsPhotoProgress
            || emptyPhotoBatchMessage != nil
            || photosFailed
            || showsRepairLink
            || !workHandoffs.isEmpty
            || !visibleSlots.isEmpty
            || isStillLoading
        let outcome = hasLiveContent ? nil : RunWorkPresentation.emptyWorkOutcome(in: row.raw)
        let hasBodyContent = hasLiveContent || outcome != nil || failureMessage != nil

        Group {
            if hasBodyContent {
                RecordPageSectionFrame(
                    section: section,
                    place: place,
                    countText: countText,
                    summaryLine: summaryLine,
                    isExpanded: isExpanded,
                    failureMessage: failureMessage,
                    onRetry: retryAction,
                    loadsItself: true
                ) {
                    EmptyView()
                } content: {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                        ForEach(openWorkSlots, id: \.self) { slot in
                            reportSlot(slot, hidesWhenEmpty: true) {
                                RunWorkPresentation.filterWorkReport(
                                    slot: slot, report: $0, isLive: isLive, isEnded: isEnded)
                            }
                        }

                        // Current work: photo processing (only when active or has photos), repair
                        // link, and filtered work slots (never `run.results` or execution IDs).
                        if showsPhotoProgress {
                            if let runSession {
                                RunPhotoProgressContent(
                                    runID: row.id, session: runSession, recovery: loads.runPhotoRecovery)
                            }
                            handoffRow(
                                label: "Review photo groups on web",
                                sectionKey: RecordSectionKey.Run.work
                            )
                        } else if let emptyPhotoBatchMessage {
                            Text(emptyPhotoBatchMessage)
                                .font(.subheadline)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityIdentifier("run.work.emptyPhotoBatch")
                        } else if photosFailed {
                            InlineLoadFailure(message: "Couldn’t load this run’s photos.") {
                                onChanged()
                            }
                            .accessibilityIdentifier("run.work.photosFailed")
                        }

                        if showsRepairLink {
                            handoffRow(
                                label: "Open browser repair on web",
                                sectionKey: RecordSectionKey.Run.work
                            )
                        }

                        ForEach(currentWorkSlots, id: \.self) { slot in
                            reportSlot(slot, hidesWhenEmpty: true) {
                                RunWorkPresentation.filterWorkReport(
                                    slot: slot, report: $0, isLive: isLive, isEnded: isEnded)
                            }
                        }

                        ForEach(workHandoffs) { handoff in
                            handoffRow(label: handoff.label, target: handoff.target)
                        }

                        if isStillLoading {
                            LoadingIndicator(label: "Loading run work")
                        }

                        if let outcome {
                            Text(outcome)
                                .font(.subheadline)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityIdentifier("run.work.outcome")
                        }
                    }
                }
            } else {
                // Notices published to the page's top slot leave no empty Work frame behind.
                Color.clear
                    .frame(width: 0, height: 0)
                    .accessibilityHidden(true)
            }
        }
    }

    @ViewBuilder
    private var runChildrenSection: some View {
        let count = section.count.flatMap { $0 > 0 ? ValueFormat.count($0) : nil }
        RecordPageSectionFrame(
            section: section,
            place: place,
            countText: count,
            summaryLine: count.map { "\($0) runs" },
            isExpanded: isExpanded,
            failureMessage: failureMessage,
            onRetry: retryAction,
            loadsItself: true
        ) {
            EmptyView()
        } content: {
            if let list = loads.runRelations["children"] {
                RecordPageList(
                    list: list, limit: section.rows, noun: "child runs",
                    empty: "No child runs were started by this run.", sectionID: section.id,
                    onShowAll: showAll
                ) { RunChildrenListView(rows: $0) }
            } else {
                LoadingIndicator(label: "Loading child runs")
            }
        }
    }

    /// The transcript itself is web-only; durable operations have their own `operations` section.
    private var runTraceSection: some View {
        RecordPageSectionFrame(
            section: section,
            place: place,
            countText: nil,
            summaryLine: "Agent transcript",
            isExpanded: isExpanded
        ) {
            EmptyView()
        } content: {
            handoffRow(
                label: "Open agent trace on web",
                sectionKey: RecordSectionKey.Run.trace
            )
        }
    }

    @ViewBuilder
    private var runTelemetrySection: some View {
        let declaredDraws = declaredSection?.draws ?? []
        let fieldKeys = declaredDraws.compactMap { output -> String? in
            guard output.hasPrefix("field:") else { return nil }
            return String(output.dropFirst("field:".count))
        }
        let telemetryBatch = reportBatch(for: .runDiagnostics)
        let hasDiagnostics =
            telemetryBatch?.presentation(for: .runDiagnostics)?.blocks.isEmpty == false
        let hasDebugLog =
            telemetryBatch?.presentation(for: .runImportDebugLog)?.blocks.isEmpty == false

        RecordPageSectionFrame(
            section: section,
            place: place,
            countText: countText,
            summaryLine: summaryLine,
            isExpanded: isExpanded,
            failureMessage: failureMessage,
            onRetry: retryAction,
            loadsItself: true
        ) {
            EmptyView()
        } content: {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if hasDiagnostics || telemetryBatch?.isLoaded != true {
                    reportSlot(
                        .runDiagnostics, hidesWhenEmpty: true,
                        transform: RunTelemetryPresentation.formatDiagnostics)
                }
                reportSlot(.runAiUsage)
                if hasDebugLog {
                    reportSlot(
                        .runImportDebugLog, hidesWhenEmpty: true,
                        transform: RunTelemetryPresentation.formatDiagnostics)
                }
                if let imageJobs = loads.runRelations["image-jobs"] {
                    RunImageJobsFoldView(list: imageJobs)
                }
                if !fieldKeys.isEmpty {
                    FieldsSectionView(
                        descriptor: descriptor,
                        row: row,
                        keys: fieldKeys,
                        exactKeys: true,
                        showsUnrecordedSummary: false,
                        showsFieldIcons: false
                    )
                }
            }
            .task {
                await loads.loadRunRelationIfNeeded("image-jobs", client: appModel.client)
            }
        }
    }

    private var firstReportSlot: ReportSlot? {
        guard let declared = declaredSection else { return nil }
        for output in declared.draws where output.hasPrefix("report:") {
            let rawSlot = String(output.dropFirst("report:".count))
            if !rawSlot.isEmpty {
                return ReportSlot(rawValue: rawSlot)
            }
        }
        return nil
    }

    private func handoffRow(label: String, sectionKey: RecordSectionKey) -> some View {
        handoffRow(label: label, target: .record(id: row.id, section: sectionKey))
    }

    private func handoffRow(label: String, target: WebHandoff.Target) -> some View {
        OpenOnWebButton(target: target) {
            HStack {
                Label(label, icon: .openInBrowser)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.interaction)
                Spacer(minLength: CubbyTokens.Space.sm)
                Image(.open)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("detail.handoff.\(descriptor.key.rawValue).\(section.id)")
    }

    @ViewBuilder
    private var customAddButton: some View {
        if let createAction = section.emptyActions.first(where: { $0.hasPrefix("create:") }) {
            Button {
                onAdd([createAction])
            } label: {
                Label("Add", icon: .add)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CubbyTokens.interaction)
            }
            .buttonStyle(.plain)
            .compactHitTarget()
            .accessibilityLabel("Add \(section.title.lowercased())")
            .accessibilityIdentifier("recordPage.custom.add.\(section.id)")
        }
    }

    // MARK: Connected

    @ViewBuilder
    private var connectedSection: some View {
        let views = connectedRecords?.preview?.views.filter { $0.totalCount > 0 } ?? []
        let total = views.reduce(0) { $0 + $1.totalCount }
        let countSummary: String? =
            total > 0
            ? "\(ValueFormat.count(total)) · \(ValueFormat.count(views.count)) \(views.count == 1 ? "type" : "types")"
            : nil
        RecordPageSectionFrame(
            section: section,
            place: place,
            countText: countSummary,
            summaryLine: countSummary,
            isExpanded: isExpanded,
            failureMessage: connectedRecords?.error,
            onRetry: connectedRecords.map { model in
                { @MainActor @Sendable in await model.refresh() }
            }
        ) {
            EmptyView()
        } content: {
            let sampleItems = views.flatMap { view in
                view.items.prefix(2).map { item in
                    RecordReference(
                        entity: item.target.entityKind,
                        id: item.target.entityId,
                        title: item.target.label,
                        imageURL: item.target.imageURL,
                        relationship: view.title
                    )
                }
            }
            let visibleItems = Array(sampleItems.prefix(8))
            if total == 0 {
                emptyLine("No direct connections outside existing sections.")
            } else {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    if !visibleItems.isEmpty {
                        WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                            ForEach(visibleItems, id: \.self) { ref in
                                RecordReferenceLink(ref: ref, style: .chip)
                                    .font(.caption)
                            }
                        }
                    }
                    Button {
                        onOpenConnections()
                    } label: {
                        Text("All \(ValueFormat.count(total)) →")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                    .buttonStyle(.plain)
                    .compactHitTarget()
                    .accessibilityIdentifier("recordPage.connected.all")
                }
            }
        }
    }

    // MARK: Photos (strip of 4 in side column with Show all, pairing originals and cutouts)

    @ViewBuilder
    private var photosSection: some View {
        let allPhotos = DetailHeroMedia.gallery(descriptor: descriptor, row: row)
        let summaryPhotos = DetailHeroMedia.summaryPhotos(
            gallery: allPhotos, descriptor: descriptor, row: row)
        let isStrip = place == .side
        let limit =
            isStrip
            ? (section.rows ?? DetailPagePlanner.Limits.photoStrip) : (section.rows ?? allPhotos.count)
        let shown = Array(allPhotos.prefix(limit))
        RecordPageSectionFrame(
            section: section,
            place: place,
            countText: allPhotos.isEmpty ? nil : ValueFormat.count(allPhotos.count),
            summaryLine: allPhotos.isEmpty ? nil : "\(ValueFormat.count(allPhotos.count)) photos",
            isExpanded: isExpanded
        ) {
            if !allPhotos.isEmpty && (allPhotos.count > limit || isStrip) {
                Button("Show all") {
                    onOpenPhotosSheet()
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(CubbyTokens.interaction)
                .buttonStyle(.plain)
                .compactHitTarget()
                .accessibilityIdentifier("recordPage.photos.showAll")
            }
        } content: {
            if shown.isEmpty {
                emptyLine("No photos yet.")
            } else if isStrip && !summaryPhotos.isEmpty {
                DetailPhotoGallery(photos: summaryPhotos, gallery: allPhotos)
            } else {
                let columns = Array(
                    repeating: GridItem(.flexible(), spacing: CubbyTokens.Space.sm),
                    count: 3
                )
                LazyVGrid(columns: columns, spacing: CubbyTokens.Space.sm) {
                    ForEach(shown) { photo in
                        Button {
                            selectedPhoto = PhotoSelection(id: photo.id)
                        } label: {
                            PhotoAttachmentImage(
                                photo: photo, renderedWidth: 140, contentMode: .fill
                            )
                            .aspectRatio(1, contentMode: .fill)
                            .frame(minWidth: 0, maxWidth: .infinity)
                            .background(CubbyTokens.well)
                            .clipShape(
                                RoundedRectangle(
                                    cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(
                                    cornerRadius: CubbyTokens.Radius.well, style: .continuous
                                )
                                .strokeBorder(
                                    CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Preview \(photo.filename)")
                    }
                }
                .photoPreviewPresentation(item: $selectedPhoto) { selection in
                    PhotoViewer(photos: allPhotos, selectedID: selection.id)
                }
            }
        }
    }

    // MARK: Documents

    @ViewBuilder
    private var documentsSection: some View {
        let docs = loads.documentAttachments(in: row)
        let held = HeldRows(limit: section.rows, total: docs.count)
        let shown = held.map { Array(docs.prefix($0.shown)) } ?? docs
        RecordPageSectionFrame(
            section: section,
            place: place,
            countText: docs.isEmpty ? nil : ValueFormat.count(docs.count),
            summaryLine: docs.isEmpty ? nil : "\(ValueFormat.count(docs.count)) documents",
            isExpanded: isExpanded
        ) {
            EmptyView()
        } content: {
            if shown.isEmpty {
                emptyLine("No documents yet.")
            } else {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    ForEach(shown.compactMap { $0["id"]?.stringValue }, id: \.self) { docID in
                        let doc = shown.first { $0["id"]?.stringValue == docID }
                        let title = doc?["filename"]?.stringValue ?? docID
                        if let urlString = doc?.recordValue("url")?.stringValue,
                            let url = URL(string: urlString)
                        {
                            Link(destination: url) {
                                Label(title, icon: .document)
                                    .font(.subheadline)
                                    .foregroundStyle(CubbyTokens.interaction)
                            }
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                        } else {
                            Label(title, icon: .document)
                                .font(.subheadline)
                                .foregroundStyle(CubbyTokens.foreground)
                        }
                    }
                    if let held {
                        HeldRowsFooter(
                            held: held, noun: "documents",
                            identifier: "recordPage.showAll.\(section.id)", onShowAll: showAll)
                    }
                }
            }
        }
    }

    // MARK: Activity

    @ViewBuilder
    private var activitySection: some View {
        RecordPageSectionFrame(
            section: section,
            place: place,
            countText: countText,
            summaryLine: summaryLine,
            isExpanded: isExpanded,
            failureMessage: failureMessage,
            onRetry: retryAction,
            loadsItself: true
        ) {
            EmptyView()
        } content: {
            let events = loads.activity.value ?? []
            if !events.isEmpty {
                DetailActivitySection(
                    events: events,
                    isLoadingMore: loads.loadingOlderActivity,
                    hasMore: loads.activityCursor != nil,
                    onLoadMore: {
                        Task { await loads.loadOlderActivity(client: appModel.client) }
                    }
                )
                if let error = loads.olderActivityError {
                    InlineLoadFailure(message: error) {
                        await loads.loadOlderActivity(client: appModel.client)
                    }
                }
            } else if loads.activity.value != nil && loads.activity.error == nil {
                emptyLine("No activity yet.")
            } else if loads.activity.error == nil {
                LoadingIndicator(label: "Loading activity")
            }
        }
    }

    // MARK: Helpers

    /// Opens this section's full view, for a list that says beside its rows how many it holds back.
    private var showAll: (() -> Void)? {
        section.viewAll == nil ? nil : { onOpenFullSection(section.id) }
    }

    /// The heading's way to the full view, for a body that cannot count what it leaves out.
    @ViewBuilder
    private var viewAllButton: some View {
        if section.viewAll != nil {
            Button("View all") {
                onOpenFullSection(section.id)
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(CubbyTokens.interaction)
            .buttonStyle(.plain)
            .compactHitTarget()
            .accessibilityLabel("View all \(section.title.lowercased())")
            .accessibilityIdentifier("recordPage.viewAll.\(section.id)")
        }
    }

    @ViewBuilder
    private func headerExplain(_ fieldKey: String?) -> some View {
        if let fieldKey, let field = descriptor.field(fieldKey), field.explanation != nil {
            FieldExplanationLabel(
                field: field,
                subject: subject,
                labelOverride: "",
                raw: row.raw,
                opensOnClick: true
            )
            .accessibilityLabel("Explain \(section.title)")
        }
    }

    private func emptyLine(_ text: String) -> some View {
        Text(text)
            .font(.subheadline)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The rows of one paged list as a section draws them. Only an answered read may say it is empty;
/// a failed first read or refresh is the frame's to draw, beside the rows this keeps.
struct RecordPageList<Rows: View>: View {
    let list: GenericEntityListModel
    /// The overview's cap; nil is the full view, which pages.
    let limit: Int?
    let noun: String
    let empty: String
    /// The section a capped list belongs to, naming its **Show all** control.
    var sectionID = ""
    /// Opens the full view of a list that holds rows back.
    var onShowAll: (() -> Void)? = nil
    /// Reorders the loaded rows before the overview takes its share.
    var arrange: ([EntityRow]) -> [EntityRow] = { $0 }
    var onLoadedMore: @MainActor () async -> Void = {}
    @ViewBuilder let rows: ([EntityRow]) -> Rows

    /// What the list may say in place of rows.
    enum Placeholder: Equatable { case loading, empty }

    static func placeholder(for list: GenericEntityListModel) -> Placeholder? {
        guard list.rows.isEmpty else { return nil }
        let load = DetailPagePlanner.ReadLoad.of(list)
        return switch load.state {
        case .pending: .loading
        case .error: nil
        case .empty, .ready: .empty
        }
    }

    var body: some View {
        switch Self.placeholder(for: list) {
        case .loading:
            LoadingIndicator(label: "Loading \(noun)")
        case .empty:
            Text(empty)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        case nil:
            if !list.rows.isEmpty {
                let held = HeldRows(limit: limit, total: list.listedCount)
                let arranged = arrange(list.rows)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    rows(held.map { Array(arranged.prefix($0.shown)) } ?? arranged)
                    if let held {
                        HeldRowsFooter(
                            held: held, noun: noun, identifier: "recordPage.showAll.\(sectionID)",
                            onShowAll: onShowAll)
                    }
                    if limit == nil { nextPage }
                }
            }
        }
    }

    @ViewBuilder private var nextPage: some View {
        if let error = list.nextPageError {
            InlineLoadFailure(message: error) { await loadMore() }
        } else if list.hasMore {
            Button("Load more") { Task { await loadMore() } }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(CubbyTokens.interaction)
                .buttonStyle(.plain)
                .frame(minHeight: CubbyTokens.hitTarget)
                .disabled(list.activity != .idle)
        }
    }

    private func loadMore() async {
        await list.loadNextPage()
        await onLoadedMore()
    }
}

// MARK: - Full Photo Gallery Sheet (Show all)

struct RecordPhotosSheet: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    @Environment(\.dismiss) private var dismiss
    @State private var selectedPhoto: Selection?
    @State private var showingImageChain = false

    private struct Selection: Identifiable {
        let id: String
        let cutout: Bool
    }

    var body: some View {
        let gallery = DetailHeroMedia.gallery(descriptor: descriptor, row: row)
        let summariesByID = Dictionary(
            DetailHeroMedia.summaryPhotos(gallery: gallery, descriptor: descriptor, row: row)
                .map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        NavigationStack {
            ScrollView {
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 140, maximum: 220), spacing: CubbyTokens.Space.sm)],
                    spacing: CubbyTokens.Space.sm
                ) {
                    ForEach(gallery) { photo in
                        let pair = summariesByID[photo.id]
                        if let cutoutURL = pair?.cutoutURL, cutoutURL != pair?.url {
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                HStack(alignment: .top, spacing: CubbyTokens.Space.xs) {
                                    pairedTile(
                                        photo: photo,
                                        useCutout: true,
                                        version: "Cutout · Derived",
                                        isCover: pair?.isCover == true && pair?.cutoutIsCover == true
                                    )
                                    pairedTile(
                                        photo: photo,
                                        useCutout: false,
                                        version: "Original",
                                        isCover: pair?.isCover == true && pair?.cutoutIsCover == false
                                    )
                                }
                                .padding(CubbyTokens.Space.xs)
                                .background(
                                    CubbyTokens.well,
                                    in: RoundedRectangle(
                                        cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                                )
                                Text(photo.ownerLabel ?? photo.filename)
                                    .font(.caption)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                        } else {
                            Button {
                                selectedPhoto = Selection(id: photo.id, cutout: false)
                            } label: {
                                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                    PhotoAttachmentImage(photo: photo, renderedWidth: 160, contentMode: .fill)
                                        .aspectRatio(1, contentMode: .fill)
                                        .background(CubbyTokens.well)
                                        .clipShape(
                                            RoundedRectangle(
                                                cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                                        )
                                        .overlay(
                                            RoundedRectangle(
                                                cornerRadius: CubbyTokens.Radius.well, style: .continuous
                                            )
                                            .strokeBorder(
                                                CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
                                    Text(photo.ownerLabel ?? photo.filename)
                                        .font(.caption)
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(CubbyTokens.Space.md)
            }
            .background(CubbyTokens.canvas)
            .navigationTitle("Photos (\(ValueFormat.count(gallery.count)))")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                if row.imageURL != nil && descriptor.key != .image {
                    ToolbarItem(placement: .automatic) {
                        Button("Why this cover") {
                            showingImageChain = true
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .photoPreviewPresentation(item: $selectedPhoto) { selection in
                PhotoViewer(photos: gallery, selectedID: selection.id, initialCutout: selection.cutout)
            }
            .sheet(isPresented: $showingImageChain) {
                NavigationStack {
                    DisplayImageChainView(subject: EntityRef(entity: descriptor.key, id: row.id)) {
                        showingImageChain = false
                    }
                    .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
                }
            }
        }
        #if os(macOS)
            .frame(minWidth: 520, idealWidth: 640, minHeight: 420, idealHeight: 540)
        #endif
    }

    @ViewBuilder
    private func pairedTile(
        photo: PhotoAttachment,
        useCutout: Bool,
        version: String,
        isCover: Bool
    ) -> some View {
        let source: PhotoAttachment.Source =
            if useCutout {
                photo.transparentURL.map { .remote($0) } ?? photo.source
            } else {
                photo.originalURL.map { .remote($0) } ?? photo.source
            }
        let asset = PhotoAttachment(
            id: photo.id,
            filename: photo.filename,
            source: source,
            isCover: isCover
        )
        Button {
            selectedPhoto = Selection(id: photo.id, cutout: useCutout)
        } label: {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                PhotoAttachmentImage(photo: asset, renderedWidth: 120, contentMode: .fit)
                    .aspectRatio(1, contentMode: .fit)
                    .frame(maxWidth: .infinity)
                    .background(CubbyTokens.canvas)
                    .overlay(alignment: .topLeading) {
                        if isCover {
                            Text("Cover")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, CubbyTokens.Space.xs)
                                .padding(.vertical, CubbyTokens.Space.xs)
                                .background(CubbyTokens.well, in: Capsule())
                                .padding(CubbyTokens.Space.xs)
                        }
                    }
                    .clipShape(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                    )
                Text(version)
                    .font(.caption2)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(photo.filename), \(version)\(isCover ? ", Cover" : "")")
    }
}

// MARK: - Compact 44pt hit target helper

extension View {
    /// Expands compact header/inline controls to the platform hit target (44pt on iOS, 24pt on
    /// Mac) without inflating the visible row height, using negative vertical layout margin on iOS.
    func compactHitTarget() -> some View {
        self
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
            #if os(iOS)
                .padding(.vertical, -CubbyTokens.Space.sm)
            #endif
    }
}

// MARK: - Similar Records (last card in facts column / All details)

/// Similar records for entities that declare relatedness signals. Hidden entirely when empty or
/// unavailable; capped at `previewLimit` rows with a control to show the rest.
struct SimilarRecordsCard: View {
    let subject: EntityRef
    @Environment(AppModel.self) private var appModel
    @Environment(\.detailRefreshToken) private var detailRefreshToken
    @State private var group: RecommendationWorkbenchOut?
    @State private var visibleCount = Self.previewLimit

    static let previewLimit = 3

    var body: some View {
        let items = group?.items ?? []
        Group {
            if !items.isEmpty {
                SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                        AttributeLabel("Similar", icon: .overlap)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(CubbyTokens.foreground)
                            .accessibilityAddTraits(.isHeader)
                        Text(ValueFormat.count(items.count))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        Spacer(minLength: 0)
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        let shown = Array(items.prefix(visibleCount))
                        ForEach(Array(shown.enumerated()), id: \.element.shortcode) { index, proposal in
                            if index > 0 {
                                Separator()
                            }
                            NavigationLink(
                                value: Route.entityDetail(proposal.entity, id: proposal.shortcode)
                            ) {
                                CompactEntityRow(
                                    title: proposal.title,
                                    symbol: EntityCatalog[proposal.entity].icon
                                ) {
                                    Text(
                                        proposal.evidence.map { evidence in
                                            evidence.detail.map { "\(evidence.signal): \($0)" }
                                                ?? evidence.signal
                                        }.joined(separator: " · ")
                                    )
                                } rail: {
                                    if proposal.score > 0 {
                                        Text("\(Int((proposal.score * 100).rounded()))%")
                                            .font(.cubbyData)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .accessibilityIdentifier("recordPage.similar.\(proposal.shortcode)")
                        }
                    }
                    if items.count > visibleCount {
                        let remaining = items.count - visibleCount
                        Button("Show \(ValueFormat.count(remaining)) more") {
                            visibleCount = items.count
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(CubbyTokens.interaction)
                        .buttonStyle(.plain)
                        .compactHitTarget()
                        .accessibilityIdentifier("recordPage.similar.showAll")
                    }
                }
                .accessibilityIdentifier("recordPage.similar")
            }
        }
        .task(id: "\(subject.entity.rawValue):\(subject.id):\(detailRefreshToken)") {
            visibleCount = Self.previewLimit
            await load()
        }
    }

    private func load() async {
        do {
            let document = try await appModel.client.relatedness(for: subject)
            guard !Task.isCancelled else { return }
            group = document
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "recordPage.relatedness")
        }
    }
}
