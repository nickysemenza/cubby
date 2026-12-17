import Charts
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

struct HealthMeasurementDetailView: View {
    @Environment(AppModel.self) private var model

    let type: String
    let member: LedgerPartyShortcode
    let coverage: HealthStatusCoverageItem?
    let check: HealthStatusChecksItem?
    let liveType: HealthLiveTypeSnapshot?
    let connected: Bool
    let isActiveType: Bool

    @State private var range: HealthDayRange = .thirty
    @State private var samples: [HealthPageSamplesItem] = []
    @State private var more = true
    @State private var cursor: String?
    @State private var loadingSamples = false
    @State private var samplesFailed = false

    private var title: String {
        HealthPresentation.measurementTitle(type)
    }

    private var rowState: HealthMeasurementRowState {
        HealthMeasurementRowState(
            type: type,
            connected: connected,
            isActiveType: isActiveType,
            coverage: coverage,
            check: check,
            liveType: liveType
        )
    }

    var body: some View {
        List {
            if HealthPresentation.supportsSeriesChart(type) {
                Section {
                    HealthSeriesChartSection(
                        type: type,
                        title: title,
                        member: member,
                        coverage: coverage,
                        range: $range
                    )
                    .sunroomRowOnPhone()
                } header: {
                    Text("Trend")
                }
            }

            coverageSection

            Section {
                if samples.isEmpty && loadingSamples {
                    LoadingIndicator(label: "Loading readings")
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, CubbyTokens.Space.sm)
                        .sunroomRowOnPhone()
                } else if samples.isEmpty && samplesFailed {
                    InlineLoadFailure(
                        message: "Couldn’t load readings for this measurement.",
                        isRetrying: loadingSamples
                    ) {
                        await loadSamples()
                    }
                    .sunroomRowOnPhone()
                } else if samples.isEmpty {
                    Text("No samples returned.")
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .sunroomRowOnPhone()
                } else {
                    ForEach(samples, id: \.uuid) { sample in
                        NavigationLink {
                            HealthReadingDetailView(type: type, member: member, sample: sample)
                        } label: {
                            HealthSampleRow(sample: sample)
                        }
                        .sunroomRowOnPhone()
                    }

                    if loadingSamples {
                        LoadingIndicator(label: "Loading older readings")
                            .frame(maxWidth: .infinity, alignment: .center)
                            .sunroomRowOnPhone()
                    } else if samplesFailed {
                        InlineLoadFailure(
                            message: "Couldn’t load older readings.",
                            isRetrying: loadingSamples
                        ) {
                            await loadSamples()
                        }
                        .sunroomRowOnPhone()
                    } else if more {
                        Button("Load older") {
                            Task { await loadSamples() }
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .sunroomRowOnPhone()
                    }
                }
            } header: {
                Text("Readings")
            } footer: {
                Text("Newest first · Original sources preserved")
            }
        }
        .sunroomListCanvas()
        .cubbyScreen()
        .navigationTitle(title)
        .task(id: "\(member)|\(type)") {
            samples = []
            cursor = nil
            more = true
            samplesFailed = false
            await loadSamples()
        }
    }

    @ViewBuilder private var coverageSection: some View {
        let count = Int((coverage?.count ?? 0).rounded())
        Section("Archive coverage") {
            LabeledContent("Status") {
                HStack(spacing: CubbyTokens.Space.xs) {
                    if rowState.isSyncing {
                        ProgressView().controlSize(.small).accessibilityHidden(true)
                    }
                    StatusPill(text: rowState.label, tone: rowState.tone)
                }
            }
            .sunroomRowOnPhone()

            LabeledContent("Samples") {
                Text(count, format: .number)
                    .font(.cubbyData)
                    .foregroundStyle(CubbyTokens.foreground)
            }
            .sunroomRowOnPhone()

            if let earliest = coverage?.earliest {
                LabeledContent("Oldest sample") {
                    Text(DatePresentation.format(earliest, as: .dateShort))
                        .font(.cubbyData)
                        .foregroundStyle(CubbyTokens.foreground)
                }
                .sunroomRowOnPhone()
            }

            if let latest = coverage?.latest {
                LabeledContent("Latest sample") {
                    Text(DatePresentation.format(latest, as: .dateShort))
                        .font(.cubbyData)
                        .foregroundStyle(CubbyTokens.foreground)
                }
                .sunroomRowOnPhone()
            }

            if let checkedAt = rowState.checkedAt {
                LabeledContent("Last checked") {
                    DateDisplay(date: checkedAt, compact: true)
                        .font(.subheadline)
                }
                .sunroomRowOnPhone()
            }

            if let earliestAuthorized = rowState.earliestAuthorized {
                LabeledContent("Authorized from") {
                    Text(DatePresentation.format(earliestAuthorized, as: .dateShort))
                        .font(.cubbyData)
                        .foregroundStyle(CubbyTokens.warningInk)
                }
                .sunroomRowOnPhone()
            }
        }
    }

