import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The latest experience in full, then compact earlier ones.
struct RecentExperiencesView: View {
    let model: CategoryRatingsModel
    let onLog: () -> Void

    @State private var opened: OpenedExperience?

    private struct OpenedExperience: Identifiable, Hashable { let id: String }

    var body: some View {
        Group {
            if let latest = model.experiences.first {
                ExperienceCard(model: model, experience: latest)
                    .id(latest.id)
                earlier
                RetainedLoadFailure(load: model.recent) { await model.loadRecent() }
            } else if let failure = model.recent.failure {
                LoadFailureView(title: model.labels.experiences, message: failure) {
                    await model.loadRecent()
                }
            } else if model.recent.value == nil {
                LoadingIndicator.screen(label: "Loading \(model.labels.experiences)")
            } else {
                EmptyState(
                    "No \(model.labels.experiences) yet", icon: .rankings,
                    description: "Nothing needs to be bought or in stock. A name is enough.",
                    style: .page
                ) {
                    CubbyButton(model.labels.log, icon: .add, role: .primary, action: onLog)
                }
            }
        }
        .navigationDestination(item: $opened) { opened in
            ExperienceDetailView(model: model, id: opened.id)
        }
    }

    @ViewBuilder private var earlier: some View {
        let rows = Array(model.experiences.dropFirst())
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Earlier")
                SheetCard(padding: 0, spacing: 0) {
                    ForEach(rows) { experience in
                        if experience.id != rows.first?.id { Separator(inset: CubbyTokens.Space.md) }
                        Button {
                            opened = OpenedExperience(id: experience.id)
                        } label: {
                            ExperienceRow(model: model, experience: experience)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("ratings.experience.\(experience.id)")
                    }
                }
                if model.recent.value?.nextCursor != nil {
                    CubbyButton("Show earlier", icon: .history, role: .secondary, fullWidth: true) {
                        Task { await model.loadEarlier() }
                    }
                    .disabled(model.recent.isLoading)
                }
            }
        }
    }
}

/// An earlier experience on its own screen; it closes once the experience is removed.
private struct ExperienceDetailView: View {
    let model: CategoryRatingsModel
    let id: String
    @Environment(\.dismiss) private var dismiss

    private var experience: ProductExperience? { model.experiences.first { $0.id == id } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
                RatingNotices(model: model)
                if let experience { ExperienceCard(model: model, experience: experience) }
            }
            .padding(CubbyTokens.Space.lg)
            .frame(maxWidth: 720)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .cubbyScreen()
        .navigationTitle(model.labels.experience.localizedCapitalized)
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .onChange(of: experience == nil) { _, gone in if gone { dismiss() } }
        .onChange(of: model.tab) { dismiss() }
    }
}

private struct ExperienceRow: View {
    let model: CategoryRatingsModel
    let experience: ProductExperience

    private var mine: ExperienceParticipant? { experience.participant(model.me) }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.md) {
            MediaCover(url: experience.photoURL, width: 36, height: 48, symbol: .product, contentMode: .fill)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(experience.product.name)
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(2)
                Text(
                    ([experience.context].compactMap(\.self) + model.identity(experience.product).prefix(1))
                        .joined(separator: " · ")
                )
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                if let note = mine?.note, !note.isEmpty {
                    Text(note)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .lineLimit(1)
                } else if let mine, mine.score == nil {
                    Text("Add your note")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(CubbyTokens.interaction)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let score = mine?.score {
                Text(ratingScore(score)).font(.cubbyData)
            }
            Image(.chevronRight)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .frame(minHeight: CubbyTokens.touchTarget)
        .contentShape(Rectangle())
    }
}

/// One experience: its photo beside the Product, everyone's scores and notes, and the signed-in
/// member's own note, editable in place.
private struct ExperienceCard: View {
    let model: CategoryRatingsModel
    let experience: ProductExperience

    @Environment(AppModel.self) private var appModel
    @State private var form: FormRequest?

