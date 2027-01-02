import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

private protocol CoachingCheckInPresentationFields {
    associatedtype Tone: RawRepresentable where Tone.RawValue == String
    var recommendationLabel: String { get }
    var recommendationTone: Tone { get }
    var statusLabel: String? { get }
    var statusTone: Tone? { get }
    var safetyAdjustmentLabels: [String] { get }
    var holdReasonLabel: String? { get }
    var holdBadgeLabel: String? { get }
    var confidenceLabel: String { get }
    var confidenceTone: Tone { get }
    var previousTargetLabel: String { get }
    var proposedTargetLabel: String { get }
    var deltaLabel: String { get }
    var trendWeightLabel: String { get }
    var velocityLabel: String { get }
    var expenditureLabel: String { get }
    var windowRangeLabel: String { get }
}

extension CoachingCheckInPresentation: CoachingCheckInPresentationFields {}
extension CoachingOverviewPresentationRecentCheckInsItem: CoachingCheckInPresentationFields {}

/// Owner weekly check-in & uncertain-day review sheet.
/// Asks only about uncertain days up front, explains the weekly proposal and inputs transparently,
/// and lets the profile owner accept, edit, or skip with an optional reason.
package struct CoachingCheckInSheet: View {
    package let memberId: LedgerPartyShortcode
    package let memberName: String
    package let isOwner: Bool
    package let checkInDate: PlainDate?
    private let recordedCheckIn: CoachingCheckInOut?
    private let recordedPresentation: CoachingOverviewPresentationRecentCheckInsItem?
    package let calorieFloorKcal: Int
    package let onChanged: @MainActor () async -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss

    @State private var preview: CoachingCheckInPreviewOut?
    @State private var windowDays: [CoachingDayStatusOut] = []
    @State private var hasWindowDays = false
    @State private var windowDaysError: String?
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var showAllWindowDays = false

    @State private var savingDayDate: String?
    @State private var dayReviewError: String?
    @State private var dayNotes: [String: String] = [:]
    @State private var expandedNoteDates: Set<String> = []

    @State private var decision: DecideCoachingCheckInInputDecision = .accept
    @State private var editedCalories = EditedCalories()
    @State private var useCustomProtein = false
    @State private var editedProteinGrams = 140
    @State private var useCustomFatShare = false
    @State private var editedFatSharePct = 28
    @State private var decisionReason = ""
    @State private var showAcceptNote = false
    @State private var isDeciding = false
    @State private var decisionError: String?
    @State private var decisionNeedsReview = false
    @State private var didSeedDecisionFields = false

    private struct EditedCalories {
        var text = "" {
            didSet { value = Int(text.trimmingCharacters(in: .whitespaces)) }
        }
        private(set) var value: Int?
    }

    private var canMutate: Bool {
        isOwner && preview != nil && loadError == nil && !isLoading && savingDayDate == nil && !isDeciding
    }

    private var canReviewDays: Bool { canMutate && hasWindowDays }

    package init(
        memberId: LedgerPartyShortcode,
        memberName: String,
        isOwner: Bool,
        checkInDate: PlainDate?,
        recordedCheckIn: CoachingCheckInOut? = nil,
        recordedPresentation: CoachingOverviewPresentationRecentCheckInsItem? = nil,
        calorieFloorKcal: Int,
        onChanged: @escaping @MainActor () async -> Void
    ) {
        self.memberId = memberId
        self.memberName = memberName
        self.isOwner = isOwner
        self.checkInDate = checkInDate
        self.recordedCheckIn = recordedCheckIn
        self.recordedPresentation = recordedPresentation
        self.calorieFloorKcal = max(calorieFloorKcal, CoachingFormat.minCalorieFloorKcal)
        self.onChanged = onChanged
    }

    private struct PresentationCopy {
        let recommendationLabel: String
        let recommendationTone: StatusPill.Tone
        let statusLabel: String?
        let statusTone: StatusPill.Tone?
        let safetyAdjustmentLabels: [String]
        let holdReasonLabel: String?
        let holdBadgeLabel: String?
        let confidenceLabel: String
        let confidenceTone: StatusPill.Tone
        let previousTargetLabel: String
        let proposedTargetLabel: String
        let deltaLabel: String
        let trendWeightLabel: String
        let velocityLabel: String
        let expenditureLabel: String
        let windowRangeLabel: String

        init<P: CoachingCheckInPresentationFields>(_ p: P) {
            recommendationLabel = p.recommendationLabel
            recommendationTone = CoachingFormat.pillTone(p.recommendationTone.rawValue)
            statusLabel = p.statusLabel
            statusTone = p.statusTone.map { CoachingFormat.pillTone($0.rawValue) }
            safetyAdjustmentLabels = p.safetyAdjustmentLabels
            holdReasonLabel = p.holdReasonLabel
            holdBadgeLabel = p.holdBadgeLabel
            confidenceLabel = p.confidenceLabel
            confidenceTone = CoachingFormat.pillTone(p.confidenceTone.rawValue)
            previousTargetLabel = p.previousTargetLabel
            proposedTargetLabel = p.proposedTargetLabel
            deltaLabel = p.deltaLabel
            trendWeightLabel = p.trendWeightLabel
            velocityLabel = p.velocityLabel
            expenditureLabel = p.expenditureLabel
            windowRangeLabel = p.windowRangeLabel
        }
    }

    package var body: some View {
        NavigationStack {
            Group {
                if let recordedCheckIn {
                    checkInForm(
                        proposal: recordedCheckIn.proposal, existing: recordedCheckIn,
                        presentation: recordedPresentation.map(PresentationCopy.init))
                } else if preview == nil, loadError == nil {
                    LoadingIndicator.screen(label: "Loading check-in")
                } else if let loadError, preview == nil {
                    LoadFailureView(title: "check-in", message: loadError) {
                        await loadPreview()
                    }
                } else if let preview {
                    let decision = recordedDecision(in: preview)
                    checkInForm(
                        proposal: decision?.proposal ?? preview.liveProposal, existing: decision,
                        presentation: preview.presentation.map(PresentationCopy.init),
                        previewFingerprint: preview.previewFingerprint)
                }
            }
            .navigationTitle("Weekly check-in")
            .navigationSubtitle(memberName)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                        .disabled(isDeciding || savingDayDate != nil)
                }
            }
            .task {
                if recordedCheckIn == nil { await loadPreview() }
            }
        }
        .interactiveDismissDisabled(isDeciding || savingDayDate != nil)
        .nativeSheet(.editor)
    }

    // MARK: - Main Form

    private func checkInForm(
        proposal: CheckInProposalSnapshot, existing: CoachingCheckInOut?,
        presentation: PresentationCopy?, previewFingerprint: String? = nil
    ) -> some View {
        Form {
            if let loadError {
                Section {
                    InlineLoadFailure(message: loadError, isRetrying: isLoading) { await loadPreview() }
                }
            }

            if !isOwner {
                Section {
                    Label(
                        "Shared read-only view. Only \(memberName) can classify uncertain days or decide check-ins.",
                        icon: .lock
                    )
                    .font(.callout)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }

            if let existing {
                existingDecisionSection(existing, presentation: presentation)
                if !proposal.uncertainDays.isEmpty {
                    Section("Uncertain days at decision") {
                        ForEach(proposal.uncertainDays, id: \.date.rawValue) { day in
                            uncertainDayRow(day, editable: false)
                        }
                    }
                }
                if !windowDays.isEmpty || windowDaysError != nil {
                    Section("Day completeness") {
                        windowDayContent
                    }
                }
            } else {
                uncertainDaysSection(proposal)
            }
            proposalSummarySection(proposal, presentation: presentation)
            explanationSection(proposal)

            if isOwner, existing == nil {
                ownerDecisionSection(proposal, previewFingerprint: previewFingerprint)
            }

            Section {
                Text("\(proposal.disclaimer) (\(proposal.algorithmVersion))")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        #if os(macOS)
            .formStyle(.grouped)
        #endif
        .cubbyScreen()
        .keyboardDismissBar()
    }

    // MARK: - Existing Decision Notice

    private func existingDecisionSection(
        _ existing: CoachingCheckInOut, presentation: PresentationCopy?
    ) -> some View {
        Section("Recorded decision") {
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text(CoachingFormat.fullDate(existing.checkInDate))
                    .font(.cubbyTitle)
                StatusPill(
                    text: presentation?.statusLabel ?? existing.status.rawValue.capitalized,
                    tone: presentation?.statusTone ?? .neutral
                )
            }
            if let accepted = existing.acceptedTargetKcal {
                LabeledContent("Accepted target", value: CoachingFormat.kcal(accepted))
            }
            if let reason = existing.editedReason, !reason.isEmpty {
                LabeledContent("Reason", value: reason)
            }
            Text("The proposal below is the snapshot recorded with this decision.")
                .font(.caption)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    // MARK: - Step 1: Uncertain Days

    private func uncertainDaysSection(_ proposal: CheckInProposalSnapshot) -> some View {
        Section {
            if let dayReviewError {
                ActionFailureNotice(title: "Couldn’t update day review", message: dayReviewError)
            }

            if proposal.uncertainDays.isEmpty {
                Label("No uncertain days in this check-in window.", icon: .approve)
                    .font(.callout)
                    .foregroundStyle(CubbyTokens.positive)
            } else {
                ForEach(proposal.uncertainDays, id: \.date.rawValue) { day in
                    uncertainDayRow(day, editable: isOwner)
                }
            }

            windowDayContent
        } header: {
            Text(
                proposal.uncertainDays.isEmpty
                    ? "Day completeness"
                    : "Uncertain days to confirm (\(proposal.uncertainDays.count))"
            )
        } footer: {
            Text(
                "Missing or untracked days are never equated with zero. Choose Fasting only for an intentional 0 kcal day."
            )
        }
    }

    @ViewBuilder private var windowDayContent: some View {
        if let windowDaysError {
            InlineLoadFailure(message: windowDaysError, isRetrying: isLoading) { await loadPreview() }
                .disabled(savingDayDate != nil || isDeciding)
        } else if !windowDays.isEmpty {
            DisclosureGroup(
                "Inspect all \(windowDays.count) days in window",
                isExpanded: $showAllWindowDays
            ) {
                ForEach(windowDays, id: \.date.rawValue) { day in
                    windowDayRow(day)
                }
            }
        }
    }

    private func uncertainDayRow(_ day: CoachingUncertainDay, editable: Bool) -> some View {
        let key = day.date.rawValue
        let isBusy = savingDayDate == key
        let noteOpen = expandedNoteDates.contains(key)
        let currentNote = dayNotes[key] ?? savedNote(for: day.date) ?? ""
        let summaryFacts: String = {
            var parts: [String] = [
                day.reason.map(CoachingFormat.dayReviewReasonLabel) ?? "Needs classification",
                "\(day.eatenFoodCount) eaten",
            ]
            if day.plannedFoodCount > 0 { parts.append("\(day.plannedFoodCount) planned") }
            if day.skippedFoodCount > 0 { parts.append("\(day.skippedFoodCount) skipped") }
            if day.hasEstimates { parts.append("includes estimates") }
            return parts.joined(separator: " · ")
        }()

        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text(CoachingFormat.weekdayDay(day.date))
                    .font(.cubbyTitle)
                Text(day.loggedKcal.map(CoachingFormat.kcal) ?? "No kcal")
                    .font(.cubbyData)
                    .foregroundStyle(CubbyTokens.foreground)
                if day.completeness != .uncertain {
                    StatusPill(
                        text: CoachingFormat.completenessLabel(day.completeness),
                        tone: CoachingFormat.completenessTone(day.completeness)
                    )
                }
            }

            Text(summaryFacts)
                .font(.caption)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
                .fixedSize(horizontal: false, vertical: true)

            if editable {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    ForEach(DayCompletenessReview.allCases, id: \.self) { option in
                        Button {
                            Task {
                                await saveDayReview(
                                    date: day.date, completeness: option, editedNote: dayNotes[key])
                            }
                        } label: {
                            Text(CoachingFormat.reviewOptionLabel(option))
                                .font(.caption.weight(option == .complete ? .semibold : .medium))
                                .foregroundStyle(CubbyTokens.foreground)
                                .padding(.horizontal, CubbyTokens.Space.sm)
                                .frame(minHeight: CubbyTokens.hitTarget)
                                .background(
                                    RoundedRectangle(
                                        cornerRadius: CubbyTokens.Radius.control, style: .continuous
                                    )
                                    .fill(option == .complete ? CubbyTokens.well : CubbyTokens.surface)
                                )
                                .overlay(
                                    RoundedRectangle(
                                        cornerRadius: CubbyTokens.Radius.control, style: .continuous
                                    )
                                    .strokeBorder(
                                        CubbyTokens.hairlineStrong,
                                        lineWidth: CubbyTokens.hairlineWidth
                                    )
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!canReviewDays)
                        .accessibilityLabel(
                            "Mark \(CoachingFormat.weekdayDay(day.date)) as \(CoachingFormat.reviewOptionLabel(option))"
                        )
                        .accessibilityHint(CoachingFormat.reviewOptionDetail(option))
                    }

                    Button {
                        if noteOpen {
                            expandedNoteDates.remove(key)
                        } else {
                            expandedNoteDates.insert(key)
                        }
                    } label: {
                        Text(
                            noteOpen
                                ? "Hide note"
                                : (currentNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                    ? "Add note" : "Edit note")
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.interaction)
                        .padding(.horizontal, CubbyTokens.Space.xs)
                        .frame(minHeight: CubbyTokens.hitTarget)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canReviewDays)
                }
                .padding(.top, CubbyTokens.Space.xs)

                if noteOpen {
                    TextField(
                        "Optional note (e.g., ate out, intentional fast)",
                        text: Binding(
                            get: { dayNotes[key] ?? savedNote(for: day.date) ?? "" },
                            set: { dayNotes[key] = $0 }
                        )
                    )
                    .font(.caption)
                    .disabled(!canReviewDays)
                }
                if isBusy {
                    LoadingIndicator(label: "Updating day and recomputing")
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private func windowDayRow(_ day: CoachingDayStatusOut) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline) {
                Text(CoachingFormat.weekdayDay(day.date))
                    .font(.subheadline.weight(.medium))
                Spacer()
                Text(day.intakeKcal.map(CoachingFormat.kcal) ?? "—")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                StatusPill(
                    text: CoachingFormat.completenessLabel(day.effectiveCompleteness),
                    tone: CoachingFormat.completenessTone(day.effectiveCompleteness)
                )
            }
            HStack(spacing: CubbyTokens.Space.sm) {
                Text(CoachingFormat.completenessSourceLabel(day.completenessSource))
                    .font(.caption2)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                if let reasonText = day.reviewReason.map(CoachingFormat.dayReviewReasonLabel) {
                    Text("· \(reasonText)")
                        .font(.caption2)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if let note = day.review?.note, !note.isEmpty {
                    Text("· \(note)")
                        .font(.caption2)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            if isOwner {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Menu {
                        ForEach(DayCompletenessReview.allCases, id: \.self) { option in
                            Button(CoachingFormat.reviewOptionLabel(option)) {
                                Task { await saveDayReview(date: day.date, completeness: option) }
                            }
                        }
                    } label: {
                        Text("Set status")
                            .font(.caption)
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .disabled(!canReviewDays)

                    if day.review != nil {
                        Button {
                            Task { await clearDayReview(date: day.date) }
                        } label: {
                            Text("Revert to inferred")
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.interaction)
                                .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .disabled(!canReviewDays)
                    }
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    // MARK: - Step 2: Proposal & Inputs

    private func proposalSummarySection(
        _ proposal: CheckInProposalSnapshot, presentation: PresentationCopy?
    ) -> some View {
        Section {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(
                    "Window \(presentation?.windowRangeLabel ?? CoachingFormat.dateRange(from: proposal.windowFrom, to: proposal.windowTo))"
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                Text(presentation?.recommendationLabel ?? proposal.recommendation.rawValue.capitalized)
                    .font(.cubbyHeadline)
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    if proposal.isHeld {
                        StatusPill(
                            text: presentation?.holdBadgeLabel ?? "Paused",
                            tone: .warning,
                            symbol: .paused
                        )
                    }
                    StatusPill(
                        text: presentation?.confidenceLabel
                            ?? CoachingFormat.confidenceLabel(proposal.confidence),
                        tone: presentation?.confidenceTone ?? .neutral
                    )
                }
            }

            if proposal.isHeld {
                WellInset {
                    Label(
                        presentation?.holdReasonLabel ?? "Keeping your current estimate steady.",
                        icon: .paused
                    )
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.warningInk)
                }
            }

            LabeledContent {
                Text(presentation?.previousTargetLabel ?? CoachingFormat.kcal(proposal.previousTargetKcal))
            } label: {
                metricLabel("Previous target", icon: .calories)
            }
            LabeledContent {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Text(
                        presentation?.proposedTargetLabel ?? CoachingFormat.kcal(proposal.proposedTargetKcal)
                    )
                    .font(.cubbyData.weight(.semibold))
                    if let delta = proposal.deltaKcal {
                        Text("(\(presentation?.deltaLabel ?? CoachingFormat.signedKcal(delta)))")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            } label: {
                metricLabel("Proposed target", icon: .calories)
            }

            if let macros = proposal.proposedMacroTargets {
                LabeledContent("Proposed daily avg macros") {
                    let protein = CoachingFormat.grams(macros.average.proteinG)
                    let carbs = CoachingFormat.grams(macros.average.carbsG)
                    let fat = CoachingFormat.grams(macros.average.fatG)
                    WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                        metricLabel("P \(protein)", icon: .protein)
                        metricLabel("C \(carbs)", icon: .carbs)
                        metricLabel("F \(fat)", icon: .fat)
                    }
                    .font(.caption.monospacedDigit())
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(
                        "Protein \(protein), Carbs \(carbs), Fat \(fat)"
                    )
                }
            }

            LabeledContent {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Text(presentation?.trendWeightLabel ?? CoachingFormat.weight(proposal.trendWeightKg))
                        .font(.cubbyData)
                    if let velocity = proposal.weightVelocityKgPerWeek {
                        Text("(\(presentation?.velocityLabel ?? CoachingFormat.velocity(velocity)))")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            } label: {
                metricLabel("Trend weight", icon: .weight)
            }

            LabeledContent {
                VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                    Text(presentation?.expenditureLabel ?? CoachingFormat.kcal(proposal.expenditureKcal))
                        .font(.cubbyData)
                    if let margin = proposal.expenditureUncertaintyKcal {
                        Text(CoachingFormat.modelMargin(margin))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            } label: {
                metricLabel("Adaptive expenditure", icon: .energyExpenditure)
            }

            LabeledContent("\(SharedConstants.coachingCoverageWindowDays)-day inputs") {
                Text(
                    "\(proposal.validIntakeDays14) intake · \(proposal.weighInDays14) weigh-ins · \(proposal.partialOrUncertainDays14) partial/uncertain"
                        + (proposal.fastingDays14 > 0 ? " · \(proposal.fastingDays14) fasting" : "")
                )
                .font(.caption.monospacedDigit())
                .multilineTextAlignment(.trailing)
            }

            let safetyLabels = presentation?.safetyAdjustmentLabels ?? []
            if !safetyLabels.isEmpty {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("Safety guardrails applied")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                        ForEach(safetyLabels, id: \.self) { label in
                            StatusPill(
                                text: label,
                                tone: .neutral,
                                symbol: .security
                            )
                        }
                    }
                }
            }
        } header: {
            Text("Proposal for \(CoachingFormat.fullDate(proposal.checkInDate))")
        }
    }

    private func explanationSection(_ proposal: CheckInProposalSnapshot) -> some View {
        Section("How this was calculated") {
            if proposal.explanationSteps.isEmpty {
                Text("No explanation steps returned.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            } else {
                ForEach(proposal.explanationSteps, id: \.key) { step in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack(alignment: .firstTextBaseline) {
                            Text(step.title)
                                .font(.subheadline.weight(.medium))
                            Spacer()
                            if case .value(let numeric?) = step.value {
                                let unitText: String =
                                    if case .value(let u?) = step.unit, !u.isEmpty {
                                        " \(u)"
                                    } else {
                                        ""
                                    }
                                Text("\(ValueFormat.count(numeric, maxFractionDigits: 2))\(unitText)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                        Text(step.detail)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    // MARK: - Step 3: Owner Decision

    private func ownerDecisionSection(
        _ proposal: CheckInProposalSnapshot, previewFingerprint: String?
    ) -> some View {
        let validationError = decisionValidationError
        let canSubmit = canMutate && previewFingerprint != nil && validationError == nil
        return Section {
            if let decisionError {
                ActionFailureNotice(
                    title: "Couldn’t record decision",
                    message: decisionError,
                    canRetry: canSubmit && !decisionNeedsReview
                ) {
                    Task { await submitDecision(proposal: proposal, previewFingerprint: previewFingerprint) }
                }
            }
            if previewFingerprint == nil {
                InlineLoadFailure(
                    message: "Couldn’t verify this proposal. Refresh the check-in before deciding.",
                    isRetrying: isLoading
                ) { await loadPreview() }
            }

            ChoiceStrip(
                "Decision",
                selection: $decision,
                options: [(.accept, "Accept"), (.edit, "Edit"), (.skip, "Skip")],
                showsTitle: true
            )

            if decision == .edit {
                LabeledContent("Custom calorie target") {
                    TextField("kcal", text: $editedCalories.text)
                        .multilineTextAlignment(.trailing)
                        .monospacedDigit()
                        #if os(iOS)
                            .keyboardType(.numberPad)
                        #endif
                        .frame(maxWidth: 120)
                }

                Toggle("Override protein target", isOn: $useCustomProtein)
                if useCustomProtein {
                    Stepper(value: $editedProteinGrams, in: 40...400, step: 5) {
                        LabeledContent("Protein", value: CoachingFormat.grams(editedProteinGrams))
                    }
                }

                Toggle("Override fat share", isOn: $useCustomFatShare)
                if useCustomFatShare {
                    Stepper(value: $editedFatSharePct, in: 20...60, step: 1) {
                        LabeledContent("Fat share", value: "\(editedFatSharePct)%")
                    }
                }
            }

            if decision == .accept, !showAcceptNote, decisionReason.isEmpty {
                Button {
                    showAcceptNote = true
                } label: {
                    Text("Add optional note")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.interaction)
                        .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
            } else {
                TextField(
                    reasonPlaceholder,
                    text: $decisionReason,
                    axis: .vertical
                )
                .lineLimit(2...4)
            }

            if let errorText = validationError {
                Label(errorText, icon: .warning)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.warning)
            }

            Button {
                Task { await submitDecision(proposal: proposal, previewFingerprint: previewFingerprint) }
            } label: {
                HStack {
                    Spacer()
                    if isDeciding {
                        LoadingIndicator(label: "Saving decision")
                    } else {
                        Label(confirmButtonTitle(proposal: proposal), icon: confirmButtonIcon)
                    }
                    Spacer()
                }
            }
            .buttonStyle(.cubby(.primary, fullWidth: true))
            .disabled(!canSubmit)
        } header: {
            Text("Your decision")
        } footer: {
            Text(
                "Decisions are recorded with the algorithm version and frozen proposal snapshot. Later historical corrections won't silently overwrite your accepted target."
            )
        }
    }

    private func metricLabel(_ title: String, icon: CubbyIcon) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            NutritionMetricIcon(icon: icon)
            Text(title)
        }
    }

    private var reasonPlaceholder: String {
        switch decision {
        case .accept: "Optional note (e.g., feels sustainable)"
        case .edit: "Reason for custom target (e.g., travel week, training block)"
        case .skip: "Reason for skipping (e.g., illness, vacation)"
        case .unrecognized: "Optional reason"
        }
    }

    private func confirmButtonTitle(proposal: CheckInProposalSnapshot) -> String {
        switch decision {
        case .accept:
            proposal.isHeld ? "Confirm hold" : "Accept proposal"
        case .edit:
            "Save custom target"
        case .skip:
            "Skip this check-in"
        case .unrecognized:
            "Save decision"
        }
    }

    private var confirmButtonIcon: CubbyIcon {
        switch decision {
        case .accept: .approve
        case .edit: .edit
        case .skip: .paused
        case .unrecognized: .check
        }
    }

    private var decisionValidationError: String? {
        guard decision == .edit else { return nil }
        guard let kcal = editedCalories.value else {
            return "Enter a whole calorie target to save an edited decision."
        }
        if kcal < calorieFloorKcal {
            return "Target cannot be below your safety floor (\(CoachingFormat.kcal(calorieFloorKcal)))."
        }
        if kcal > CoachingFormat.maxCalorieCeilingKcal {
            return "Target cannot exceed \(CoachingFormat.kcal(CoachingFormat.maxCalorieCeilingKcal))."
        }
        return nil
    }

    // MARK: - API Operations

    private func loadPreview(afterDecisionConflict: Bool = false) async {
        guard !isLoading, !isDeciding || afterDecisionConflict else { return }
        isLoading = true
        loadError = nil
        hasWindowDays = false
        windowDays = []
        windowDaysError = nil
        defer { isLoading = false }
        do {
            let result = try await appModel.client.previewCoachingCheckIn(
                PreviewCoachingCheckInInput(
                    memberId: memberId, checkInDate: preview?.checkInDate ?? checkInDate)
            )
            guard !Task.isCancelled else { return }
            preview = result
            let existing = recordedDecision(in: result)
            if existing == nil {
                seedDecisionFieldsIfNeeded(from: result)
            }
            let proposal = existing?.proposal ?? result.liveProposal
            do {
                let reviewList = try await appModel.client.coachingDayReviews(
                    ListCoachingDayReviewsInput(
                        memberId: memberId,
                        from: proposal.windowFrom,
                        to: proposal.windowTo
                    )
                )
                guard !Task.isCancelled else { return }
                windowDays = reviewList.days.reversed()
                hasWindowDays = true
            } catch {
                if !Task.isCancelled { windowDaysError = error.userMessage }
            }
        } catch {
            if !Task.isCancelled {
                loadError = error.userMessage
            }
        }
    }

    private func recordedDecision(in preview: CoachingCheckInPreviewOut) -> CoachingCheckInOut? {
        guard let existing = preview.existingDecision, existing.status != .proposed else { return nil }
        return existing
    }

    private func seedDecisionFieldsIfNeeded(from result: CoachingCheckInPreviewOut) {
        guard !didSeedDecisionFields else { return }
        didSeedDecisionFields = true
        let baseKcal =
            result.liveProposal.proposedTargetKcal
            ?? result.liveProposal.previousTargetKcal
            ?? result.existingDecision?.acceptedTargetKcal
            ?? 2000
        editedCalories.text = "\(max(baseKcal, calorieFloorKcal))"
        if let protein = result.liveProposal.proposedMacroTargets?.average.proteinG {
            editedProteinGrams = min(max(protein, 40), 400)
        }
    }

    private func savedNote(for date: PlainDate) -> String? {
        windowDays.first { $0.date == date }?.review?.note
    }

    private func saveDayReview(
        date: PlainDate, completeness: DayCompletenessReview, editedNote: String? = nil
    ) async {
        let trimmedEdit = editedNote?.trimmingCharacters(in: .whitespacesAndNewlines)
        let note: NativeField<String?> =
            if let trimmedEdit {
                .value(trimmedEdit.isEmpty ? nil : trimmedEdit)
            } else {
                .absent
            }
        await mutateDayReview(for: date, clearDraftNote: editedNote != nil) {
            _ = try await appModel.client.saveCoachingDayReview(
                SaveCoachingDayReviewInput(
                    memberId: memberId,
                    date: date,
                    completeness: completeness,
                    note: note
                )
            )
        }
    }

    private func clearDayReview(date: PlainDate) async {
        await mutateDayReview(for: date, clearDraftNote: true) {
            _ = try await appModel.client.clearCoachingDayReview(
                ClearCoachingDayReviewInput(memberId: memberId, date: date)
            )
        }
    }

    private func mutateDayReview(
        for date: PlainDate, clearDraftNote: Bool, operation: () async throws -> Void
    ) async {
        guard canReviewDays, windowDays.contains(where: { $0.date == date }) else { return }
        let key = date.rawValue
        savingDayDate = key
        dayReviewError = nil
        defer { savingDayDate = nil }
        do {
            try await operation()
            if clearDraftNote { dayNotes[key] = nil }
            await loadPreview()
            await onChanged()
        } catch {
            if !Task.isCancelled {
                dayReviewError = error.userMessage
                await loadPreview()
            }
        }
    }

    private func submitDecision(proposal: CheckInProposalSnapshot, previewFingerprint: String?) async {
        guard canMutate, let preview, recordedDecision(in: preview) == nil,
            let previewFingerprint, preview.previewFingerprint == previewFingerprint,
            preview.liveProposal == proposal, decisionValidationError == nil
        else { return }
        isDeciding = true
        decisionError = nil
        decisionNeedsReview = false
        defer { isDeciding = false }

        let trimmedReason = decisionReason.trimmingCharacters(in: .whitespacesAndNewlines)
        let input = DecideCoachingCheckInInput(
            memberId: memberId,
            checkInDate: proposal.checkInDate,
            expectedPreviewFingerprint: previewFingerprint,
            decision: decision,
            editedTargetKcal: decision == .edit ? editedCalories.value : nil,
            editedProteinG: decision == .edit && useCustomProtein ? editedProteinGrams : nil,
            editedFatSharePct: decision == .edit && useCustomFatShare ? Double(editedFatSharePct) : nil,
            reason: .value(trimmedReason.isEmpty ? nil : trimmedReason)
        )

        do {
            _ = try await appModel.client.decideCoachingCheckIn(input)
            await onChanged()
            dismiss()
        } catch {
            if !Task.isCancelled {
                decisionError = error.userMessage
                if let apiError = error as? CubbyAPIError,
                    apiError.detail?.code == "RECORD_WORK_STALE"
                        || apiError.detail?.code == "CONSTRAINT_VIOLATION"
                {
                    decisionNeedsReview = true
                    await loadPreview(afterDecisionConflict: true)
                }
            }
        }
    }
}