    private func loadSamples() async {
        guard !loadingSamples else { return }
        loadingSamples = true
        defer { loadingSamples = false }
        do {
            let page = try await model.client.browseHealth(
                .init(member: member, type: type, cursor: cursor)
            )
            guard !Task.isCancelled else { return }
            samples.append(contentsOf: page.samples)
            cursor = page.nextCursor
            more = cursor != nil
            samplesFailed = false
        } catch {
            if !Task.isCancelled { samplesFailed = true }
        }
    }
}

private struct HealthSeriesChartSection: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let type: String
    let title: String
    let member: LedgerPartyShortcode
    let coverage: HealthStatusCoverageItem?
    @Binding var range: HealthDayRange

    @State private var series: HealthSeriesOut?
    @State private var loadedRange: HealthDayRange?
    @State private var loading = false
    @State private var failed = false
    @State private var selection = MarkSelection()

    private struct ChartPoint: Identifiable, Equatable {
        let id: String
        let day: String
        let date: Date
        let rawValue: Double
        let displayValue: Double
    }

    private var points: [ChartPoint] {
        guard let series else { return [] }
        return series.points.compactMap { item in
            guard item.value.isFinite, let date = HouseholdDay.date(from: item.day) else { return nil }
            return ChartPoint(
                id: item.day,
                day: item.day,
                date: date,
                rawValue: item.value,
                displayValue: HealthPresentation.displayNumericValue(item.value, unit: series.unit)
            )
        }
        .sorted { $0.date < $1.date }
    }

    private var selectedPoint: ChartPoint? {
        selection.active.flatMap { id in points.first { $0.id == id } }
    }

    private func nearestPoint(to date: Date) -> ChartPoint? {
        points.min {
            abs($0.date.timeIntervalSince(date)) < abs($1.date.timeIntervalSince(date))
        }
    }

    private func spoken(_ id: String?) -> String {
        guard let point = points.first(where: { $0.id == id }) ?? points.last else { return "No data" }
        let value = HealthPresentation.formatValue(point.rawValue, unit: series?.unit)
        let day = DatePresentation.format(point.date, as: .dateShort)
        return id == nil ? "Latest \(value), \(day)" : "\(day), \(value)"
    }

    private var yDomain: ClosedRange<Double> {
        let values = points.map(\.displayValue)
        guard let minVal = values.min(), let maxVal = values.max() else { return 0...1 }
        if minVal == maxVal {
            let pad = max(abs(minVal) * 0.1, 1.0)
            let lower = minVal >= 0 ? max(0, minVal - pad) : minVal - pad
            return lower...(maxVal + pad)
        }
        let span = maxVal - minVal
        let pad = span * 0.16
        let lower = minVal >= 0 ? max(0, minVal - pad) : minVal - pad
        return lower...(maxVal + pad)
    }

    private var displayUnit: String {
        HealthPresentation.readableUnit(series?.unit)
    }

    private var statsSummary: String? {
        guard !points.isEmpty else { return nil }
        let rawValues = points.map(\.rawValue)
        guard let minRaw = rawValues.min(), let maxRaw = rawValues.max() else { return nil }
        let unit = series?.unit
        let dayLabel = points.count == 1 ? "1 day" : "\(points.count) days"
        if points.count == 1 {
            return dayLabel
        }
        return
            "\(dayLabel) · Range \(HealthPresentation.formatValue(minRaw, unit: unit)) – \(HealthPresentation.formatValue(maxRaw, unit: unit))"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ChoiceStrip("Day range", selection: $range, options: HealthDayRange.choiceOptions)

            if loading && series == nil {
                LoadingIndicator(label: "Loading \(range.accessibilityTitle)")
                    .frame(maxWidth: .infinity, minHeight: chartHeight, alignment: .center)
            } else if failed && series == nil {
                InlineLoadFailure(
                    message: "Couldn’t load the \(range.accessibilityTitle) trend.",
                    isRetrying: loading
                ) {
                    await loadSeries()
                }
            } else if points.isEmpty {
                emptyRangeNote
            } else {
                headerReadout
                chartView
                    // Keep axis labels apart on compact phones. The readout and VoiceOver retain full values.
                    .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                if let label = series?.label, !label.isEmpty {
                    Text(label)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if points.count == 1 {
                    Text(
                        "One day recorded in this range. A trend line appears once two or more days have readings."
                    )
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .task(id: "\(member)|\(type)|\(range.rawValue)") {
            selection.release()
            if loadedRange != range {
                series = nil
            }
            await loadSeries()
        }
    }

    private var chartHeight: CGFloat {
        dynamicTypeSize.isAccessibilitySize ? 220 : 188
    }

    @ViewBuilder private var headerReadout: some View {
        let active = selectedPoint ?? points.last
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                primaryReadout(active)
                Spacer(minLength: CubbyTokens.Space.sm)
                if let active {
                    readoutDate(active, isSelected: selectedPoint != nil)
                }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                primaryReadout(active)
                if let active {
                    readoutDate(active, isSelected: selectedPoint != nil)
                }
            }
        }
        if let statsSummary, selectedPoint == nil {
            Text(statsSummary)
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    @ViewBuilder private func primaryReadout(_ point: ChartPoint?) -> some View {
        if let point {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Text(HealthPresentation.formatValue(point.rawValue, unit: series?.unit))
                    .font(.title2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.foreground)
                if selectedPoint == nil {
                    Text("latest")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        }
    }

    private func readoutDate(_ point: ChartPoint, isSelected: Bool) -> some View {
        Text(DatePresentation.format(point.date, as: isSelected ? .weekdayMonthDay : .dateShort))
            .font(.caption.monospacedDigit())
            .foregroundStyle(isSelected ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary)
    }

    private var chartView: some View {
        Chart {
            if points.count >= 2 {
                ForEach(points) { point in
                    AreaMark(
                        x: .value("Date", point.date, unit: .day),
                        yStart: .value("Baseline", yDomain.lowerBound),
                        yEnd: .value(title, point.displayValue)
                    )
                    .foregroundStyle(
                        LinearGradient(
                            colors: [
                                CubbyTokens.interaction.opacity(0.14), CubbyTokens.interaction.opacity(0.0),
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                    .interpolationMethod(.linear)
                    .accessibilityHidden(true)

                    LineMark(
                        x: .value("Date", point.date, unit: .day),
                        y: .value(title, point.displayValue)
                    )
                    .foregroundStyle(CubbyTokens.interaction)
                    .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                    .interpolationMethod(.linear)
                    .accessibilityHidden(true)
                }
            }

            if let selected = selectedPoint {
                RuleMark(x: .value("Selected date", selected.date, unit: .day))
                    .foregroundStyle(CubbyTokens.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .accessibilityHidden(true)
            }

            ForEach(points) { point in
                let isSelected = selectedPoint?.id == point.id
                PointMark(
                    x: .value("Date", point.date, unit: .day),
                    y: .value(title, point.displayValue)
                )
                .symbolSize(isSelected ? 76 : (points.count > 45 ? 18 : 30))
                .foregroundStyle(CubbyTokens.interaction)
                .accessibilityLabel(DatePresentation.format(point.date, as: .dateShort))
                .accessibilityValue(HealthPresentation.formatValue(point.rawValue, unit: series?.unit))
            }
        }
        .chartYScale(domain: yDomain)
        // The shared reading grammar: a pointer or drag previews, a tap locks, arrows step.
        .chartOverlay { proxy in
            GeometryReader { geometry in
                Color.clear.markReading(
                    $selection, ids: points.map(\.id),
                    label: "\(title), \(range.accessibilityTitle) trend", spoken: spoken,
                    locate: { location, _ in
                        let origin = proxy.plotFrame.map { geometry[$0].minX } ?? 0
                        return proxy.value(atX: location.x - origin, as: Date.self)
                            .flatMap(nearestPoint)?.id
                    })
            }
        }
        .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: dynamicTypeSize.isAccessibilitySize ? 3 : 4)) {
                value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                    .foregroundStyle(CubbyTokens.hairline)
                if let date = value.as(Date.self) {
                    AxisValueLabel {
                        Text(DatePresentation.format(date, as: .monthDay))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                    .foregroundStyle(CubbyTokens.hairline)
                if let number = value.as(Double.self) {
                    AxisValueLabel {
                        Text(
                            displayUnit == "%"
                                ? "\(HealthPresentation.formatNumber(number))%"
                                : HealthPresentation.formatNumber(number)
                        )
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        }
        .frame(height: chartHeight)
        .accessibilityLabel("\(title), \(range.accessibilityTitle) chart")
        .accessibilityHint(series?.label ?? "")
    }

    private var emptyRangeNote: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Label("No readings in the last \(range.accessibilityTitle)", icon: .trend)
                .font(.cubbyTitle)
                .foregroundStyle(CubbyTokens.foreground)
            if let latest = coverage?.latest {
                Text(
                    "Latest archived sample is from \(DatePresentation.format(latest, as: .dateShort)). Try a wider range or browse readings below."
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            } else {
                Text("Daily points appear here once numeric samples arrive from Apple Health.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .padding(.vertical, CubbyTokens.Space.sm)
    }

    private func loadSeries() async {
        loading = true
        failed = false
        defer { loading = false }
        let requestedRange = range
        do {
            let result = try await model.client.healthSeries(
                .init(member: member, type: type, days: requestedRange.rawValue)
            )
            guard !Task.isCancelled, requestedRange == range else { return }
            series = result
            loadedRange = requestedRange
        } catch {
            if !Task.isCancelled, requestedRange == range { failed = true }
        }
    }
}

private struct HealthSampleRow: View {
    let sample: HealthPageSamplesItem

    private var sampleLabel: String? {
        if case .value(let label?) = sample.label, !label.isEmpty {
            return label
        }
        return nil
    }

    private var duration: String? {
        HealthPresentation.formatDuration(start: sample.start, end: sample.end)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                if let value = sample.value {
                    Text(HealthPresentation.formatValue(value, unit: sample.unit))
                        .font(.cubbyData.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                } else if let sampleLabel {
                    Text(sampleLabel)
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                } else {
                    Text("Recorded sample")
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                if let duration {
                    Text(duration)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }

            if sample.value != nil, let sampleLabel {
                Text(sampleLabel)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }

            Text(
                "\(DatePresentation.absolute(sample.start)) · \(HealthPresentation.readableSource(sample.source))"
            )
            .font(.caption.monospacedDigit())
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .padding(.vertical, 2)
    }
}

struct HealthReadingDetailView: View {
    @Environment(AppModel.self) private var model

    let type: String
    let member: LedgerPartyShortcode
    let sample: HealthPageSamplesItem

    @State private var provenance: HealthProvenanceDetail?
    @State private var loadingDetail = false
    @State private var detailFailed = false

    private var sampleLabel: String? {
        if case .value(let label?) = sample.label, !label.isEmpty {
            return label
        }
        return nil
    }

    private var duration: String? {
        HealthPresentation.formatDuration(start: sample.start, end: sample.end)
    }

    private var readableSourceTitle: String {
        if let name = provenance?.sourceName, !name.isEmpty {
            return name
        }
        return HealthPresentation.readableSource(sample.source)
    }

    var body: some View {
        List {
            Section("Measurement") {
                if let sampleLabel {
                    Text(sampleLabel)
                        .font(.headline)
                        .foregroundStyle(CubbyTokens.foreground)
                        .sunroomRowOnPhone()
                }
                if let value = sample.value {
                    LabeledContent("Value") {
                        Text(HealthPresentation.formatValue(value, unit: sample.unit))
                            .font(.cubbyData.weight(.semibold))
                            .foregroundStyle(CubbyTokens.foreground)
                    }
                    .sunroomRowOnPhone()
                }
                LabeledContent("Start") {
                    DateDisplay(date: sample.start)
                        .font(.subheadline)
                }
                .sunroomRowOnPhone()
                LabeledContent("End") {
                    DateDisplay(date: sample.end)
                        .font(.subheadline)
                }
                .sunroomRowOnPhone()
                if let duration {
                    LabeledContent("Duration") {
                        Text(duration)
                            .font(.cubbyData)
                            .foregroundStyle(CubbyTokens.foreground)
                    }
                    .sunroomRowOnPhone()
                }
            }

            Section("Provenance") {
                LabeledContent("Source") {
                    Text(readableSourceTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                }
                .sunroomRowOnPhone()

                if let device = provenance?.deviceSummary {
                    LabeledContent("Device") {
                        Text(device)
                            .foregroundStyle(CubbyTokens.foreground)
                            .multilineTextAlignment(.trailing)
                    }
                    .sunroomRowOnPhone()
                } else if let product = provenance?.productType {
                    LabeledContent("Hardware") {
                        Text(product)
                            .foregroundStyle(CubbyTokens.foreground)
                    }
                    .sunroomRowOnPhone()
                }

                if let version = provenance?.appVersion {
                    LabeledContent("App version") {
                        Text(version)
                            .font(.cubbyData)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    .sunroomRowOnPhone()
                }

                if let osVersion = provenance?.operatingSystemVersion {
                    LabeledContent("OS version") {
                        Text(osVersion)
                            .font(.cubbyData)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    .sunroomRowOnPhone()
                }

                if let timeZone = provenance?.timeZone {
                    LabeledContent("Recorded time zone") {
                        Text(timeZone)
                            .font(.subheadline)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    .sunroomRowOnPhone()
                }

                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("Source identifier")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(provenance?.bundleIdentifier ?? sample.source)
                        .font(.cubbyCode)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .textSelection(.enabled)
                }
                .sunroomRowOnPhone()

                if loadingDetail {
                    LoadingIndicator(label: "Loading source details")
                        .sunroomRowOnPhone()
                } else if detailFailed {
                    InlineLoadFailure(
                        message: "Couldn’t load extended provenance.",
                        isRetrying: loadingDetail
                    ) {
                        await loadDetail()
                    }
                    .sunroomRowOnPhone()
                }
            }

            if let facts = provenance?.extraFacts, !facts.isEmpty {
                Section("Sample details") {
                    ForEach(facts) { fact in
                        LabeledContent(fact.label) {
                            Text(fact.value)
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(CubbyTokens.foreground)
                                .multilineTextAlignment(.trailing)
                        }
                        .sunroomRowOnPhone()
                    }
                }
            }
        }
        .sunroomListCanvas()
        .cubbyScreen()
        .navigationTitle(HealthPresentation.measurementTitle(type))
        .task(id: sample.uuid) {
            await loadDetail()
        }
    }

    private func loadDetail() async {
        guard !loadingDetail else { return }
        loadingDetail = true
        detailFailed = false
        defer { loadingDetail = false }
        do {
            let out = try await model.client.healthDetail(
                .init(member: member, type: type, uuid: sample.uuid, index: 0)
            )
            guard !Task.isCancelled else { return }
            provenance = HealthProvenanceDetail.parse(
                jsonString: out.data,
                fallbackSource: sample.source
            )
        } catch let error as CubbyAPIError where error.status == 403 || error.status == 404 {
            if !Task.isCancelled { detailFailed = false }
        } catch {
            if !Task.isCancelled { detailFailed = true }
        }
    }
}