    private struct FormRequest: Identifiable {
        let id = UUID()
        let mode: ExperienceForm.Mode
    }

    private var product: RatedProduct { experience.product }
    private var others: [ExperienceParticipant] {
        experience.participants.filter { $0.ledgerPartyId != model.me }
    }

    var body: some View {
        SheetCard(padding: CubbyTokens.Space.lg, spacing: CubbyTokens.Space.lg) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Text(experience.context ?? "Date unknown").cubbyEyebrow()
                Spacer(minLength: CubbyTokens.Space.sm)
                actions
            }
            HStack(alignment: .top, spacing: CubbyTokens.Space.lg) {
                if let url = experience.photoURL {
                    MediaCover(url: url, width: 112, height: 150, symbol: .product, contentMode: .fill)
                        .accessibilityHidden(true)
                }
                facts
            }
            if experience.participant(model.me) != nil,
                model.experiences.contains(where: {
                    $0.targetId != experience.targetId && $0.participant(model.me) != nil
                })
            {
                CubbyButton("Compare this \(model.labels.product.lowercased())", role: .secondary) {
                    model.compare(experience)
                }
            }
            ForEach(others.filter { $0.note?.isEmpty == false }, id: \.ledgerPartyId) { person in
                WellInset(padding: CubbyTokens.Space.md) {
                    Text("\(person.name)’s note")
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(person.note ?? "").font(.cubbyBody)
                }
            }
            if model.me != nil {
                MyNoteEditor(model: model, experience: experience)
            }
        }
        .sheet(item: $form) { ExperienceForm(model: model, mode: $0.mode) }
        .accessibilityIdentifier("ratings.card")
    }

    private var facts: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(product.name)
                .font(.cubbyEditorialHeadline)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
            if let brand = product.brand {
                Text(brand).font(.subheadline).foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                ForEach((model.identity(product) + [product.size].compactMap(\.self)).stableKeyed { $0 }) {
                    StatusPill(text: $0.value)
                }
            }
            ForEach(experience.participants, id: \.ledgerPartyId) { person in
                let isMe = person.ledgerPartyId == model.me
                HStack(spacing: CubbyTokens.Space.sm) {
                    PeopleMark(
                        person: PersonIdentity(
                            id: person.ledgerPartyId,
                            name: person.name,
                            imageURL: appModel.memberPhotos.photoURL(for: person.ledgerPartyId)),
                        size: 22)
                    Text(isMe ? "You" : person.name).font(.subheadline)
                    Spacer(minLength: CubbyTokens.Space.xs)
                    if let score = person.score {
                        Text(ratingScore(score)).font(.cubbyData.weight(.semibold))
                    } else {
                        Text("Not scored").font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var actions: some View {
        Menu {
            Button("Log again", systemImage: CubbyIcon.add.systemName) {
                form = FormRequest(mode: .log(product))
            }
            Divider()
            Button("Edit date, place and people", systemImage: CubbyIcon.edit.systemName) {
                form = FormRequest(mode: .edit(experience))
            }
            Button("Correct \(model.labels.product.lowercased())", systemImage: CubbyIcon.repair.systemName) {
                form = FormRequest(mode: .correct(experience))
            }
            if let from = experience.movedFrom {
                Button("Move back to \(from.name)", systemImage: CubbyIcon.undo.systemName) {
                    Task { _ = await model.move(experience, to: .init(productId: from.id)) }
                }
            }
            Button("Open product", systemImage: CubbyIcon.product.systemName) {
                appModel.navigator.push(.entityDetail(.product, id: product.id.rawValue))
            }
            Divider()
            DestructiveButton("Remove", icon: .delete) {
                Task { await model.remove(experience) }
            }
        } label: {
            Label("More", icon: .more)
                .labelStyle(.iconOnly)
                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .disabled(model.isSaving)
        .accessibilityIdentifier("ratings.card.more")
    }
}

/// The signed-in member's one note and optional score for an experience.
private struct MyNoteEditor: View {
    let model: CategoryRatingsModel
    let experience: ProductExperience

    @State private var score: Double?
    @State private var note: String
    /// What the server last said, so a refresh only replaces a draft nobody has touched.
    @State private var saved: Saved
    @FocusState private var noteFocused: Bool

    private struct Saved: Equatable {
        var score: Double?
        var note = ""
    }

    init(model: CategoryRatingsModel, experience: ProductExperience) {
        self.model = model
        self.experience = experience
        let saved = Self.saved(in: experience, me: model.me)
        _saved = State(initialValue: saved)  // state-init-ok: reseeded by onChange below
        _score = State(initialValue: saved.score)  // state-init-ok
        _note = State(initialValue: saved.note)  // state-init-ok
    }

    private static func saved(in experience: ProductExperience, me: String?) -> Saved {
        let mine = experience.participant(me)
        return Saved(score: mine?.score, note: mine?.note ?? "")
    }

    private var draft: Saved {
        Saved(score: score, note: note.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    var body: some View {
        let isEmpty = saved == Saved()
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            HStack {
                Label(isEmpty ? "Add my note" : "My note", icon: .note)
                    .font(.cubbyTitle)
                    .foregroundStyle(isEmpty ? CubbyTokens.interaction : CubbyTokens.foreground)
                Spacer()
                Text(score.map(ratingScore) ?? "Optional score")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            RatingScoreGrid(score: $score)
            TextField("What stood out?", text: $note, axis: .vertical)
                .lineLimit(2...6)
                .padding(.vertical, CubbyTokens.Space.xs)
                .focused($noteFocused)
                .cubbyField(isFocused: noteFocused)
                .accessibilityLabel("My note")
                .accessibilityIdentifier("ratings.note")
            CubbyButton("Save note", role: .primary) { Task { await save() } }
                .disabled(model.isSaving || draft == saved)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .accessibilityIdentifier("ratings.note.save")
        }
        .padding(CubbyTokens.Space.md)
        .background(
            isEmpty ? CubbyTokens.proposalSurface : CubbyTokens.well,
            in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
        )
        .onChange(of: Self.saved(in: experience, me: model.me)) { _, next in
            if draft == saved { (score, note) = (next.score, next.note) }
            saved = next
        }
    }

    /// Sends only what changed, so an untouched half keeps whatever it holds now.
    private func save() async {
        var mine = ExperienceParticipantInput()
        if draft.score != saved.score { mine.score = .value(draft.score) }
        if draft.note != saved.note { mine.note = .value(draft.note.isEmpty ? nil : draft.note) }
        if await model.update(.init(experienceId: experience.id, participants: [mine])) {
            noteFocused = false
        }
    }
}

/// Whole scores from 1 to 10; tapping the chosen one clears it. A recorded 8.5 stays until changed.
struct RatingScoreGrid: View {
    @Binding var score: Double?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var rows: [ClosedRange<Int>] {
        dynamicTypeSize.isAccessibilitySize
            ? [1...2, 3...4, 5...6, 7...8, 9...10]
            : [1...5, 6...10]
    }

    var body: some View {
        Grid(
            horizontalSpacing: CubbyTokens.Space.sm,
            verticalSpacing: dynamicTypeSize.isAccessibilitySize ? CubbyTokens.Space.xs : 0
        ) {
            ForEach(rows, id: \.self) { row in
                GridRow {
                    ForEach(row, id: \.self) { value in
                        let isOn = score == Double(value)
                        CubbyButton("\(value)", role: isOn ? .primary : .secondary, fullWidth: true) {
                            score = isOn ? nil : Double(value)
                        }
                        .accessibilityLabel("Score \(value) out of 10")
                        .accessibilityAddTraits(isOn ? .isSelected : [])
                        .accessibilityIdentifier("ratings.score.\(value)")
                    }
                }
            }
        }
    }
}
