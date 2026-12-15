import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Compact seven-day strip: each day's eaten calories as a ring against the person's target,
/// planned intake as a muted extension, and a mark when the day is reviewed as incomplete.
struct DiaryWeekStrip: View {
    let model: NutritionDiaryModel
    let selectedDay: String
    let onSelect: (String) -> Void
    let onShiftWeek: (Int) -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var days: [String] {
        DiaryWeekMath.days(from: DiaryWeekMath.weekStart(for: selectedDay) ?? selectedDay)
    }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            shiftButton(-1)
            if dynamicTypeSize.isAccessibilitySize {
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: CubbyTokens.Space.xs) { cells }
                    }
                    .onAppear { proxy.scrollTo(selectedDay, anchor: .center) }
                    .onChange(of: selectedDay) { _, day in proxy.scrollTo(day, anchor: .center) }
                }
            } else {
                HStack(spacing: 2) { cells }
            }
            shiftButton(1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Week")
    }

    @ViewBuilder private var cells: some View {
        ForEach(days, id: \.self) { day in
            DiaryWeekDayCell(
                day: day,
                summary: model.weekDay(day),
                target: model.stripCalorieTarget(for: day),
                isSelected: day == selectedDay,
                isToday: day == HouseholdDay.string(for: .now),
                stretches: !dynamicTypeSize.isAccessibilitySize
            ) {
                onSelect(day)
            }
            .id(day)
        }
    }

    private func shiftButton(_ direction: Int) -> some View {
        Button {
            onShiftWeek(direction)
        } label: {
            Image(direction < 0 ? CubbyIcon.chevronLeft : CubbyIcon.chevronRight)
                .font(.caption.weight(.semibold))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(width: 24, height: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(direction < 0 ? "Previous week" : "Next week")
        .keyboardShortcut(direction < 0 ? .leftArrow : .rightArrow, modifiers: [.command, .option])
    }
}

private struct DiaryWeekDayCell: View {
    let day: String
    let summary: DiaryWeekDaySummary?
    let target: Double?
    let isSelected: Bool
    let isToday: Bool
    let stretches: Bool
    let action: () -> Void

    @ScaledMetric(relativeTo: .subheadline) private var ringSize: CGFloat = 34

    private var date: Date? { HouseholdDay.date(from: day) }

    private var weekdayText: String {
        DatePresentation.format(day: day, as: .weekdayShort) ?? ""
    }

    private var dayNumber: String {
        guard let date else { return day }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        return "\(calendar.component(.day, from: date))"
    }

    private var eatenFraction: Double {
        guard let target, target > 0, let kcal = summary?.eatenKcal else { return 0 }
        return max(0, kcal / target)
    }

    private var projectedFraction: Double {
        guard let target, target > 0, let kcal = summary?.projectedKcal else { return 0 }
        return max(0, kcal / target)
    }

    private var isOver: Bool { eatenFraction > 1.02 }

    var body: some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Text(weekdayText)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(isToday ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary)
                ZStack {
                    ring
                    Text(dayNumber)
                        .font(
                            .subheadline.weight(isSelected || isToday ? .semibold : .regular)
                                .monospacedDigit()
                        )
                        .foregroundStyle(isToday ? CubbyTokens.interaction : CubbyTokens.foreground)
                }
                .frame(width: ringSize, height: ringSize)
                statusMark
            }
            .padding(.vertical, 6)
            .frame(maxWidth: stretches ? .infinity : nil)
            .frame(minWidth: ringSize + 8, minHeight: CubbyTokens.hitTarget)
            .background {
                if isSelected {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                        .fill(CubbyTokens.linkSurface)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityText)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var ring: some View {
        ZStack {
            Circle()
                .stroke(CubbyTokens.hairline, lineWidth: 3)
            if projectedFraction > eatenFraction {
                Circle()
                    .trim(from: 0, to: min(projectedFraction, 1))
                    .stroke(
                        CubbyTokens.interaction.opacity(0.28),
                        style: StrokeStyle(lineWidth: 3, lineCap: .round)
                    )
                    .rotationEffect(.degrees(-90))
            }
            if eatenFraction > 0 {
                Circle()
                    .trim(from: 0, to: min(eatenFraction, 1))
                    .stroke(
                        isOver ? CubbyTokens.urgency : CubbyTokens.interaction,
                        style: StrokeStyle(lineWidth: 3, lineCap: .round)
                    )
                    .rotationEffect(.degrees(-90))
            }
        }
        .padding(1.5)
        .accessibilityHidden(true)
    }

    @ViewBuilder private var statusMark: some View {
        if summary?.isReviewedIncomplete == true {
            Image(.partial)
                .font(.system(size: 8, weight: .bold))
                .foregroundStyle(CubbyTokens.warningInk)
                .frame(height: 8)
        } else if summary?.status == .planned || summary?.status == .partial {
            Circle()
                .strokeBorder(CubbyTokens.graphiteSecondary, lineWidth: 1)
                .frame(width: 5, height: 5)
                .frame(height: 8)
        } else if (summary?.entries ?? 0) > 0 {
            Circle()
                .fill(CubbyTokens.graphiteSecondary)
                .frame(width: 4, height: 4)
                .frame(height: 8)
        } else {
            Color.clear.frame(width: 4, height: 8)
        }
    }

    private var accessibilityText: String {
        var parts: [String] = [
            DatePresentation.format(day: day, as: .weekdayLongMonthDay) ?? day
        ]
        if isToday { parts.append("today") }
        if let kcal = summary?.eatenKcal, kcal > 0 {
            if let target {
                parts.append(
                    "\(NutritionFormat.kcal(kcal)) of \(NutritionFormat.kcal(target)) kilocalories eaten")
            } else {
                parts.append("\(NutritionFormat.kcal(kcal)) kilocalories eaten")
            }
        } else if (summary?.entries ?? 0) == 0 {
            parts.append("nothing logged")
        }
        if let planned = summary?.planned, planned > 0 {
            parts.append("\(planned) planned")
        }
        if let review = summary?.review, review != .complete {
            parts.append("reviewed as \(CoachingFormat.reviewOptionLabel(review).lowercased())")
        }
        return parts.joined(separator: ", ")
    }
}

/// Full-width notice when the selected day is reviewed as partial, fasting, or untracked.
struct DiaryDayReviewBanner: View {
    let summary: DiaryWeekDaySummary
    let onReview: () -> Void

    var body: some View {
        if let review = summary.review, review != .complete {
            Button(action: onReview) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Image(.partial)
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.warningInk)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title(review))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(CubbyTokens.foreground)
                        Text(
                            summary.reviewNote?.isEmpty == false
                                ? summary.reviewNote ?? ""
                                : CoachingFormat.reviewOptionDetail(review)
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Text("Change")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(CubbyTokens.interaction)
                    Image(.chevronRight)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.sm)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget, alignment: .leading)
                .background(
                    CubbyTokens.warningSurface,
                    in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Correct this day's review")
            .accessibilityIdentifier("nutrition.dayReview.banner")
        }
    }

    private func title(_ review: DayCompletenessReview) -> String {
        switch review {
        case .partial: "Day is marked partially logged"
        case .fasting: "Day is marked as fasting"
        case .untracked: "Day is marked untracked"
        default: "Day is reviewed"
        }
    }
}

