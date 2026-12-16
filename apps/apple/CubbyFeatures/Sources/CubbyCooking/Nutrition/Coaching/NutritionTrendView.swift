import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Diary sibling tab ("Trend / Progress"): per-member weight trend, adaptive energy expenditure
/// with sparse/uncertain handling, active calorie & macro targets, editable member program,
/// owner weekly check-in & uncertain-day review, and replay comparison / switch readiness.
package struct NutritionTrendView: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @AppStorage("cubby.coaching.weightUnit") private var weightUnitRaw = CoachingWeightUnit.systemDefault
        .rawValue

    private let initialMemberId: String?

    @State private var model: NutritionTrendModel?
    @State private var showingProgramSheet = false
    @State private var checkInSelection: CheckInSelection?

    private struct CheckInSelection: Identifiable {
        let date: PlainDate?
        var recorded: CoachingCheckInOut? = nil

        var id: String { date?.rawValue ?? "current" }
    }

    package init() {
        self.initialMemberId = nil
    }

    package init(initialMemberId: String?) {
        self.initialMemberId = initialMemberId
    }

    private var weightUnit: CoachingWeightUnit {
        CoachingWeightUnit(rawValue: weightUnitRaw) ?? .systemDefault
    }

    private var weightUnitBinding: Binding<CoachingWeightUnit> {
        Binding(
            get: { weightUnit },
            set: { weightUnitRaw = $0.rawValue }
        )
    }

    package var body: some View {
        Group {
            if let model {
                content(model: model)
            } else {
                LoadingIndicator.screen(label: "Loading trends")
            }
        }
        .navigationTitle("Trend")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar { toolbarControls }
        .task(id: "\(appModel.host)|\(appModel.phase == .signedIn)") {
            guard appModel.phase == .signedIn else {
                model?.resetForAccountChange(client: appModel.client)
                return
            }
            if let model {
                model.resetForAccountChange(client: appModel.client)
                await model.refresh()
            } else {
                let next = NutritionTrendModel(client: appModel.client, initialMemberId: initialMemberId)
                model = next
                await next.refresh()
            }
        }
        .sheet(isPresented: $showingProgramSheet) {
            if let model, let overview = model.loadedOverview {
                CoachingProgramEditorSheet(
                    memberId: overview.member.id,
                    memberName: overview.member.name,
                    isOwner: overview.member.isOwner,
                    existingProgram: overview.program,
                    latestWeightKg: overview.latestState?.trendWeightKg
                        ?? overview.latestState?.scaleWeightKg,
                    weightUnit: weightUnit,
                    hasHistoricalData: CoachingFormat.hasImportedHistoryContext(for: overview),
                    hasAdaptiveExpenditureHistory: overview.lastExpenditureUpdateDate != nil
                ) {
                    await model.refresh()
                }
            }
        }
        .sheet(item: $checkInSelection) { selection in
            if let model, let overview = model.loadedOverview {
                CoachingCheckInSheet(
                    memberId: overview.member.id,
                    memberName: overview.member.name,
                    isOwner: overview.member.isOwner,
                    checkInDate: selection.date,
                    recordedCheckIn: selection.recorded,
                    calorieFloorKcal: overview.program?.calorieFloorKcal
                        ?? CoachingFormat.minCalorieFloorKcal,
                    weightUnit: weightUnit
                ) {
                    await model.refresh()
                }
            }
        }
    }

    // MARK: - Main Content

    @ViewBuilder private func content(model: NutritionTrendModel) -> some View {
        List {
            if let refreshError = model.refreshError {
                Section {
                    InlineLoadFailure(message: refreshError, isRetrying: model.isLoading) {
                        await model.refresh()
                    }
                    .sunroomRowOnPhone()
                }
            }

            switch model.state {
            case .loading:
                Section {
                    LoadingIndicator(label: "Loading coaching overview")
                        .sunroomRowOnPhone()
                }
            case .failed(let message):
                Section {
                    InlineLoadFailure(message: message, isRetrying: model.isLoading) {
                        await model.refresh()
                    }
                    .sunroomRowOnPhone()
                }
            case .loaded(let overview):
                let showMigrationTools = CoachingFormat.hasImportedHistoryContext(for: overview)
                controlsSection(model: model, overview: overview)
                if overview.nutritionStale == true {
                    Section {
                        Label("Trend may be stale while linked food totals refresh.", icon: .pending)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .sunroomRowOnPhone()
                    }
                }
                if overview.member.isOwner,
                    overview.pendingCheckIn != nil || !overview.uncertainDays.isEmpty
                {
                    actionableReviewSection(overview: overview)
                }
                if overview.expenditureStatus == .held || overview.expenditureStatus == .initialBaseline {
                    if !overview.member.isOwner || overview.pendingCheckIn?.isHeld != true {
                        expenditureStatusSection(overview)
                    }
                }
                trendAndExpenditureSection(
                    overview: overview, hasHistoricalData: showMigrationTools)
                targetsSection(overview: overview)
                programSection(
                    model: model, overview: overview, showMigrationTools: showMigrationTools)
                checkInsSection(overview: overview)
                if showMigrationTools {
                    replayAndReadinessSection(model: model, overview: overview)
                }
                disclaimerSection(overview: overview)
            }
        }
        .sunroomListCanvas()
        .cubbyDetailDensity()
        .refreshControl { await model.refresh() }
        .accessibilityIdentifier("nutrition.trend")
    }

    // MARK: - Controls

    private func controlsSection(model: NutritionTrendModel, overview: CoachingOverviewOut) -> some View {
        Section {
            if model.members.count > 1 {
                ChoiceStrip(
                    "Member",
                    selection: Binding(
                        get: { overview.member.id },
                        set: { nextId in
                            Task<Void, Never> { await model.selectMember(nextId) }
                        }
                    ),
                    options: model.members.map { ($0.id, $0.name) }
                )
                .accessibilityIdentifier("nutrition.trend.member")
                .sunroomRowOnPhone()
            } else {
                LabeledContent("Member") {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text(overview.member.name)
                            .font(.cubbyTitle)
                        if !overview.member.isOwner {
                            StatusPill(text: "Shared", tone: .neutral)
                        }
                    }
                }
                .sunroomRowOnPhone()
            }

            ViewThatFits(in: .horizontal) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    rangeStrip(model: model)
                    Spacer(minLength: CubbyTokens.Space.xs)
                    unitStrip
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    rangeStrip(model: model)
                    unitStrip
                }
            }
            .sunroomRowOnPhone()

            if !overview.member.isOwner {
                Label(
                    "Shared view — only \(overview.member.name) can edit their program, day reviews, or check-ins.",
                    icon: .lock
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .sunroomRowOnPhone()
            }
        }
    }

    private func rangeStrip(model: NutritionTrendModel) -> some View {
        ChoiceStrip(
            "Time range",
            selection: Binding(
                get: { model.range },
                set: { nextRange in
                    Task<Void, Never> { await model.selectRange(nextRange) }
                }
            ),
            options: CoachingRange.allCases.map { ($0, $0.label) }
        )
        .fixedSize()
        .accessibilityIdentifier("nutrition.trend.range")
    }

    private var unitStrip: some View {
        ChoiceStrip(
            "Weight unit",
            selection: weightUnitBinding,
            options: CoachingWeightUnit.allCases.map { ($0, $0.label) }
        )
        .fixedSize()
        .accessibilityIdentifier("nutrition.trend.unit")
    }

    // MARK: - Weekly Review Callout

    private func actionableReviewSection(overview: CoachingOverviewOut) -> some View {
        let uncertainCount = overview.uncertainDays.count
        let pending = overview.pendingCheckIn
        return Section {
            Button {
                checkInSelection = CheckInSelection(date: pending?.checkInDate)
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                            Image(pending != nil ? .scheduled : .warning)
                                .accessibilityHidden(true)
                            Text(
                                pending != nil ? "Weekly check-in ready" : "Confirm uncertain days"
                            )
                        }
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                        if uncertainCount > 0 {
                            StatusPill(
                                text: "\(uncertainCount) uncertain",
                                tone: .warning
                            )
                        } else if let pending {
                            StatusPill(
                                text: CoachingFormat.recommendationLabel(pending.recommendation),
                                tone: CoachingFormat.recommendationTone(pending.recommendation)
                            )
                        }
                    }

                    if let pending {
                        let summaryLine: String =
                            if pending.isHeld {
                                CoachingFormat.holdReasonLabel(pending.holdReason)
                            } else if let proposed = pending.proposedTargetKcal {
                                "Proposed \(CoachingFormat.kcal(proposed))"
                                    + (pending.deltaKcal.map { " (\(CoachingFormat.signedKcal($0)))" } ?? "")
                                    + (uncertainCount > 0
                                        ? " · Review \(uncertainCount) uncertain day\(uncertainCount == 1 ? "" : "s") first."
                                        : "")
                            } else {
                                "Review inputs and decide your targets for \(CoachingFormat.shortDay(pending.checkInDate))."
                            }
                        Text(summaryLine)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text(
                            "Confirm whether \(uncertainCount) flagged day\(uncertainCount == 1 ? "" : "s") were complete, partial, fasting, or untracked."
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }

                    if pending?.isHeld == true,
                        overview.expenditureStatus == .held || overview.expenditureStatus == .initialBaseline
                    {
                        expenditureStatusDetails(overview)
                    }

                    if !overview.uncertainDays.isEmpty {
                        WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                            ForEach(overview.uncertainDays.prefix(3), id: \.date.rawValue) { day in
                                Text(
                                    "\(CoachingFormat.shortDay(day.date)) · \(day.loggedKcal.map(CoachingFormat.kcal) ?? "no kcal")"
                                )
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                                .padding(.horizontal, CubbyTokens.Space.sm)
                                .padding(.vertical, 3)
                                .background(
                                    RoundedRectangle(
                                        cornerRadius: CubbyTokens.Radius.chip, style: .continuous
                                    )
                                    .fill(CubbyTokens.well)
                                )
                            }
                            if overview.uncertainDays.count > 3 {
                                Text("+\(overview.uncertainDays.count - 3) more")
                                    .font(.caption2)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .sunroomRowOnPhone()
        } header: {
            Text("Needs your review")
        }
    }

    // MARK: - Weight Trend & Energy Expenditure

    private func expenditureStatusSection(_ overview: CoachingOverviewOut) -> some View {
        Section {
            WellInset {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    StatusPill(
                        text: overview.expenditureStatus == .held ? "Expenditure paused" : "Initial baseline",
                        tone: .neutral
                    )
                    Text(
                        overview.expenditureStatus == .held
                            ? "Your expenditure estimate is carrying forward while more evidence comes in."
                            : "This starting estimate carries forward until adaptive updates begin."
                    )
                    expenditureStatusDetails(overview)
                }
                .font(.caption)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            .sunroomRowOnPhone()
        }
    }

    private func expenditureStatusDetails(_ overview: CoachingOverviewOut) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let updated = CoachingFormat.lastUpdated(overview.lastExpenditureUpdateDate) {
                Text(updated)
                    .fontWeight(.medium)
            }
            ForEach(overview.resumeCriteria.filter { !$0.satisfied }, id: \.code) { criterion in
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(criterion.label) · \(CoachingFormat.resumeCriterionCounts(criterion))")
                        .fontWeight(.semibold)
                    Text(criterion.actionHint)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .font(.caption)
        .foregroundStyle(CubbyTokens.foregroundSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func expenditureUpdateDisclosure(
        _ update: CoachingUpdateBreakdown, overview: CoachingOverviewOut
    ) -> some View {
        DisclosureGroup("Why did this change?") {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                if overview.expenditureStatus == .held {
                    let date = overview.lastExpenditureUpdateDate ?? update.date
                    Text("Last actual update on \(CoachingFormat.fullDate(date))")
                        .fontWeight(.semibold)
                }
                Text(CoachingFormat.updateExplanation(update, unit: weightUnit))
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                LabeledContent("Mean complete intake", value: CoachingFormat.kcal(update.meanValidIntakeKcal))
                LabeledContent(
                    "Trend weight change",
                    value: CoachingFormat.signedWeightDelta(update.trendWeightDeltaKg, unit: weightUnit)
                )
                LabeledContent(
                    "Implied daily storage", value: CoachingFormat.signedKcal(update.impliedDailyStorageKcal))
                LabeledContent("Observed energy balance", value: CoachingFormat.kcal(update.observedTdeeKcal))
                LabeledContent("Smoothed change", value: CoachingFormat.signedKcal(update.appliedDeltaKcal))
                if update.innovationClipped {
                    Text(
                        "The observed estimate was far from the previous one, so this update limited its influence."
                    )
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
            }
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, CubbyTokens.Space.sm)
        }
        .sunroomRowOnPhone()
    }

    private func trendAndExpenditureSection(
        overview: CoachingOverviewOut,
        hasHistoricalData: Bool
    ) -> some View {
        let latest = overview.latestState
        let trendContext: String? = {
            var parts: [String] = []
            if let velocity = latest?.weightVelocityKgPerWeek {
                parts.append(CoachingFormat.velocity(velocity, unit: weightUnit))
            }
            if let scale = overview.series.reversed().lazy.compactMap(\.scaleWeightKg).first
                ?? latest?.scaleWeightKg
            {
                parts.append("Latest scale \(CoachingFormat.weight(scale, unit: weightUnit))")
            }
            return parts.isEmpty ? "No recent weigh-ins" : parts.joined(separator: " · ")
        }()

        let expenditureContext = CoachingFormat.expenditureCaption(
            status: overview.expenditureStatus, updatedOn: overview.lastExpenditureUpdateDate, state: latest
        )

        let targetFigure = SummaryFigure(
            "Today’s target",
            value: overview.todayTarget.map { CoachingFormat.kcal($0.kcal) } ?? "—",
            context: overview.todayTarget.map { "P \(CoachingFormat.grams($0.proteinG))" }
                ?? (overview.program == nil ? "No program set" : "Pending target"),
            tone: overview.todayTarget == nil ? .neutral : nil
        )

        let expenditureFigure = SummaryFigure(
            "Expenditure",
            value: CoachingFormat.kcal(latest?.expenditureKcal),
            tone: overview.expenditureStatus == .active ? nil : .neutral
        )

        let coverage = overview.coverageSummary
        return Section("Trend & expenditure") {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HeroFigureStripView(
                    hero: SummaryFigure(
                        "Trend weight",
                        value: CoachingFormat.weight(latest?.trendWeightKg, unit: weightUnit),
                        context: trendContext
                    ),
                    secondary: [expenditureFigure, targetFigure]
                )
                Text(expenditureContext)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel("Expenditure, \(expenditureContext)")
                Divider()
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("\(coverage.windowDays)-day coverage").cubbyEyebrow()
                    Text("\(coverage.validIntakeDays)/\(coverage.windowDays) days complete or fasting")
                        .font(.cubbyData)
                    WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                        Text("\(coverage.weighInDays) weigh-ins")
                        Text("\(coverage.partialOrUncertainDays) partial or uncertain")
                        Text("\(coverage.fastingDays) fasting")
                        if let closedDate = coverage.asOfClosedDate {
                            Text("Through \(CoachingFormat.shortDay(closedDate))")
                        }
                    }
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                .accessibilityElement(children: .combine)
            }
            .padding(.vertical, CubbyTokens.Space.xs)
            .sunroomRowOnPhone()

            if let update = overview.latestUpdateBreakdown {
                expenditureUpdateDisclosure(update, overview: overview)
            }

            WeightTrendChartView(
                series: overview.series,
                projectedWeightPoints: overview.projectedWeightPoints,
                targetWeightKg: overview.program?.targetWeightKg,
                weightUnit: weightUnit,
                hasHistoricalData: hasHistoricalData
            )
            .padding(.vertical, CubbyTokens.Space.xs)
            .sunroomRowOnPhone()

            ExpenditureIntakeChartView(
                series: overview.series,
                latestState: latest,
                expenditureStatus: overview.expenditureStatus,
                lastExpenditureUpdateDate: overview.lastExpenditureUpdateDate,
                activeTargetKcal: overview.program?.activeTargetKcal
            )
            .padding(.vertical, CubbyTokens.Space.xs)
            .sunroomRowOnPhone()
        }
    }

    // MARK: - Targets

    private func targetsSection(overview: CoachingOverviewOut) -> some View {
        let todayItem = CoachingFormat.weekdayItem(for: overview.asOfDate)
        return Section("Targets") {
            if let todayTarget = overview.todayTarget {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("Today (\(CoachingFormat.shortDay(overview.asOfDate)))")
                            .font(.cubbyTitle)
                        Spacer()
                        if let dist = overview.program?.dayDistribution {
                            Text(CoachingFormat.distributionSummary(dist))
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                    TargetMacroGrid(target: todayTarget)
                }
                .padding(.vertical, CubbyTokens.Space.xs)
                .sunroomRowOnPhone()
            } else if overview.program == nil {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    Text("No active coaching program for \(overview.member.name).")
                        .font(.callout)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    if overview.member.isOwner {
                        CubbyButton("Set up coaching program", icon: .coaching, role: .primary) {
                            showingProgramSheet = true
                        }
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
                .sunroomRowOnPhone()
            } else {
                Text("Targets will populate once an initial expenditure or weigh-in baseline is available.")
                    .font(.callout)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .sunroomRowOnPhone()
            }

            if let weekly = overview.program?.activeMacroTargets {
                DisclosureGroup("Weekly schedule (avg \(CoachingFormat.kcal(weekly.average.kcal)))") {
                    ForEach(CoachingFormat.orderedDayTargets(weekly), id: \.day) { entry in
                        let isToday = entry.day == todayItem
                        Group {
                            if dynamicTypeSize.isAccessibilitySize {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                                        Text(CoachingFormat.shortWeekday(entry.day))
                                            .font(isToday ? .subheadline.weight(.semibold) : .subheadline)
                                            .foregroundStyle(
                                                isToday ? CubbyTokens.interaction : CubbyTokens.foreground)
                                        Text(CoachingFormat.kcal(entry.target.kcal))
                                            .font(.cubbyData.weight(isToday ? .semibold : .regular))
                                    }
                                    Text(
                                        "P \(entry.target.proteinG) · C \(entry.target.carbsG) · F \(entry.target.fatG)"
                                    )
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                                }
                            } else {
                                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                                    Text(CoachingFormat.shortWeekday(entry.day))
                                        .font(isToday ? .subheadline.weight(.semibold) : .subheadline)
                                        .foregroundStyle(
                                            isToday
                                                ? CubbyTokens.interaction
                                                : CubbyTokens.foreground
                                        )
                                        .frame(minWidth: 38, alignment: .leading)
                                    Text(CoachingFormat.kcal(entry.target.kcal))
                                        .font(.cubbyData.weight(isToday ? .semibold : .regular))
                                    Spacer(minLength: CubbyTokens.Space.xs)
                                    Text(
                                        "P \(entry.target.proteinG) · C \(entry.target.carbsG) · F \(entry.target.fatG)"
                                    )
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                                }
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel(
                            "\(CoachingFormat.shortWeekday(entry.day))\(isToday ? " (today)" : ""): \(CoachingFormat.kcal(entry.target.kcal)), protein \(entry.target.proteinG) grams, carbs \(entry.target.carbsG) grams, fat \(entry.target.fatG) grams"
                        )
                    }
                }
                .sunroomRowOnPhone()
            }
        }
    }

    // MARK: - Program

    private func programSection(
        model: NutritionTrendModel,
        overview: CoachingOverviewOut,
        showMigrationTools: Bool
    ) -> some View {
        Section("Program") {
            if let program = overview.program {
                LabeledContent("Goal") {
                    let rateSuffix =
                        program.goalKind == .maintain
                        ? ""
                        : " · \(CoachingFormat.percent(program.weeklyRatePct, fractionDigits: 2))/wk"
                    Text("\(CoachingFormat.goalLabel(program.goalKind))\(rateSuffix)")
                        .font(.cubbyData)
                }
                .sunroomRowOnPhone()

                LabeledContent("Mode", value: CoachingFormat.coachingModeLabel(program.coachingMode))
                    .sunroomRowOnPhone()

                LabeledContent(
                    "Protein",
                    value: CoachingFormat.proteinTargetSummary(
                        mode: program.proteinTargetMode,
                        value: program.proteinTargetValue
                    )
                )
                .sunroomRowOnPhone()

                LabeledContent("Fat share", value: "\(Int(program.fatSharePct.rounded()))%")
                    .sunroomRowOnPhone()

                LabeledContent(
                    "Day split", value: CoachingFormat.distributionSummary(program.dayDistribution)
                )
                .sunroomRowOnPhone()

                LabeledContent("Check-in day", value: CoachingFormat.weekdayName(program.checkInWeekday))
                    .sunroomRowOnPhone()

                if let targetWeightKg = program.targetWeightKg {
                    LabeledContent(
                        "Target weight", value: CoachingFormat.weight(targetWeightKg, unit: weightUnit)
                    )
                    .sunroomRowOnPhone()
                }

                if let cutover = program.cutoverDate {
                    LabeledContent("Cutover date", value: CoachingFormat.fullDate(cutover))
                        .sunroomRowOnPhone()
                }
            }

            Button {
                showingProgramSheet = true
            } label: {
                Label(
                    overview.member.isOwner
                        ? (overview.program == nil ? "Set up program" : "Edit program & history")
                        : "View program & history",
                    icon: overview.member.isOwner ? .edit : .options
                )
            }
            .sunroomRowOnPhone()

            if overview.member.isOwner, !showMigrationTools {
                if let recomputeError = model.recomputeError {
                    ActionFailureNotice(title: "Couldn’t recompute trend", message: recomputeError)
                        .sunroomRowOnPhone()
                }
                if let recomputeNotice = model.recomputeNotice {
                    Label(recomputeNotice, icon: .approve)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.positive)
                        .sunroomRowOnPhone()
                }
                Button {
                    Task { await model.recomputeHistory() }
                } label: {
                    if model.isRecomputing {
                        LoadingIndicator(label: "Recomputing trend")
                    } else {
                        Label("Recompute trend", icon: .sync)
                    }
                }
                .disabled(model.isRecomputing)
                .sunroomRowOnPhone()
            }
        }
    }

    // MARK: - Weekly Check-Ins

    private func checkInsSection(overview: CoachingOverviewOut) -> some View {
        Section("Weekly check-ins") {
            if overview.program != nil {
                Button {
                    checkInSelection = CheckInSelection(date: overview.pendingCheckIn?.checkInDate)
                } label: {
                    Label(
                        overview.member.isOwner
                            ? "Open weekly check-in & day review"
                            : "Inspect latest check-in",
                        icon: .scheduled
                    )
                }
                .sunroomRowOnPhone()
            }

            if overview.recentCheckIns.isEmpty {
                Text("No check-ins decided yet.")
                    .font(.callout)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .sunroomRowOnPhone()
            } else {
                ForEach(overview.recentCheckIns.prefix(6), id: \.checkInDate.rawValue) { checkIn in
                    Button {
                        checkInSelection = CheckInSelection(date: checkIn.checkInDate, recorded: checkIn)
                    } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                                Text(CoachingFormat.fullDate(checkIn.checkInDate))
                                    .font(.cubbyTitle)
                                    .foregroundStyle(CubbyTokens.foreground)
                                Spacer()
                                if let kcal = checkIn.acceptedTargetKcal {
                                    Text(CoachingFormat.kcal(kcal))
                                        .font(.cubbyData)
                                        .foregroundStyle(CubbyTokens.foreground)
                                }
                                StatusPill(
                                    text: CoachingFormat.checkInStatusLabel(checkIn.status),
                                    tone: CoachingFormat.checkInStatusTone(checkIn.status)
                                )
                            }
                            HStack(spacing: CubbyTokens.Space.sm) {
                                Text(
                                    "Window \(CoachingFormat.dateRange(from: checkIn.windowFrom, to: checkIn.windowTo))"
                                )
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                Text("· \(checkIn.algorithmVersion)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                            if let reason = checkIn.editedReason, !reason.isEmpty {
                                Text("Reason: \(reason)")
                                    .font(.caption)
                                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .padding(.vertical, 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityElement(children: .combine)
                    .sunroomRowOnPhone()
                }
            }
        }
    }

    // MARK: - Replay & Switch Readiness

    private func replayAndReadinessSection(
        model: NutritionTrendModel,
        overview: CoachingOverviewOut
    ) -> some View {
        let replay = CoachingReplayComparison.compute(from: overview.series)
        let readiness = CoachingSwitchReadiness.evaluate(
            overview: overview,
            healthStatus: model.healthStatus,
            replay: replay,
            weightUnit: weightUnit
        )
        return Section("Replay & readiness") {
            NavigationLink {
                CoachingReplayComparisonView(
                    overview: overview,
                    healthStatus: model.healthStatus,
                    weightUnit: weightUnit,
                    isRecomputing: model.isRecomputing,
                    recomputeNotice: model.recomputeNotice,
                    recomputeError: model.recomputeError
                ) {
                    await model.recomputeHistory()
                }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline) {
                        Label("Imported vs computed & readiness", icon: .history)
                            .font(.cubbyTitle)
                            .foregroundStyle(CubbyTokens.foreground)
                        Spacer()
                        StatusPill(
                            text: "\(readiness.readyCount)/\(readiness.requiredCount) ready",
                            tone: readiness.readyCount == readiness.requiredCount ? .positive : .neutral
                        )
                    }
                    let benchmarkLine =
                        replay.hasAnyComparison
                        ? "Imported benchmarks available for side-by-side comparison."
                        : "Check per-member switch readiness (read-only; no switch performed)."
                    Text(benchmarkLine)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                .padding(.vertical, 2)
            }
            .sunroomRowOnPhone()
        }
    }

    // MARK: - Disclaimer

    private func disclaimerSection(overview: CoachingOverviewOut) -> some View {
        Section {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(overview.disclaimer)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                Text(
                    "As of \(CoachingFormat.fullDate(overview.asOfDate)) · \(overview.algorithmVersion)"
                )
                .font(.caption2.monospaced())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .sunroomRowOnPhone()
        }
    }

    // MARK: - Toolbar

    @ToolbarContentBuilder private var toolbarControls: some ToolbarContent {
        if let overview = model?.loadedOverview {
            ToolbarItemGroup(placement: .primaryAction) {
                if overview.program != nil {
                    Button(
                        overview.member.isOwner ? "Check-in" : "Inspect check-in",
                        systemImage: CubbyIcon.scheduled.systemName
                    ) {
                        checkInSelection = CheckInSelection(date: overview.pendingCheckIn?.checkInDate)
                    }
                }
                if overview.member.isOwner {
                    Button(
                        overview.program == nil ? "Set up program" : "Edit program",
                        systemImage: CubbyIcon.options.systemName
                    ) {
                        showingProgramSheet = true
                    }
                }
            }
        }
    }
}

