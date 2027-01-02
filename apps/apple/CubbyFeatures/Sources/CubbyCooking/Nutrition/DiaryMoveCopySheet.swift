import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Move or copy diary lines, or repeat a food combination, onto any day and meal slot.
/// Copy and repeat edit each food's amount and who it is for before one `diary.log` batch;
/// move keeps amounts and intake intent (`diary.move`).
struct DiaryMoveCopySheet: View {
    enum Mode: Hashable {
        case move
        case copy
        case repeatFoods(title: String, day: String? = nil)
    }

    private struct DestinationRead: Hashable {
        let day: String
        let attempt: Int
    }

    enum Diner: Hashable {
        case person(String)
        case both
    }

    let model: NutritionDiaryModel
    let mode: Mode
    @Environment(\.dismiss) private var dismiss
    @State private var entries: [DiaryEntrySelection]
    @State private var targetDay: String
    @State private var targetSlot: DiaryMealSlot
    @State private var drafts: [DiaryLogDraft]
    @State private var included: Set<String>
    @State private var amountTexts: [String: String]
    @State private var diner: Diner
    @State private var destinations: [EntityRow] = []
    @State private var destinationID: String?
    @State private var loadedDay: String?
    @State private var destinationLoadError: String?
    @State private var destinationAttempt = 0
    @State private var choosingDate = false
    @State private var isSaving = false
    @State private var committedDestinationID: String?
    @State private var moveNeedsVerification = false
    @State private var errorMessage: String?
    private let originals: [String: DiaryAmount]

    init(
        model: NutritionDiaryModel,
        mode: Mode,
        entries: [DiaryEntrySelection] = [],
        drafts: [DiaryLogDraft] = [],
        initialSlot: DiaryMealSlot? = nil
    ) {
        self.model = model
        self.mode = mode
        _entries = State(initialValue: entries)  // state-init-ok
        let seeded =
            drafts.isEmpty
            ? entries.compactMap { DiaryLogDraft(food: $0.food, personID: $0.personID) }
            : drafts
        let firstSlot =
            initialSlot
            ?? entries.first?.food.meal.map(DiaryMealSlot.from(meal:))
            ?? DiaryMealSlot.defaultForCurrentTime()
        let defaultDay: String =
            switch mode {
            case .move: model.day
            case .repeatFoods(_, let day): day ?? model.day
            case .copy: NutritionFormat.shiftDay(model.day, by: 1) ?? model.day
            }
        let people = Set(seeded.map(\.personID))
        let startDiner: Diner =
            people.count > 1 ? .both : .person(people.first ?? model.activePersonID ?? "")
        _targetDay = State(initialValue: defaultDay)  // state-init-ok
        _targetSlot = State(initialValue: firstSlot == .unslotted ? .snack : firstSlot)  // state-init-ok
        _drafts = State(initialValue: seeded)  // state-init-ok
        _included = State(initialValue: Set(seeded.map(\.id)))  // state-init-ok
        _amountTexts = State(  // state-init-ok
            initialValue: Dictionary(
                seeded.map { ($0.id, $0.amount.map { $0.editingText } ?? "") },
                uniquingKeysWith: { first, _ in first }))
        _diner = State(initialValue: startDiner)  // state-init-ok
        originals = Dictionary(
            seeded.compactMap { draft in draft.amount.map { (draft.id, $0) } },
            uniquingKeysWith: { first, _ in first })
    }

    private var isMove: Bool { mode == .move }

    private var title: String {
        switch mode {
        case .move: entries.count == 1 ? "Move entry" : "Move \(entries.count) entries"
        case .copy: "Copy foods"
        case .repeatFoods(let title, _): title
        }
    }

    private var confirmLabel: String {
        switch mode {
        case .move: "Move"
        case .copy: "Copy"
        case .repeatFoods: "Log"
        }
    }

