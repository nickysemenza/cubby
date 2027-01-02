import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// `resources.<entity>.timeline` rendered as list/form sections: lifecycle rows first (one
/// interval bar per record, dashed where the server is not confident, milestones as dots), then
/// one section per date group whose events link to the records they name. The host supplies the
/// `List`/`Form`; the same view serves a list's timeline view and a detail's timeline section.
package struct EntityTimelineView: View {
    let timeline: EntityTimelineOut
    /// Section title above the first section, when the host does not label it.
    var title: String? = nil
    var query: EntityTimelineQuery? = nil
    var isLoading: Bool = false
    var onQueryChange: ((EntityTimelineQuery) -> Void)? = nil

    package init(
        timeline: EntityTimelineOut,
        title: String? = nil,
        query: EntityTimelineQuery? = nil,
        isLoading: Bool = false,
        onQueryChange: ((EntityTimelineQuery) -> Void)? = nil
    ) {
        self.timeline = timeline
        self.title = title
        self.query = query
        self.isLoading = isLoading
        self.onQueryChange = onQueryChange
    }

    private var pageCount: Int {
        max(1, Int(ceil(Double(timeline.meta.totalCount) / Double(max(1, timeline.meta.pageSize)))))
    }

    package var body: some View {
        if let query, let onQueryChange {
            Section {
                TimelineControlsBar(query: query, isLoading: isLoading, onChange: onQueryChange)
            }
        }
        if let rows = timeline.rows, !rows.isEmpty {
            Section(title ?? "Lifecycles") {
                let extent = Self.extent(of: timeline)
                ForEach(rows) { row in
                    LifecycleRowView(row: row, extent: extent)
                }
            }
        }
        if !timeline.stats.isEmpty {
            Section {
                ForEach(timeline.stats, id: \.key) { stat in
                    LabeledContent(stat.label) {
                        Text(stat.value).font(.cubbyData)
                    }
                }
            }
        }
        if timeline.groups.isEmpty && (timeline.rows ?? []).isEmpty {
            if let title, !title.isEmpty {
                Section(title) {
                    Text("No events").foregroundStyle(.secondary)
                }
            } else {
                Section {
                    Text("No events").foregroundStyle(.secondary)
                }
            }
        }
        ForEach(timeline.groups, id: \.key) { group in
            Section {
                ForEach(group.events) { event in
                    if case .value(.some(let link)) = event.link, let key = EntityKey(rawValue: link.entity) {
                        NavigationLink(value: Route.entityDetail(key, id: link.id)) {
                            TimelineEventRow(event: event)
                        }
                        .modifier(RecordReferenceMenu(ref: RecordReference(entity: key, id: link.id)))
                    } else {
                        TimelineEventRow(event: event)
                    }
                }
            } header: {
                HStack {
                    if let date = group.date {
                        DateDisplay(date.rawValue)
                    } else {
                        Text("Date unknown")
                    }
                    if case .value(.some(let label)) = group.label {
                        if case .value(.some(let link)) = group.link,
                            let key = EntityKey(rawValue: link.entity)
                        {
                            Text("·")
                            RecordReferenceLink(ref: RecordReference(entity: key, id: link.id, title: label))
                        } else {
                            Text("· \(label)")
                        }
                    }
                }
            }
        }
        if let query, let onQueryChange, pageCount > 1 || timeline.meta.pageIndex > 0 {
            Section {
                TimelinePagerRow(
                    meta: timeline.meta,
                    pageCount: pageCount,
                    isLoading: isLoading
                ) { nextPage in
                    var updated = query
                    updated.pageIndex = max(0, nextPage)
                    onQueryChange(updated)
                }
            }
        }
        if !timeline.notes.isEmpty {
            Section {
                ForEach(timeline.notes, id: \.self) { note in
                    Text(note).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    /// The day span every lifecycle bar is scaled against: the server's `extent`, else the rows'.
    static func extent(of timeline: EntityTimelineOut) -> ClosedRange<Date> {
        if let extent = timeline.extent, let from = extent.from.date(), let to = extent.to.date(), from <= to
        {
            return from...to
        }
        let days = (timeline.rows ?? []).flatMap { row in
            row.intervals.flatMap { [$0.start.date(), $0.end.valueIfPresent??.date()] }
                + row.markers.map { $0.date.date() }
        }.compactMap { $0 }
        let from = days.min() ?? .now
        let to = max(days.max() ?? .now, .now)
        return from...max(from, to)
    }
}

private struct TimelineEventRow: View {
    let event: EntityTimelineEvent

    private var displayKind: String {
        if event.kind.hasPrefix("field:"), case .value(.some(let label)) = event.detail {
            return label
        }
        return Self.kindLabel(event.kind)
    }

    static func kindLabel(_ kind: String) -> String {
        if let label = SharedConstants.entityTimelineKindLabels[kind] { return label }
        return kind.hasPrefix("field:") ? String(kind.dropFirst("field:".count)) : kind
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            StatusPill(text: displayKind)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(event.label).font(.cubbyBody)
                if case .value(.some(let detail)) = event.detail, detail != displayKind {
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
                if let source = event.source {
                    Label(source.label, icon: source.symbol)
                        .font(.caption).foregroundStyle(.secondary)
                        .accessibilityLabel("Source: \(source.label)")
                }
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            amount
        }
        .frame(minHeight: CubbyTokens.touchTarget)
        .accessibilityElement(children: .combine)
    }

    /// `amount` is signed USD by contract (an Expense cost; negative is money recovered), never an
    /// inventory quantity. Same shapes as web's `Amount`: absent draws nothing, null says unknown.
    @ViewBuilder
    private var amount: some View {
        switch event.amount {
        case .absent:
            EmptyView()
        case .value(.none):
            Text("Amount unknown").font(.caption).foregroundStyle(.secondary)
        case .value(.some(let value)) where value < 0:
            Text("\(ValueFormat.currency(-value)) recovered")
                .font(.cubbyData)
                .foregroundStyle(CubbyTokens.positive)
        case .value(.some(let value)):
            Text(ValueFormat.currency(value))
                .font(.cubbyData)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

/// One record's intervals as bars on a shared day axis; `confident: false` draws dashed.
private struct LifecycleRowView: View {
    let row: EntityTimelineRow
    let extent: ClosedRange<Date>

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(spacing: CubbyTokens.Space.sm) {
                MediaCover(
                    url: row.imageUrl.valueIfPresent.flatMap { $0 }.flatMap(URL.init(string:)), size: 28)
                Text(row.name).font(.cubbyLabel).lineLimit(1)
                Spacer()
                Text(span).font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
            Canvas { context, size in
                let track = Path(
                    roundedRect: CGRect(x: 0, y: size.height / 2 - 1, width: size.width, height: 2),
                    cornerRadius: 1)  // token-ok: micro-geometry corner radius smaller than chip token
                context.fill(track, with: .color(CubbyTokens.hairline))
                for interval in row.intervals {
                    guard let start = interval.start.date() else { continue }
                    let end = interval.end.valueIfPresent??.date() ?? .now
                    let x0 = position(start, in: size.width)
                    let x1 = max(x0 + 3, position(end, in: size.width))
                    let bar = Path(
                        roundedRect: CGRect(x: x0, y: size.height / 2 - 5, width: x1 - x0, height: 10),
                        cornerRadius: CubbyTokens.Radius.chip)
                    if interval.confident {
                        context.fill(bar, with: .color(CubbyTokens.interaction))
                    } else {
                        context.stroke(
                            bar, with: .color(CubbyTokens.interaction),
                            style: StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
                    }
                }
                for marker in row.markers {
                    guard let day = marker.date.date() else { continue }
                    let x = position(day, in: size.width)
                    let dot = Path(ellipseIn: CGRect(x: x - 4, y: size.height / 2 - 4, width: 8, height: 8))
                    context.fill(dot, with: .color(CubbyTokens.foreground))
                }
            }
            .frame(height: 20)
            .accessibilityLabel("\(row.name): \(accessibilitySummary)")
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private func position(_ date: Date, in width: CGFloat) -> CGFloat {
        let total = extent.upperBound.timeIntervalSince(extent.lowerBound)
        guard total > 0 else { return width / 2 }
        let fraction = date.timeIntervalSince(extent.lowerBound) / total
        return CGFloat(min(max(fraction, 0), 1)) * width
    }

    private var span: String {
        guard let first = row.intervals.first?.start.rawValue,
            let start = DatePresentation.format(day: first, as: .dateShort)
        else { return "" }
        guard let last = row.intervals.last?.end.valueIfPresent??.rawValue,
            let end = DatePresentation.format(day: last, as: .dateShort)
        else { return "\(start) →" }
        return "\(start) – \(end)"
    }

    private var accessibilitySummary: String {
        let intervals = row.intervals.map { interval in
            let confidence = interval.confident ? "" : ", unconfirmed"
            let start = ValueFormat.plainDate(interval.start.rawValue)
            let end = (interval.end.valueIfPresent??.rawValue).map(ValueFormat.plainDate) ?? "now"
            return "\(start) to \(end)\(confidence)"
        }
        let markers = row.markers.map { "Milestone on \(ValueFormat.plainDate($0.date.rawValue))" }
        return (intervals + markers).joined(separator: "; ")
    }
}

/// Optional From / To date bounds and sort order for a timeline.
private struct TimelineControlsBar: View {
    let query: EntityTimelineQuery
    let isLoading: Bool
    let onChange: (EntityTimelineQuery) -> Void

    private static var householdCalendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        return calendar
    }

    private func date(from plain: String?) -> Date? {
        guard let plain, !plain.isEmpty else { return nil }
        return HouseholdDay.date(from: plain)
    }

    var body: some View {
        let fromDate = date(from: query.from)
        let toDate = date(from: query.to)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                boundControl(
                    label: "From",
                    selected: fromDate,
                    minDate: nil,
                    maxDate: toDate,
                    initialValue: { query.initialFromDate() }
                ) { newValue in
                    onChange(query.settingFrom(newValue))
                }
                boundControl(
                    label: "To",
                    selected: toDate,
                    minDate: fromDate,
                    maxDate: nil,
                    initialValue: { query.initialToDate() }
                ) { newValue in
                    onChange(query.settingTo(newValue))
                }
                Picker(
                    "Order",
                    selection: Binding(
                        get: { query.order ?? .desc },
                        set: { order in
                            var next = query
                            next.order = order
                            next.pageIndex = 0
                            onChange(next)
                        }
                    )
                ) {
                    ForEach(EntityTimelineQuery.Order.allCases, id: \.self) { order in
                        Text(order.label).tag(order)
                    }
                }
                .pickerStyle(.menu)
                .labelsHidden()
                .disabled(isLoading)
                if query.from != nil || query.to != nil {
                    Button {
                        var next = query
                        next.from = nil
                        next.to = nil
                        next.pageIndex = 0
                        onChange(next)
                    } label: {
                        Text("Clear dates")
                            .font(.caption)
                            .frame(minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .disabled(isLoading)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("timeline.controls")
    }

    @ViewBuilder
    private func boundControl(
        label: String,
        selected: Date?,
        minDate: Date?,
        maxDate: Date?,
        initialValue: @escaping () -> String,
        onUpdate: @escaping (String?) -> Void
    ) -> some View {
        if let selected {
            let binding = Binding<Date>(
                get: { selected },
                set: { onUpdate(HouseholdDay.string(for: $0)) }
            )
            HStack(spacing: CubbyTokens.Space.xs) {
                Group {
                    if let minDate {
                        DatePicker(label, selection: binding, in: minDate..., displayedComponents: .date)
                    } else if let maxDate {
                        DatePicker(label, selection: binding, in: ...maxDate, displayedComponents: .date)
                    } else {
                        DatePicker(label, selection: binding, displayedComponents: .date)
                    }
                }
                .datePickerStyle(.compact)
                .environment(\.calendar, Self.householdCalendar)
                .environment(\.timeZone, HouseholdDay.timeZone)
                .font(.caption)
                .disabled(isLoading)
                Button {
                    onUpdate(nil)
                } label: {
                    Image(.remove)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear \(label.lowercased()) date")
                .disabled(isLoading)
            }
        } else {
            Button {
                onUpdate(initialValue())
            } label: {
                Text("\(label)…")
                    .font(.caption)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.bordered)
            #if os(macOS)
                .controlSize(.small)
            #endif
            .disabled(isLoading)
        }
    }
}

/// Page indicator and Previous / Next controls for multi-page timelines.
private struct TimelinePagerRow: View {
    let meta: EntityTimelineMeta
    let pageCount: Int
    let isLoading: Bool
    let onPageChange: (Int) -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    pageLabel
                    HStack(spacing: CubbyTokens.Space.sm) {
                        pagerButtons
                    }
                }
            } else {
                HStack(spacing: CubbyTokens.Space.sm) {
                    pageLabel
                    Spacer(minLength: CubbyTokens.Space.sm)
                    pagerButtons
                }
            }
        }
        .frame(minHeight: CubbyTokens.hitTarget)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("timeline.pager")
    }

    private var pageLabel: some View {
        Text(
            "Page \(ValueFormat.count(meta.pageIndex + 1)) of \(ValueFormat.count(pageCount)) (\(ValueFormat.count(meta.totalCount)) records)"
        )
        .font(.caption.monospacedDigit())
        .foregroundStyle(CubbyTokens.graphiteSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private var pagerButtons: some View {
        if isLoading {
            LoadingIndicator.spinner(label: "Loading page", hiddenFromAccessibility: true)
        }
        Button {
            onPageChange(meta.pageIndex - 1)
        } label: {
            Text("Previous")
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.bordered)
        #if os(macOS)
            .controlSize(.small)
        #endif
        .disabled(isLoading || meta.pageIndex <= 0)
        .accessibilityIdentifier("timeline.pager.previous")
        Button {
            onPageChange(meta.pageIndex + 1)
        } label: {
            Text("Next")
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.bordered)
        #if os(macOS)
            .controlSize(.small)
        #endif
        .disabled(isLoading || meta.pageIndex + 1 >= pageCount)
        .accessibilityIdentifier("timeline.pager.next")
    }
}