// MARK: - Responsive Daily Target Macro Grid

private struct TargetMacroGrid: View {
    let target: DailyMacroTarget
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) { cells }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: CubbyTokens.Space.lg) { cells }
                Grid(
                    alignment: .leading,
                    horizontalSpacing: CubbyTokens.Space.lg,
                    verticalSpacing: CubbyTokens.Space.sm
                ) {
                    GridRow {
                        cell(.calories, value: CoachingFormat.kcalNumber(target.kcal), unit: "kcal")
                        cell(.protein, value: "\(target.proteinG)", unit: "g")
                    }
                    GridRow {
                        cell(.carbs, value: "\(target.carbsG)", unit: "g")
                        cell(.fat, value: "\(target.fatG)", unit: "g")
                    }
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) { cells }
            }
        }
    }

    @ViewBuilder private var cells: some View {
        cell(.calories, value: CoachingFormat.kcalNumber(target.kcal), unit: "kcal")
        cell(.protein, value: "\(target.proteinG)", unit: "g")
        cell(.carbs, value: "\(target.carbsG)", unit: "g")
        cell(.fat, value: "\(target.fatG)", unit: "g")
    }

    private func cell(_ nutrient: DiaryNutrient, value: String, unit: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                NutritionMetricIcon(icon: nutrient.icon)
                Text(nutrient.label).font(.caption).foregroundStyle(.secondary)
            }
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(value)
                    .font(.title3.weight(.semibold).monospacedDigit())
                Text(unit)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .lineLimit(1)
            .fixedSize()
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(nutrient.label): \(value) \(unit)")
    }
}
