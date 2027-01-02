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

    private let initialMemberId: String?

    @State private var model: NutritionTrendModel?
    @State private var showingProgramSheet = false
    @State private var checkInSelection: CheckInSelection?

    private struct CheckInSelection: Identifiable {
        let date: PlainDate?
        var recorded: CoachingCheckInOut? = nil
        var recordedPresentation: CoachingOverviewPresentationRecentCheckInsItem? = nil

        var id: String { date?.rawValue ?? "current" }
    }

    package init(initialMemberId: String? = nil) {
        self.initialMemberId = initialMemberId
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
                    hasHistoricalData: overview.presentation?.hasImportedHistoryContext ?? false,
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
                    recordedPresentation: selection.recordedPresentation,
                    calorieFloorKcal: overview.program?.calorieFloorKcal
                        ?? CoachingFormat.minCalorieFloorKcal,
                ) {
                    await model.refresh()
                }
            }
        }
    }

    // MARK: - Main Content

    @ViewBuilder private func content(model: NutritionTrendModel) -> some View {
        List {
            if model.load.failure != nil {
                Section {
                    RetainedLoadFailure(load: model.load) { await model.refresh() }
                        .sunroomRowOnPhone()
                }
            }

            switch model.load.state {
            case .loading:
                Section {
                    LoadingIndicator(label: "Loading coaching overview")
                        .sunroomRowOnPhone()
                }
            case .failed: EmptyView()
            case .loaded(let overview):
                let showMigrationTools = overview.presentation?.hasImportedHistoryContext ?? false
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
            if let failure = model.membersLoad.failure {
                InlineLoadFailure(
                    message: "Couldn’t load household members. " + failure,
                    isRetrying: model.membersLoad.isLoading
                ) { await model.refreshMembers() }
                .sunroomRowOnPhone()
            }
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

            rangeStrip(model: model)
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
        ScrollView(.horizontal) {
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
        }
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("nutrition.trend.range")
    }

    // MARK: - Weekly Review Callout

    private func actionableReviewSection(overview: CoachingOverviewOut) -> some View {
        let uncertainCount = overview.uncertainDays.count
        let pending = overview.pendingCheckIn
        let pendingPresentation = overview.presentation?.pendingCheckIn
        let uncertainByDate = Dictionary(
            uniqueKeysWithValues: (overview.presentation?.uncertainDays ?? []).map { ($0.date, $0) })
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
                        } else if let pendingPresentation {
                            StatusPill(
                                text: pendingPresentation.recommendationLabel,
                                tone: CoachingFormat.pillTone(pendingPresentation.recommendationTone.rawValue)
                            )
                        }
                    }

                    if let pending {
                        let summaryLine: String =
                            if pending.isHeld {
                                pendingPresentation?.holdReasonLabel
                                    ?? "Keeping your current estimate steady."
                            } else if pending.proposedTargetKcal != nil, let pendingPresentation {
                                "Proposed \(pendingPresentation.proposedTargetLabel)"
                                    + (pending.deltaKcal != nil ? " (\(pendingPresentation.deltaLabel))" : "")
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
                                let kcalText =
                                    day.loggedKcal != nil
                                    ? (uncertainByDate[day.date]?.loggedKcalLabel
                                        ?? CoachingFormat.kcal(day.loggedKcal))
                                    : "no kcal"
                                Text("\(CoachingFormat.shortDay(day.date)) · \(kcalText)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                                    .padding(.horizontal, CubbyTokens.Space.sm)
                                    .padding(.vertical, CubbyTokens.Space.xs)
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
                let countText =
                    overview.presentation?.resumeCriteriaCounts[criterion.code.rawValue]
                    ?? "\(criterion.current) / \(criterion.required)"
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("\(criterion.label) · \(countText)")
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
                if let explanation = overview.presentation?.updateExplanation {
                    Text(explanation)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                LabeledContent("Mean complete intake", value: CoachingFormat.kcal(update.meanValidIntakeKcal))
                LabeledContent(
                    "Trend weight change",
                    value: CoachingFormat.signedWeightDelta(update.trendWeightDeltaKg)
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
        let presentation = overview.presentation
        let latestPresentation = presentation?.latestState
        let trendContext: String = {
            var parts: [String] = []
            if latest?.weightVelocityKgPerWeek != nil, let velocityLabel = latestPresentation?.velocityLabel {
                parts.append(velocityLabel)
            }
            if let scale = overview.series.reversed().lazy.compactMap(\.scaleWeightKg).first
                ?? latest?.scaleWeightKg
            {
                let label =
                    scale == latest?.scaleWeightKg
                    ? (latestPresentation?.scaleWeightLabel ?? CoachingFormat.weight(scale))
                    : CoachingFormat.weight(scale)
                parts.append("Latest scale \(label)")
            }
            return parts.isEmpty ? "No recent weigh-ins" : parts.joined(separator: " · ")
        }()

        let expenditureContext = presentation?.expenditureCaption ?? ""

        let targetFigure = SummaryFigure(
            "Today’s target",
            value: presentation?.todayTarget?.kcalLabel
                ?? overview.todayTarget.map { CoachingFormat.kcal($0.kcal) } ?? "—",
            context: presentation?.todayTarget.map { "P \($0.proteinLabel)" }
                ?? overview.todayTarget.map { "P \(CoachingFormat.grams($0.proteinG))" }
                ?? (overview.program == nil ? "No program set" : "Pending target"),
            tone: overview.todayTarget == nil ? .neutral : nil, icon: .target
        )

        let expenditureFigure = SummaryFigure(
            "Expenditure",
            value: latestPresentation?.expenditureLabel ?? CoachingFormat.kcal(latest?.expenditureKcal),
            tone: overview.expenditureStatus == .active ? nil : .neutral, icon: .energyExpenditure
        )

        let coverage = overview.coverageSummary
        return Section("Trend & expenditure") {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HeroFigureStripView(
                    hero: SummaryFigure(
                        "Trend weight",
                        value: latestPresentation?.trendWeightLabel
                            ?? CoachingFormat.weight(latest?.trendWeightKg),
                        context: trendContext, icon: .weight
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

            WeightTrendChart(
                series: overview.series,
                projectedWeightPoints: overview.projectedWeightPoints,
                targetWeightKg: overview.program?.targetWeightKg,
                hasHistoricalData: hasHistoricalData
            )
            .padding(.vertical, CubbyTokens.Space.xs)
            .sunroomRowOnPhone()

            ExpenditureIntakeChart(
                series: overview.series,
                latestState: latest,
                expenditureStatus: overview.expenditureStatus,
                lastExpenditureUpdateDate: overview.lastExpenditureUpdateDate,
                expenditureCaption: expenditureContext,
                pointIntakeNote: presentation?.pointIntakeNote ?? "",
                modelMarginNote: presentation?.modelMarginNote ?? "",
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
                        if let distSummary = overview.presentation?.program?.distributionSummary {
                            Text(distSummary)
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
        let programPresentation = overview.presentation?.program
        return Section("Program") {
            if let program = overview.program {
                LabeledContent("Goal") {
                    let rateSuffix =
                        program.goalKind == .maintain
                        ? ""
                        : " · \(programPresentation?.weeklyRateLabel ?? CoachingFormat.percent(program.weeklyRatePct, fractionDigits: 2))/wk"
                    Text(
                        "\(programPresentation?.goalLabel ?? CoachingFormat.goalLabel(program.goalKind))\(rateSuffix)"
                    )
                    .font(.cubbyData)
                }
                .sunroomRowOnPhone()

                LabeledContent(
                    "Mode",
                    value: programPresentation?.coachingModeLabel
                        ?? CoachingFormat.coachingModeLabel(program.coachingMode)
                )
                .sunroomRowOnPhone()

                LabeledContent(
                    "Protein",
                    value: programPresentation?.proteinTargetSummary
                        ?? CoachingFormat.proteinTargetSummary(
                            mode: program.proteinTargetMode,
                            value: program.proteinTargetValue
                        )
                )
                .sunroomRowOnPhone()

                LabeledContent("Fat share", value: "\(Int(program.fatSharePct.rounded()))%")
                    .sunroomRowOnPhone()

                LabeledContent(
                    "Day split",
                    value: programPresentation?.distributionSummary
                        ?? CoachingFormat.distributionSummary(program.dayDistribution)
                )
                .sunroomRowOnPhone()

                LabeledContent(
                    "Check-in day",
                    value: programPresentation?.checkInWeekdayName
                        ?? CoachingFormat.weekdayName(program.checkInWeekday)
                )
                .sunroomRowOnPhone()

                if let targetWeightKg = program.targetWeightKg {
                    LabeledContent(
                        "Target weight",
                        value: programPresentation?.targetWeightLabel ?? CoachingFormat.weight(targetWeightKg)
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
                let presentationByDate = Dictionary(
                    uniqueKeysWithValues: (overview.presentation?.recentCheckIns ?? []).map {
                        ($0.checkInDate, $0)
                    })
                ForEach(overview.recentCheckIns.prefix(6), id: \.checkInDate.rawValue) { checkIn in
                    let itemPresentation = presentationByDate[checkIn.checkInDate]
                    Button {
                        checkInSelection = CheckInSelection(
                            date: checkIn.checkInDate, recorded: checkIn,
                            recordedPresentation: itemPresentation)
                    } label: {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
                                    text: itemPresentation?.statusLabel
                                        ?? checkIn.status.rawValue.capitalized,
                                    tone: itemPresentation?.statusTone.map {
                                        CoachingFormat.pillTone($0.rawValue)
                                    } ?? .neutral
                                )
                            }
                            HStack(spacing: CubbyTokens.Space.sm) {
                                Text(
                                    "Window \(itemPresentation?.windowRangeLabel ?? CoachingFormat.dateRange(from: checkIn.windowFrom, to: checkIn.windowTo))"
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
                        .padding(.vertical, CubbyTokens.Space.xs)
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
        Section("Replay & readiness") {
            NavigationLink {
                CoachingReplayComparisonView(
                    overview: overview,
                    isRecomputing: model.isRecomputing,
                    recomputeNotice: model.recomputeNotice,
                    recomputeError: model.recomputeError
                ) {
                    await model.recomputeHistory()
                }
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .firstTextBaseline) {
                        Label("Imported vs computed & readiness", icon: .history)
                            .font(.cubbyTitle)
                            .foregroundStyle(CubbyTokens.foreground)
                        Spacer()
                        if let readiness = overview.readiness {
                            StatusPill(
                                text:
                                    "\(readiness.readyRequiredCount)/\(readiness.totalRequiredCount) ready",
                                tone: readiness.overall == .ready ? .positive : .neutral
                            )
                        }
                    }
                    if let benchmarkLine = replayCaption(overview) {
                        Text(benchmarkLine)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
            }
            .sunroomRowOnPhone()
        }
    }

    private func replayCaption(_ overview: CoachingOverviewOut) -> String? {
        if overview.replaySummary?.hasAnyComparison == true {
            return "Imported benchmarks available for side-by-side comparison."
        }
        return overview.readiness.map { _ in
            "Check per-member switch readiness (read-only; no switch performed)."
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

    var body: some View {
        let calories = cell(.calories, value: CoachingFormat.kcalNumber(target.kcal), unit: "kcal")
        let protein = cell(.protein, value: "\(target.proteinG)", unit: "g")
        let carbs = cell(.carbs, value: "\(target.carbsG)", unit: "g")
        let fat = cell(.fat, value: "\(target.fatG)", unit: "g")
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.lg) {
                calories
                protein
                carbs
                fat
            }
            Grid(
                alignment: .leading,
                horizontalSpacing: CubbyTokens.Space.lg,
                verticalSpacing: CubbyTokens.Space.sm
            ) {
                GridRow {
                    calories
                    protein
                }
                GridRow {
                    carbs
                    fat
                }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                calories
                protein
                carbs
                fat
            }
        }
    }

    private func cell(_ nutrient: DiaryNutrient, value: String, unit: String) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                NutritionMetricIcon(icon: nutrient.icon)
                Text(nutrient.label).font(.caption).foregroundStyle(.secondary)
            }
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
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