    /// Parses a strictly positive finite decimal, honoring the locale's decimal separator.
    static func parsePositiveAmount(_ raw: String, locale: Locale = .current) -> Double? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let separator = locale.decimalSeparator ?? "."
        let normalized = text.replacingOccurrences(of: separator, with: ".")
        guard let value = Double(normalized), value.isFinite, value > 0 else { return nil }
        return value
    }

    /// Resolves edited drafts for the chosen diner(s). Returns `nil` when no drafts are included
    /// or any included draft with an editable amount has an invalid, zero, or negative entry.
    static func resolveDrafts(
        _ drafts: [DiaryLogDraft],
        included: Set<String>,
        amountTexts: [String: String],
        diner: Diner,
        people: [String],
        locale: Locale = .current
    ) -> [DiaryLogDraft]? {
        var edited: [DiaryLogDraft] = []
        for draft in drafts where included.contains(draft.id) {
            var next = draft
            if let existing = draft.amount {
                guard let text = amountTexts[draft.id],
                    let value = parsePositiveAmount(text, locale: locale)
                else { return nil }
                next.amount = DiaryAmount(value: value, unit: existing.unit)
            }
            edited.append(next)
        }
        guard !edited.isEmpty else { return nil }
        switch diner {
        case .person(let id):
            return edited.map { draft in
                var copy = draft
                copy.personID = id
                return copy
            }
        case .both:
            return Self.draftsForBoth(edited, originals: drafts, people: people)
        }
    }

    /// Edited drafts for the chosen diner(s), with amounts parsed from the fields.
    private var resolvedDrafts: [DiaryLogDraft]? {
        Self.resolveDrafts(
            drafts, included: included, amountTexts: amountTexts, diner: diner,
            people: model.people.map(\.id))
    }

    static func draftsForBoth(
        _ edited: [DiaryLogDraft], originals: [DiaryLogDraft], people: [String]
    ) -> [DiaryLogDraft] {
        // Editing the inclusion list does not change whether the source was already split.
        guard Set(originals.map(\.personID)).count <= 1 else { return edited }
        return people.flatMap { personID in
            edited.map { draft in
                DiaryLogDraft(
                    id: "\(draft.id)|\(personID)", name: draft.name, source: draft.source,
                    personID: personID, amount: draft.amount, isEstimate: draft.isEstimate,
                    fdcID: draft.fdcID, portionDescription: draft.portionDescription)
            }
        }
    }

    private var choices: [EntityRow] {
        destinations.filter {
            DiaryMealSlot.from(mealType: $0.raw.recordValue("mealType")?.stringValue) == targetSlot
        }
    }

    private var canSave: Bool {
        guard loadedDay == targetDay,
            committedDestinationID != nil || choices.count < 2
                || choices.contains(where: { $0.id == destinationID })
        else { return false }
        if isMove { return !entries.isEmpty && !isSaving && !moveNeedsVerification }
        guard let ready = resolvedDrafts else { return false }
        return !ready.isEmpty && ready.allSatisfy(\.isComplete) && !isSaving
    }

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
                if let destinationLoadError {
                    Section {
                        InlineLoadFailure(message: destinationLoadError) { destinationAttempt += 1 }
                    }
                }
                destinationSection
                    .disabled(isSaving || committedDestinationID != nil || moveNeedsVerification)
                if isMove {
                    moveListSection
                } else {
                    if model.people.count > 1 { dinerSection }
                    draftsSection
                }
            }
            .interactiveDismissDisabled(isSaving)
            .task(id: DestinationRead(day: targetDay, attempt: destinationAttempt)) {
                let day = targetDay
                destinationID = nil
                loadedDay = nil
                destinations = []
                destinationLoadError = nil
                do {
                    let rows = try await model.previewMeals(on: day)
                    guard !Task.isCancelled, day == targetDay else { return }
                    destinations = rows
                    loadedDay = day
                } catch {
                    if !Task.isCancelled, day == targetDay { destinationLoadError = error.userMessage }
                }
            }
            .onChange(of: targetSlot) { destinationID = nil }
            .navigationTitle(title)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(committedDestinationID == nil && !moveNeedsVerification ? "Cancel" : "Close") {
                        dismiss()
                    }
                    .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(confirmLabel) { Task { await save() } }
                        .disabled(!canSave)
                }
            }
        }
    }

    // MARK: - Sections

    private var destinationSection: some View {
        Section("To") {
            MealSlotPicker(selection: $targetSlot)
            if choices.count > 1 {
                Picker("Destination", selection: $destinationID) {
                    Text("Choose a meal").tag(String?.none)
                    ForEach(Array(choices.enumerated()), id: \.element.id) { index, row in
                        Text("\(index + 1). \(row.title)").tag(Optional(row.id))
                    }
                }
            } else if loadedDay != targetDay && destinationLoadError == nil {
                ProgressView("Checking meals")
            }
            LabeledContent("Day") {
                Button(DatePresentation.format(day: targetDay, as: .weekdayMonthDay) ?? targetDay) {
                    choosingDate = true
                }
                .popover(isPresented: $choosingDate) {
                    DatePicker("Day", selection: targetDate, displayedComponents: .date)
                        .datePickerStyle(.graphical)
                        .labelsHidden()
                        .environment(\.timeZone, HouseholdDay.timeZone)
                        .padding(CubbyTokens.Space.md)
                        .frame(minWidth: 300)
                        .presentationCompactAdaptation(.popover)
                }
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(quickDays, id: \.day) { option in
                        CubbyButton(option.label, role: option.day == targetDay ? .primary : .quiet) {
                            targetDay = option.day
                        }
                        .accessibilityAddTraits(option.day == targetDay ? .isSelected : [])
                    }
                }
            }
            .listRowInsets(
                EdgeInsets(top: 4, leading: CubbyTokens.Space.md, bottom: 4, trailing: CubbyTokens.Space.md))
        }
    }

    private var quickDays: [(day: String, label: String)] {
        let today = HouseholdDay.string(for: .now)
        var options: [(String, String)] = []
        if model.day != today {
            options.append((model.day, "This day"))
        }
        options.append((today, "Today"))
        if let tomorrow = NutritionFormat.shiftDay(today, by: 1) { options.append((tomorrow, "Tomorrow")) }
        if let yesterday = NutritionFormat.shiftDay(today, by: -1) {
            options.append((yesterday, "Yesterday"))
        }
        var seen = Set<String>()
        return options.filter { seen.insert($0.0).inserted }.map { (day: $0.0, label: $0.1) }
    }

    private var targetDate: Binding<Date> {
        Binding(
            get: { HouseholdDay.date(from: targetDay) ?? .now },
            set: {
                targetDay = HouseholdDay.string(for: $0)
                choosingDate = false
            })
    }

    private var moveListSection: some View {
        Section {
            ForEach(entries) { entry in
                HStack(spacing: CubbyTokens.Space.sm) {
                    MediaCover(
                        url: model.mark(for: entry.food.markKey)?.imageURL, size: 32,
                        symbol: entry.food.diaryIcon, emoji: model.mark(for: entry.food.markKey)?.emoji,
                        contentMode: .fill
                    )
                    .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(entry.food.name)
                            .font(.subheadline.weight(.medium))
                        Text(personPrefix(entry.personID) + entry.food.amountDescription)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        } footer: {
            Text("Amounts and eaten, planned, or skipped states stay as they are.")
        }
    }

    private var dinerSection: some View {
        Section("For") {
            Picker("For", selection: $diner) {
                ForEach(model.people) { person in
                    Text(person.name).tag(Diner.person(person.id))
                }
                Text("Both").tag(Diner.both)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
        }
    }

    private var draftsSection: some View {
        Section {
            ForEach(drafts) { draft in
                draftRow(draft)
            }
        } header: {
            Text(drafts.count == 1 ? "Food" : "Foods")
        } footer: {
            if case .repeatFoods = mode {
                Text("Uncheck a food to leave it out. Review each amount before logging.")
            }
        }
    }

    private func draftRow(_ draft: DiaryLogDraft) -> some View {
        let isOn = included.contains(draft.id)
        let binding = Binding<String>(
            get: { amountTexts[draft.id] ?? "" },
            set: { amountTexts[draft.id] = $0 })
        return HStack(spacing: CubbyTokens.Space.sm) {
            Button {
                if isOn { included.remove(draft.id) } else { included.insert(draft.id) }
            } label: {
                Image(isOn ? CubbyIcon.checkboxChecked : CubbyIcon.checkbox)
                    .font(.title3)
                    .foregroundStyle(isOn ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary)
                    .frame(minWidth: 28, minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isOn ? "Leave out \(draft.name)" : "Include \(draft.name)")
            .accessibilityAddTraits(isOn ? .isSelected : [])

            MediaCover(
                url: model.mark(for: draft.markKey)?.imageURL, size: 32, symbol: draft.icon,
                emoji: model.mark(for: draft.markKey)?.emoji, contentMode: .fill
            )
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(draft.name)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(isOn ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary)
                if model.people.count > 1, case .both = diner, Set(drafts.map(\.personID)).count > 1 {
                    Text(model.people.first(where: { $0.id == draft.personID })?.name ?? "")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if let unit = draft.amount?.unit {
                TextField("0", text: binding)
                    .multilineTextAlignment(.trailing)
                    #if os(iOS)
                        .keyboardType(.decimalPad)
                    #endif
                    .frame(width: 64)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .background(CubbyTokens.well, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well))
                    .disabled(!isOn)
                    .accessibilityLabel("\(draft.name) amount in \(unit)")
                Text(unit)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(1)
                    .frame(minWidth: 32, alignment: .leading)
            } else {
                Text("Entered macros")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private func personPrefix(_ personID: String) -> String {
        guard model.people.count > 1, let name = model.people.first(where: { $0.id == personID })?.name
        else { return "" }
        return "\(name) · "
    }

    // MARK: - Save

    private func save() async {
        guard canSave, !model.isMutating else { return }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            if isMove {
                try await model.moveEntries(
                    entries, to: targetDay, slot: targetSlot,
                    targetMealID: committedDestinationID ?? destinationID)
            } else {
                guard let ready = resolvedDrafts else { return }
                var originalsByID = originals
                // "Both" suffixes each draft ID with its person; scale from the source draft's amount.
                for draft in ready where originalsByID[draft.id] == nil {
                    let base = draft.id.split(separator: "|").dropLast().joined(separator: "|")
                    if let original = originals[base] { originalsByID[draft.id] = original }
                }
                try await model.saveDrafts(
                    ready, originals: originalsByID, to: targetDay, slot: targetSlot, planned: mode == .copy,
                    targetMealID: destinationID)
            }
            dismiss()
        } catch let interrupted as NutritionDiaryModel.InterruptedMove {
            if interrupted.movedCount > 0 {
                entries.removeFirst(interrupted.movedCount)
                committedDestinationID = interrupted.destinationID
            }
            moveNeedsVerification = interrupted.outcomeNeedsVerification
            let progress = interrupted.movedCount > 0 ? "Moved \(interrupted.movedCount). " : ""
            let recovery =
                moveNeedsVerification
                ? " Check the refreshed diary and reopen Move for entries still at the source."
                : ""
            errorMessage = progress + interrupted.userMessage + recovery
        } catch {
            errorMessage = error.userMessage
        }
    }
}
