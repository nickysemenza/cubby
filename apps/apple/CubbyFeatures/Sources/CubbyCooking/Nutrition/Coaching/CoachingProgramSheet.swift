import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Member-specific coaching program editor (owner) and read-only detail/history viewer (shared).
package struct CoachingProgramEditorSheet: View {
    package let memberId: LedgerPartyShortcode
    package let memberName: String
    package let isOwner: Bool
    package let existingProgram: CoachingProgramOut?
    package let latestWeightKg: Double?
    package let hasHistoricalData: Bool
    private let hasAdaptiveExpenditureHistory: Bool
    package let onSaved: @MainActor () async -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss

    @State private var draft = ProgramDraft()
    @State private var didSeed = false
    @State private var isSaving = false
    @State private var saveError: String?
    @State private var history: [CoachingProgramOut] = []
    @State private var isLoadingHistory = false
    @State private var historyError: String?

    package init(
        memberId: LedgerPartyShortcode,
        memberName: String,
        isOwner: Bool,
        existingProgram: CoachingProgramOut?,
        latestWeightKg: Double?,
        hasHistoricalData: Bool = false,
        hasAdaptiveExpenditureHistory: Bool = false,
        onSaved: @escaping @MainActor () async -> Void
    ) {
        self.memberId = memberId
        self.memberName = memberName
        self.isOwner = isOwner
        self.existingProgram = existingProgram
        self.latestWeightKg = latestWeightKg
        self.hasHistoricalData = hasHistoricalData
        self.hasAdaptiveExpenditureHistory = hasAdaptiveExpenditureHistory
        self.onSaved = onSaved
    }

    package var body: some View {
        NavigationStack {
            Form {
                if !isOwner {
                    Section {
                        Label(
                            "Shared read-only view. Only \(memberName) can edit their coaching program.",
                            icon: .lock
                        )
                        .font(.callout)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }

                if let saveError {
                    Section {
                        ActionFailureNotice(
                            title: "Couldn’t save program",
                            message: saveError,
                            canRetry: !isSaving && validationErrors.isEmpty
                        ) {
                            Task { await save() }
                        }
                    }
                }

                if isOwner, !validationErrors.isEmpty {
                    Section {
                        ForEach(validationErrors, id: \.self) { issue in
                            Label(issue, icon: .warning)
                                .font(.footnote)
                                .foregroundStyle(CubbyTokens.warning)
                        }
                    }
                }

                goalSection
                proteinAndMacrosSection
                weekdayWeekendSection
                scheduleAndCutoverSection
                notesSection

                if !history.isEmpty || isLoadingHistory || historyError != nil {
                    historySection
                }
            }
            #if os(macOS)
                .formStyle(.grouped)
            #endif
            .cubbyScreen()
            .keyboardDismissBar()
            .navigationTitle(
                isOwner ? (existingProgram == nil ? "Set up program" : "Edit program") : "Program"
            )
            .navigationSubtitle(memberName)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(isOwner ? "Cancel" : "Done") { dismiss() }
                        .disabled(isSaving)
                }
                if isOwner {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(isSaving ? "Saving…" : "Save") {
                            Task { await save() }
                        }
                        .disabled(isSaving || !validationErrors.isEmpty)
                    }
                }
            }
            .interactiveDismissDisabled(isSaving)
            .task {
                if !didSeed {
                    draft.seed(from: existingProgram)
                    didSeed = true
                }
                await loadHistory()
            }
        }
        .nativeSheet(.editor)
    }

    // MARK: - Sections

    private var goalSection: some View {
        Section {
            if isOwner {
                ChoiceStrip(
                    "Coaching mode",
                    selection: $draft.coachingMode,
                    options: [(.adaptive, "Adaptive"), (.manual, "Manual")],
                    showsTitle: true
                )
                ChoiceStrip(
                    "Goal",
                    selection: $draft.goalKind,
                    options: [(.lose, "Lose"), (.maintain, "Maintain"), (.gain, "Gain")],
                    showsTitle: true
                )
                .onChange(of: draft.goalKind) { _, nextGoal in
                    draft.normalizeRateForGoal(nextGoal)
                }

                if draft.goalKind != .maintain {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack {
                            Text("Weekly pace")
                            Spacer()
                            Text("\(CoachingFormat.percent(draft.weeklyRatePct, fractionDigits: 2))/wk")
                                .font(.cubbyData)
                        }
                        Slider(
                            value: $draft.weeklyRatePct,
                            in:
                                0.1...(draft.goalKind == .gain
                                ? CoachingFormat.maxGainRatePct
                                : CoachingFormat.maxLossRatePct),
                            step: 0.05
                        )
                        .accessibilityLabel("Weekly pace percentage of body weight")
                        .accessibilityValue(
                            "\(CoachingFormat.percent(draft.weeklyRatePct, fractionDigits: 2)) per week")

                        if let approxDelta = approximateWeeklyWeightChangeText {
                            Text("About \(approxDelta) at current weight")
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                }

                LabeledContent("Target weight (\(BodyWeight.label))") {
                    TextField("Optional", text: $draft.targetWeightText)
                        .multilineTextAlignment(.trailing)
                        .monospacedDigit()
                        #if os(iOS)
                            .keyboardType(.decimalPad)
                        #endif
                        .frame(maxWidth: 120)
                }
            } else {
                LabeledContent("Mode", value: CoachingFormat.coachingModeLabel(draft.coachingMode))
                LabeledContent("Goal", value: CoachingFormat.goalLabel(draft.goalKind))
                if draft.goalKind != .maintain {
                    LabeledContent(
                        "Weekly pace",
                        value: "\(CoachingFormat.percent(draft.weeklyRatePct, fractionDigits: 2))/wk"
                    )
                }
                if let targetKg = existingProgram?.targetWeightKg {
                    LabeledContent("Target weight", value: CoachingFormat.weight(targetKg))
                }
            }
        } header: {
            Text("Goal & pace")
        } footer: {
            Text(
                draft.coachingMode == .adaptive
                    ? "Adaptive mode updates expenditure from logged intake and smoothed trend weight, holding steady when data is sparse."
                    : "Manual mode keeps your chosen daily calorie target without automatic weekly adjustments."
            )
        }
    }

    private var proteinAndMacrosSection: some View {
        Section {
            if isOwner {
                ChoiceStrip(
                    "Protein mode",
                    selection: $draft.proteinMode,
                    options: [(.gPerKg, "g / kg"), (.fixedGrams, "Fixed g")],
                    showsTitle: true
                )
                .onChange(of: draft.proteinMode) { _, nextMode in
                    draft.normalizeProteinValue(for: nextMode, referenceWeightKg: latestWeightKg)
                }

                if draft.proteinMode == .gPerKg {
                    Stepper(
                        value: $draft.proteinPerKg,
                        in: 0.8...3.2,
                        step: 0.1
                    ) {
                        LabeledContent("Protein target") {
                            Text("\(CoachingFormat.decimal(draft.proteinPerKg, fractionDigits: 1)) g/kg")
                                .font(.cubbyData)
                        }
                    }
                } else {
                    Stepper(
                        value: $draft.proteinFixedGrams,
                        in: 40...400,
                        step: 5
                    ) {
                        LabeledContent("Protein target") {
                            Text(CoachingFormat.grams(draft.proteinFixedGrams))
                                .font(.cubbyData)
                        }
                    }
                }

                Stepper(value: $draft.fatSharePct, in: 20...60, step: 1) {
                    LabeledContent("Fat share") {
                        Text("\(draft.fatSharePct)%")
                            .font(.cubbyData)
                    }
                }

                Stepper(
                    value: $draft.calorieFloorKcal,
                    in: CoachingFormat.minCalorieFloorKcal...4000,
                    step: 50
                ) {
                    LabeledContent("Calorie floor") {
                        Text(CoachingFormat.kcal(draft.calorieFloorKcal))
                            .font(.cubbyData)
                    }
                }

                LabeledContent(
                    draft.coachingMode == .manual ? "Daily calorie target" : "Manual target override"
                ) {
                    TextField(
                        "Optional kcal",
                        text: $draft.manualTargetKcalText
                    )
                    .multilineTextAlignment(.trailing)
                    .monospacedDigit()
                    #if os(iOS)
                        .keyboardType(.numberPad)
                    #endif
                    .frame(maxWidth: 130)
                }

                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("Optional starting expenditure")
                        .font(.subheadline.weight(.medium))
                        .accessibilityHidden(true)
                    TextField(
                        "Optional starting expenditure", text: $draft.initialExpenditureText,
                        prompt: Text("kcal")
                    )
                    .monospacedDigit()
                    #if os(iOS)
                        .keyboardType(.decimalPad)
                    #endif
                    Text(
                        hasAdaptiveExpenditureHistory
                            ? (existingProgram?.effectiveFrom.rawValue
                                == HouseholdDay.string(for: draft.effectiveFromDate)
                                ? "Editing the first program version in place reseeds historical replay (accepted check-in targets stay unchanged); editing a later version or choosing a later effective date keeps learned expenditure intact."
                                : "Later program versions keep learned expenditure intact.")
                            : "If provided, this estimate is the starting baseline until adaptive updates begin."
                    )
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                LabeledContent(
                    "Protein",
                    value: CoachingFormat.proteinTargetSummary(
                        mode: existingProgram?.proteinTargetMode ?? draft.proteinMode,
                        value: existingProgram?.proteinTargetValue ?? draft.proteinPerKg
                    )
                )
                LabeledContent("Fat share", value: "\(draft.fatSharePct)%")
                LabeledContent("Calorie floor", value: CoachingFormat.kcal(draft.calorieFloorKcal))
                if let activeKcal = existingProgram?.activeTargetKcal {
                    LabeledContent("Active target", value: CoachingFormat.kcal(activeKcal))
                }
            }
        } header: {
            Text("Protein & calories")
        } footer: {
            Text(
                "Safety floor stays at or above \(CoachingFormat.kcal(CoachingFormat.minCalorieFloorKcal))/day and preserves essential fat minimums."
            )
        }
    }

    private var weekdayWeekendSection: some View {
        Section {
            if isOwner {
                ChoiceStrip(
                    "Distribution",
                    selection: $draft.distributionMode,
                    options: [
                        (.even, "Even"),
                        (.weekdayWeekend, "Weekend"),
                        (.custom, "Custom"),
                    ],
                    showsTitle: true
                )

                switch draft.distributionMode {
                case .even:
                    Text("Every day of the week receives the same calorie and macro target.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)

                case .weekdayWeekend:
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        HStack {
                            Text("Weekend shift")
                            Spacer()
                            let sign = draft.weekendShiftPct > 0 ? "+" : ""
                            Text("\(sign)\(Int(draft.weekendShiftPct.rounded()))%")
                                .font(.cubbyData)
                        }
                        Slider(value: $draft.weekendShiftPct, in: -20...30, step: 1)
                            .accessibilityLabel("Weekend calorie shift percentage")
                            .accessibilityValue("\(Int(draft.weekendShiftPct.rounded())) percent")

                        Text("Higher-calorie days (choose 1–4)")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)

                        WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                            ForEach(DayCalorieDistributionWeekendDaysItem.allCases, id: \.self) { day in
                                let selected = draft.weekendDays.contains(day)
                                Button {
                                    draft.toggleWeekendDay(day)
                                } label: {
                                    Text(CoachingFormat.shortWeekday(day))
                                        .font(.caption.weight(selected ? .semibold : .medium))
                                        .foregroundStyle(
                                            selected ? CubbyTokens.onAccent : CubbyTokens.foreground
                                        )
                                        .padding(.horizontal, CubbyTokens.Space.sm)
                                        .frame(minWidth: 44, minHeight: CubbyTokens.hitTarget)
                                        .background(
                                            Capsule().fill(selected ? CubbyTokens.cta : CubbyTokens.well)
                                        )
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }
                    }

                case .custom:
                    ForEach(DayCalorieDistributionWeekendDaysItem.allCases, id: \.self) { day in
                        Stepper(
                            value: $draft.customWeightBinding(for: day),
                            in: 0.5...2.0,
                            step: 0.05
                        ) {
                            LabeledContent(CoachingFormat.shortWeekday(day)) {
                                Text(
                                    "\(CoachingFormat.decimal(draft.customWeight(for: day), fractionDigits: 2))×"
                                )
                                .font(.cubbyData)
                            }
                        }
                    }

                case .unrecognized:
                    EmptyView()
                }
            } else if let dist = existingProgram?.dayDistribution {
                LabeledContent("Schedule", value: CoachingFormat.distributionSummary(dist))
            }
        } header: {
            Text("Weekday & weekend split")
        } footer: {
            Text("Shifts preserve your 7-day average calorie target across weekdays and weekends.")
        }
    }

    private var showCutoverInline: Bool {
        hasHistoricalData || draft.hasCutoverDate || existingProgram?.cutoverDate != nil
    }

    private var scheduleAndCutoverSection: some View {
        Section {
            if isOwner {
                Picker("Check-in day", selection: $draft.checkInWeekday) {
                    ForEach(0..<7, id: \.self) { weekday in
                        Text(CoachingFormat.weekdayName(weekday)).tag(weekday)
                    }
                }

                DatePicker(
                    "Effective from",
                    selection: $draft.effectiveFromDate,
                    displayedComponents: .date
                )
                .environment(\.timeZone, HouseholdDay.timeZone)

                if showCutoverInline {
                    Toggle("Set individual cutover date", isOn: $draft.hasCutoverDate)

                    if draft.hasCutoverDate {
                        DatePicker(
                            "Cutover date",
                            selection: $draft.cutoverDate,
                            displayedComponents: .date
                        )
                        .environment(\.timeZone, HouseholdDay.timeZone)
                    }
                } else {
                    DisclosureGroup("Source cutover (optional)") {
                        Toggle("Set individual cutover date", isOn: $draft.hasCutoverDate)
                        Text(
                            "Only needed if you import historical records later and want imported days before a date to take precedence over Cubby diary."
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            } else if let program = existingProgram {
                LabeledContent("Check-in day", value: CoachingFormat.weekdayName(program.checkInWeekday))
                LabeledContent("Effective from", value: CoachingFormat.fullDate(program.effectiveFrom))
                if let cutover = program.cutoverDate {
                    LabeledContent("Cutover date", value: CoachingFormat.fullDate(cutover))
                }
            }
        } header: {
            Text(showCutoverInline ? "Check-in & cutover" : "Check-in schedule")
        } footer: {
            if showCutoverInline {
                Text(
                    "Cutover is per member and independent of Apple Health backfill: days before prefer imported history; days on/after prefer Cubby diary."
                )
            }
        }
    }

    private var notesSection: some View {
        Section("Notes") {
            if isOwner {
                TextField("Optional context for this program version", text: $draft.notes, axis: .vertical)
                    .lineLimit(2...5)
            } else if let notes = existingProgram?.notes, !notes.isEmpty {
                Text(notes)
                    .font(.callout)
            } else {
                Text("No notes.")
                    .font(.callout)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private var historySection: some View {
        Section("Program history") {
            if let historyError {
                InlineLoadFailure(message: historyError, isRetrying: isLoadingHistory) {
                    await loadHistory()
                }
            }
            if isLoadingHistory, history.isEmpty {
                LoadingIndicator(label: "Loading program versions")
            } else {
                ForEach(history, id: \.effectiveFrom.rawValue) { version in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack(alignment: .firstTextBaseline) {
                            Text(CoachingFormat.goalLabel(version.goalKind))
                                .font(.cubbyTitle)
                            Spacer()
                            if let kcal = version.activeTargetKcal {
                                Text(CoachingFormat.kcal(kcal))
                                    .font(.cubbyData)
                            }
                        }
                        let span =
                            version.effectiveTo.map {
                                "\(CoachingFormat.fullDate(version.effectiveFrom)) – \(CoachingFormat.fullDate($0))"
                            } ?? "From \(CoachingFormat.fullDate(version.effectiveFrom)) (active)"
                        Text(
                            "\(span) · \(CoachingFormat.proteinTargetSummary(mode: version.proteinTargetMode, value: version.proteinTargetValue)) · \(CoachingFormat.distributionSummary(version.dayDistribution))"
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    // MARK: - Validation & Save

    private var approximateWeeklyWeightChangeText: String? {
        guard let weightKg = latestWeightKg ?? draft.parsedTargetWeightKg() else {
            return nil
        }
        let rawDeltaKg = weightKg * (draft.weeklyRatePct / 100.0)
        let signed = draft.goalKind == .lose ? -rawDeltaKg : rawDeltaKg
        return CoachingFormat.velocity(signed)
    }

    private var validationErrors: [String] {
        validationErrors(
            targetKg: draft.parsedTargetWeightKg(),
            initialExpenditure: draft.parsedInitialExpenditure())
    }

    private func validationErrors(targetKg: Double?, initialExpenditure: Double?) -> [String] {
        var issues: [String] = []
        if draft.goalKind == .lose,
            draft.weeklyRatePct <= 0 || draft.weeklyRatePct > CoachingFormat.maxLossRatePct
        {
            issues.append("Loss pace must be between 0.1% and 1.5% per week.")
        }
        if draft.goalKind == .gain,
            draft.weeklyRatePct <= 0 || draft.weeklyRatePct > CoachingFormat.maxGainRatePct
        {
            issues.append("Gain pace must be between 0.1% and 1.0% per week.")
        }
        if !draft.targetWeightText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if let kg = targetKg {
                if kg < 25 || kg > 300 {
                    issues.append("Target weight must be between 55 and 661 lb.")
                }
            } else {
                issues.append("Enter a valid number for target weight.")
            }
        }
        if !draft.initialExpenditureText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if let exp = initialExpenditure {
                if exp < 900 || exp > 6500 {
                    issues.append("Initial expenditure must be between 900 and 6,500 kcal.")
                }
            } else {
                issues.append("Enter a valid number for initial expenditure.")
            }
        }
        let manualTrimmed = draft.manualTargetKcalText.trimmingCharacters(in: .whitespaces)
        if !manualTrimmed.isEmpty {
            if let manual = Int(manualTrimmed) {
                if manual < draft.calorieFloorKcal || manual > CoachingFormat.maxCalorieCeilingKcal {
                    issues.append(
                        "Daily calorie target must be between \(CoachingFormat.kcal(draft.calorieFloorKcal)) and \(CoachingFormat.kcal(CoachingFormat.maxCalorieCeilingKcal))."
                    )
                }
            } else {
                issues.append("Enter a whole number for calorie target.")
            }
        }
        if draft.distributionMode == .weekdayWeekend, draft.weekendDays.isEmpty || draft.weekendDays.count > 4
        {
            issues.append("Select 1 to 4 weekend days.")
        }
        return issues
    }

    private func loadHistory() async {
        guard !isLoadingHistory else { return }
        isLoadingHistory = true
        defer { isLoadingHistory = false }
        do {
            let result = try await appModel.client.coachingProgram(
                GetCoachingProgramInput(memberId: memberId, includeHistory: true)
            )
            try Task.checkCancellation()
            history = result.history
            historyError = nil
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            historyError = error.userMessage
            Diagnostics.report(error, context: "nutrition.coaching.programHistory")
        }
    }

    private func save() async {
        guard isOwner, !isSaving else { return }
        let targetKg = draft.parsedTargetWeightKg()
        let initialExp = draft.parsedInitialExpenditure()
        guard validationErrors(targetKg: targetKg, initialExpenditure: initialExp).isEmpty else { return }
        isSaving = true
        saveError = nil
        defer { isSaving = false }

        let manualKcal = Int(draft.manualTargetKcalText.trimmingCharacters(in: .whitespaces))
        let trimmedNotes = draft.notes.trimmingCharacters(in: .whitespacesAndNewlines)

        let distribution: DayCalorieDistributionInput =
            switch draft.distributionMode {
            case .even:
                DayCalorieDistributionInput(mode: .even)
            case .weekdayWeekend:
                DayCalorieDistributionInput(
                    mode: .weekdayWeekend,
                    weekendShiftPct: draft.weekendShiftPct.rounded(),
                    weekendDays: DayCalorieDistributionWeekendDaysItem.allCases.filter {
                        draft.weekendDays.contains($0)
                    }
                )
            case .custom:
                DayCalorieDistributionInput(
                    mode: .custom,
                    dayWeights: DayCalorieDistributionDayWeights(
                        sun: draft.customWeight(for: .sun),
                        mon: draft.customWeight(for: .mon),
                        tue: draft.customWeight(for: .tue),
                        wed: draft.customWeight(for: .wed),
                        thu: draft.customWeight(for: .thu),
                        fri: draft.customWeight(for: .fri),
                        sat: draft.customWeight(for: .sat)
                    )
                )
            case .unrecognized:
                DayCalorieDistributionInput(mode: .even)
            }

        let input = SaveCoachingProgramInput(
            memberId: memberId,
            effectiveFrom: PlainDate(rawValue: HouseholdDay.string(for: draft.effectiveFromDate)),
            goalKind: draft.goalKind,
            targetWeightKg: .value(targetKg),
            weeklyRatePct: draft.goalKind == .maintain ? 0 : (draft.weeklyRatePct * 100).rounded() / 100,
            initialExpenditureKcal: .value(initialExp),
            calorieFloorKcal: draft.calorieFloorKcal,
            proteinTargetMode: draft.proteinMode,
            proteinTargetValue: draft.proteinMode == .gPerKg
                ? (draft.proteinPerKg * 10).rounded() / 10
                : Double(draft.proteinFixedGrams),
            fatSharePct: Double(draft.fatSharePct),
            dayDistribution: distribution,
            checkInWeekday: draft.checkInWeekday,
            coachingMode: draft.coachingMode,
            cutoverDate: draft.hasCutoverDate
                ? .value(PlainDate(rawValue: HouseholdDay.string(for: draft.cutoverDate)))
                : .value(nil),
            manualTargetKcal: .value(manualKcal),
            notes: .value(trimmedNotes.isEmpty ? nil : trimmedNotes)
        )

        do {
            _ = try await appModel.client.saveCoachingProgram(input)
            await onSaved()
            dismiss()
        } catch {
            if !Task.isCancelled {
                saveError = error.userMessage
            }
        }
    }
}

// MARK: - Form Draft State

private struct ProgramDraft {
    var coachingMode: CoachingMode = .adaptive
    var goalKind: CoachingGoalKind = .maintain
    var weeklyRatePct: Double = 0
    var targetWeightText = ""
    var proteinMode: ProteinTargetMode = .gPerKg
    var proteinPerKg: Double = 1.8
    var proteinFixedGrams: Int = 140
    var fatSharePct: Int = 28
    var calorieFloorKcal: Int = CoachingFormat.minCalorieFloorKcal
    var initialExpenditureText = ""
    var manualTargetKcalText = ""
    var distributionMode: DayCalorieDistributionMode = .even
    var weekendShiftPct: Double = 10
    var weekendDays = Set(CoachingFormat.defaultWeekendDays)
    var customWeights: [DayCalorieDistributionWeekendDaysItem: Double] = Dictionary(
        uniqueKeysWithValues: DayCalorieDistributionWeekendDaysItem.allCases.map { ($0, 1.0) }
    )
    var checkInWeekday: Int = 1
    var effectiveFromDate: Date = .now
    var hasCutoverDate = false
    var cutoverDate: Date = .now
    var notes = ""
    private var seededTargetWeight: (text: String, kg: Double)?
    private var seededInitialExpenditure: (text: String, kcal: Double)?

    mutating func seed(from program: CoachingProgramOut?) {
        guard let program else { return }
        coachingMode = program.coachingMode
        goalKind = program.goalKind
        weeklyRatePct = program.weeklyRatePct
        if let targetKg = program.targetWeightKg {
            targetWeightText = CoachingFormat.decimal(
                BodyWeight.pounds(fromKg: targetKg), fractionDigits: 1)
            seededTargetWeight = (targetWeightText, targetKg)
        }
        proteinMode = program.proteinTargetMode
        if program.proteinTargetMode == .gPerKg {
            proteinPerKg = min(max(program.proteinTargetValue, 0.8), 3.2)
        } else {
            proteinFixedGrams = min(max(Int(program.proteinTargetValue.rounded()), 40), 400)
        }
        fatSharePct = min(max(Int(program.fatSharePct.rounded()), 20), 60)
        calorieFloorKcal = max(program.calorieFloorKcal, CoachingFormat.minCalorieFloorKcal)
        if let initialExp = program.initialExpenditureKcal {
            initialExpenditureText = "\(Int(initialExp.rounded()))"
            seededInitialExpenditure = (initialExpenditureText, initialExp)
        }
        if program.coachingMode == .manual, let activeKcal = program.activeTargetKcal {
            manualTargetKcalText = "\(activeKcal)"
        }
        distributionMode = program.dayDistribution.mode
        weekendShiftPct = program.dayDistribution.weekendShiftPct ?? 10
        if let days = program.dayDistribution.weekendDays, !days.isEmpty {
            weekendDays = Set(days)
        }
        if let weights = program.dayDistribution.dayWeights {
            customWeights = [
                .sun: weights.sun,
                .mon: weights.mon,
                .tue: weights.tue,
                .wed: weights.wed,
                .thu: weights.thu,
                .fri: weights.fri,
                .sat: weights.sat,
            ]
        }
        checkInWeekday = program.checkInWeekday
        effectiveFromDate = HouseholdDay.date(from: program.effectiveFrom.rawValue) ?? .now
        if let cutover = program.cutoverDate, let date = HouseholdDay.date(from: cutover.rawValue) {
            hasCutoverDate = true
            cutoverDate = date
        } else {
            hasCutoverDate = false
        }
        notes = program.notes ?? ""
    }

    mutating func normalizeRateForGoal(_ goal: CoachingGoalKind) {
        switch goal {
        case .maintain:
            weeklyRatePct = 0
        case .lose:
            if weeklyRatePct <= 0 { weeklyRatePct = 0.5 }
            weeklyRatePct = min(weeklyRatePct, CoachingFormat.maxLossRatePct)
        case .gain:
            if weeklyRatePct <= 0 { weeklyRatePct = 0.25 }
            weeklyRatePct = min(weeklyRatePct, CoachingFormat.maxGainRatePct)
        case .unrecognized:
            break
        }
    }

    mutating func normalizeProteinValue(for mode: ProteinTargetMode, referenceWeightKg: Double?) {
        let weight = referenceWeightKg ?? 75
        switch mode {
        case .gPerKg:
            let estimated = Double(proteinFixedGrams) / max(weight, 35)
            proteinPerKg = min(max((estimated * 10).rounded() / 10, 0.8), 3.2)
        case .fixedGrams:
            let estimated = Int((proteinPerKg * weight / 5).rounded()) * 5
            proteinFixedGrams = min(max(estimated, 40), 400)
        case .unrecognized:
            break
        }
    }

    mutating func toggleWeekendDay(_ day: DayCalorieDistributionWeekendDaysItem) {
        if weekendDays.contains(day) {
            if weekendDays.count > 1 {
                weekendDays.remove(day)
            }
        } else if weekendDays.count < 4 {
            weekendDays.insert(day)
        }
    }

    func customWeight(for day: DayCalorieDistributionWeekendDaysItem) -> Double {
        customWeights[day] ?? 1.0
    }

    mutating func setCustomWeight(_ value: Double, for day: DayCalorieDistributionWeekendDaysItem) {
        customWeights[day] = value
    }

    func parsedTargetWeightKg() -> Double? {
        if let seededTargetWeight, targetWeightText == seededTargetWeight.text {
            return seededTargetWeight.kg
        }
        guard let value = CoachingFormat.parseDecimal(targetWeightText), value > 0 else { return nil }
        let kg = (BodyWeight.kilograms(fromPounds: value) * 100).rounded() / 100
        return kg.isFinite ? kg : nil
    }

    func parsedInitialExpenditure() -> Double? {
        if let seededInitialExpenditure, initialExpenditureText == seededInitialExpenditure.text {
            return seededInitialExpenditure.kcal
        }
        return CoachingFormat.parseDecimal(initialExpenditureText)
    }
}

private extension Binding where Value == ProgramDraft {
    func customWeightBinding(for day: DayCalorieDistributionWeekendDaysItem) -> Binding<Double> {
        Binding<Double>(
            get: { wrappedValue.customWeight(for: day) },
            set: { wrappedValue.setCustomWeight($0, for: day) }
        )
    }
}