/// Marks the selected day complete, partial, fasting, or untracked for the person being viewed,
/// or clears the review so completeness is inferred again.
struct DiaryDayReviewSheet: View {
    let model: NutritionDiaryModel

    @Environment(\.dismiss) private var dismiss
    @State private var choice: DayCompletenessReview?
    @State private var note: String
    @State private var isSaving = false
    @State private var errorMessage: String?

    init(model: NutritionDiaryModel) {
        self.model = model
        let summary = model.selectedWeekDay
        _choice = State(initialValue: summary?.review)  // state-init-ok
        _note = State(initialValue: summary?.reviewNote ?? "")  // state-init-ok
    }

    private var existing: DayCompletenessReview? { model.selectedWeekDay?.review }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.callout)
                            .foregroundStyle(CubbyTokens.destructive)
                    }
                }
                Section {
                    ForEach(DayCompletenessReview.allCases, id: \.self) { option in
                        Button {
                            choice = option
                        } label: {
                            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(CoachingFormat.reviewOptionLabel(option))
                                        .font(.body)
                                        .foregroundStyle(CubbyTokens.foreground)
                                    Text(CoachingFormat.reviewOptionDetail(option))
                                        .font(.caption)
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: CubbyTokens.Space.sm)
                                if choice == option {
                                    Image(.check)
                                        .foregroundStyle(CubbyTokens.interaction)
                                        .accessibilityHidden(true)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(choice == option ? .isSelected : [])
                    }
                } header: {
                    Text(dayTitle)
                } footer: {
                    Text("Coaching leaves partial and untracked days out of energy balance.")
                }

                Section("Note") {
                    TextField("Optional note", text: $note, axis: .vertical)
                        .lineLimit(1...4)
                }

                if existing != nil {
                    Section {
                        Button("Clear review", role: .destructive) {
                            Task { await clear() }
                        }
                        .disabled(isSaving)
                    } footer: {
                        Text("Cubby infers the day's completeness again from what is logged.")
                    }
                }
            }
            .navigationTitle("Review day")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(choice == nil || isSaving)
                }
            }
        }
    }

    private var dayTitle: String {
        let date = DatePresentation.format(day: model.day, as: .weekdayLongMonthDay) ?? model.day
        if let name = model.primaryPerson?.name, model.people.count > 1 { return "\(name) · \(date)" }
        return date
    }

    private func save() async {
        guard let choice else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            try await model.saveDayReview(choice, note: note)
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }

    private func clear() async {
        isSaving = true
        defer { isSaving = false }
        do {
            try await model.clearDayReview()
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }
}
