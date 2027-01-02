import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// Logs an experience, edits its occasion, or corrects which Product it was. Every field and label
/// comes from the category's profile.
struct ExperienceForm: View {
    enum Mode {
        /// A known Product, or facts to describe one.
        case log(RatedProduct?)
        case edit(ProductExperience)
        case correct(ProductExperience)

        /// The Product whose facts the form starts from.
        fileprivate var described: RatedProduct? {
            switch self {
            case .log: nil
            case .edit(let experience), .correct(let experience): experience.product
            }
        }
    }

    private struct Photo {
        var id: ImageCode?
        var url: URL?
        var preview: CGImage?
    }

    let model: CategoryRatingsModel
    let mode: Mode
    private let initialDate: PlainDate?

    @Environment(\.dismiss) private var dismiss
    @State private var product: EntityPick?
    @State private var facts: ProductFactsDraft
    /// Where a new Product is filed; nil until chosen when the ranking covers several categories.
    @State private var categoryId: String?
    @State private var corrected = CorrectionScope.one
    @State private var date: Date?
    @State private var place: EntityPick?
    @State private var photo: Photo?
    @State private var people: Set<String>
    @State private var score: Double?
    @State private var note = ""

    @State private var candidates: [RatedProduct] = []
    @State private var picking: Picking?
    @State private var photoPicker: PhotoPickerRequest?
    @State private var photoTask: Task<Void, Never>?
    @State private var photoStatus: String?
    @State private var photoError: String?
    @State private var formError: String?
    /// What the last photo filled in, so another photo replaces that and never a typed value.
    @State private var identified = ProductFactsDraft()
    /// One per logged occasion, so a retry can't log it twice.
    @State private var idempotencyKey = UUID().uuidString
    @State private var dismissal = DraftDismissalState()

    private enum CorrectionScope { case one, all }
    private enum Picking: String, Identifiable {
        case product, place
        var id: String { rawValue }
    }

    init(model: CategoryRatingsModel, mode: Mode) {
        self.model = model
        self.mode = mode
        _categoryId = State(initialValue: model.scope.filing(for: mode.described))
        // Presented by `.sheet(item:)` or `.sheet(isPresented:)`, so each opening seeds afresh (state-init-ok).
        switch mode {
        case .log(let known):
            let now = Date.now
            _product = State(
                initialValue: known.map { EntityPick(id: $0.id.rawValue, title: model.title($0)) })
            _facts = State(initialValue: ProductFactsDraft())
            _date = State(initialValue: now)
            _people = State(initialValue: Set([model.me].compactMap(\.self)))
            initialDate = PlainDate(now, in: HouseholdDay.timeZone)
        case .edit(let experience), .correct(let experience):
            _facts = State(initialValue: ProductFactsDraft(experience.product))
            _date = State(
                initialValue: experience.date.flatMap { HouseholdDay.date(from: $0.rawValue) })
            _place = State(
                initialValue: experience.place.map { EntityPick(id: $0.id, title: $0.name) })
            _photo = State(
                initialValue: experience.photo.map { Photo(id: $0.id, url: URL(string: $0.url)) })
            _people = State(
                initialValue: Set(experience.participants.map(\.ledgerPartyId)))
            initialDate = experience.date
        }
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                Form {
                    if let failure = formError {
                        Section {
                            ActionFailureNotice(message: failure)
                        }
                        .id("ratings.form.error")
                    }
                    if candidates.isEmpty { fields } else { choose }
                }
                .formStyle(.grouped)
                .cubbyScreen()
                .onChange(of: formError) { _, failure in
                    if failure != nil { proxy.scrollTo("ratings.form.error", anchor: .top) }
                }
            }
            .navigationTitle(title)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .onKeyPress(.escape) {
                guard !candidates.isEmpty else { return .ignored }
                candidates = []
                return .handled
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(candidates.isEmpty ? "Cancel" : "Back") {
                        if candidates.isEmpty {
                            dismissal.request(isDirty: isDirty, isSaving: model.isSaving, dismiss: dismiss)
                        } else {
                            candidates = []
                        }
                    }
                    .keyboardShortcut(candidates.isEmpty ? .cancelAction : nil)
                }
                if candidates.isEmpty {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(model.isSaving ? "Saving…" : "Save") { Task { await save() } }
                            .disabled(!canSave)
                            .accessibilityIdentifier("ratings.form.save")
                    }
                }
            }
            .sheet(item: $photoPicker) { AppHooks.photoPicker($0.mode) }
            .sheet(item: $picking) { picker($0) }
        }
        #if os(macOS)
            .frame(minWidth: 480, minHeight: 560)
        #endif
        .draftDismissal(
            $dismissal, isDirty: isDirty, isSaving: model.isSaving, confirmInteractiveDismissal: true
        ) { dismiss() }
        .onDisappear {
            photoTask?.cancel()
        }
    }

    private var title: String {
        switch mode {
        case .log: model.labels.log
        case .edit: "Edit \(model.labels.experience)"
        case .correct: "Correct \(model.labels.product.lowercased())"
        }
    }

    static func isLogDirty(
        initialProductID: String?,
        productID: String?,
        initialCategoryID: String?,
        categoryID: String?,
        initialDate: PlainDate?,
        date: PlainDate?,
        placeID: String?,
        hasPhoto: Bool,
        initialPeople: Set<String>,
        people: Set<String>,
        score: Double?,
        note: String,
        facts: ProductFactsDraft
    ) -> Bool {
        productID != initialProductID
            || categoryID != initialCategoryID
            || date != initialDate
            || placeID != nil
            || hasPhoto
            || people != initialPeople
            || score != nil
            || !note.isEmpty
            || facts.normalized != .init()
    }

    private var isDirty: Bool {
        switch mode {
        case .log(let known):
            Self.isLogDirty(
                initialProductID: known?.id.rawValue,
                productID: product?.id,
                initialCategoryID: model.scope.filing(for: nil),
                categoryID: categoryId,
                initialDate: initialDate,
                date: plainDate,
                placeID: place?.id,
                hasPhoto: photo != nil,
                initialPeople: Set([model.me].compactMap(\.self)),
                people: people,
                score: score,
                note: note,
                facts: facts)
        case .edit(let experience):
            plainDate != experience.date || place?.id != experience.place?.id
                || photo?.id != experience.photo?.id
                || people != Set(experience.participants.map(\.ledgerPartyId))
        case .correct(let experience):
            facts.normalized != ProductFactsDraft(experience.product).normalized
                || (corrected == .one && categoryId != model.scope.filing(for: experience.product))
        }
    }

    private var canSave: Bool {
        guard !model.isSaving, photoTask == nil else { return false }
        switch mode {
        case .log: return !people.isEmpty && (product != nil || (facts.hasName && categoryId != nil))
        case .edit: return !people.isEmpty && isDirty
        case .correct:
            return facts.hasName && isDirty && (corrected == .all || categoryId != nil)
        }
    }

    @ViewBuilder private var fields: some View {
        switch mode {
        case .log:
            photoSection
            productSection
            occasionSection
            peopleSection
            if model.me.map(people.contains) == true { noteSection }
        case .edit:
            photoSection
            occasionSection
            peopleSection
        case .correct(let experience):
            if !model.profile.fields.isEmpty {
                Section {
                    ChoiceStrip(
                        "Applies to", selection: $corrected,
                        options: [
                            (.one, "This \(model.labels.experience)"),
                            (.all, "All \(model.labels.experiences)"),
                        ], showsTitle: true)
                } footer: {
                    Text(
                        corrected == .all
                            ? "Changes the product, so every \(model.labels.experience) and comparison follows."
                            : "Only this \(model.labels.experience) and its scores move.")
                }
                // The Product's own name, brand and size aren't changed here.
                .onChange(of: corrected) { facts.restoreIdentity(from: experience.product) }
            }
            ProductFactsFields(profile: model.profile, facts: $facts, attributesOnly: corrected == .all)
            if corrected == .one { categorySection }
        }
    }

    // MARK: Sections

    private var photoSection: some View {
        Section {
            HStack(spacing: CubbyTokens.Space.md) {
                if let photo {
                    MediaCover(
                        url: photo.url, localImage: photo.preview, width: 72, height: 96,
                        symbol: .image, contentMode: .fill, isUploading: photoTask != nil)
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    Button {
                        photoPicker = PhotoPickerRequest(
                            mode: .selectOnly(title: "Photo", limit: 1) { items in
                                if let item = items.first { use(item) }
                            })
                    } label: {
                        Label(photo == nil ? "Add photo" : "Change photo", icon: .camera)
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("ratings.form.photo")
                    if photo != nil {
                        Button(role: .destructive) {
                            photoTask?.cancel()
                            (photoTask, photo, photoStatus, photoError) = (nil, nil, nil, nil)
                        } label: {
                            Text("Remove photo")
                                .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                    }
                }
                .buttonStyle(.borderless)
            }
            if let photoStatus { LoadingIndicator(label: photoStatus) }
            if let photoError {
                Text(photoError).font(.caption).foregroundStyle(CubbyTokens.warningInk)
            }
        }
    }

    @ViewBuilder private var productSection: some View {
        if let product {
            Section(model.labels.product) {
                HStack {
                    Text(product.title)
                    Spacer()
                    Button("Change") { self.product = nil }.buttonStyle(.borderless)
                }
            }
        } else {
            ProductFactsFields(profile: model.profile, facts: $facts)
            categorySection
            Section {
                Button("Choose one already in Cubby", systemImage: CubbyIcon.search.systemName) {
                    picking = .product
                }
            }
        }
    }

    /// Asked only when the ranking covers several categories.
    @ViewBuilder private var categorySection: some View {
        let categories = model.scope.assignableCategories
        if categories.isEmpty {
            Section {
                Text(
                    "\(model.scope.name) only groups other categories. Add a category inside it before logging something new."
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        } else if categories.count > 1 {
            Section {
                Picker("Category", selection: $categoryId) {
                    if categoryId == nil { Text("Choose").tag(String?.none) }
                    ForEach(categories, id: \.categoryId) { category in
                        Text([category.emoji, category.name].compactMap(\.self).joined(separator: " "))
                            .tag(Optional(category.categoryId))
                    }
                }
                .accessibilityIdentifier("ratings.form.category")
            }
        }
    }

    private var occasionSection: some View {
        Section {
            Toggle("Date known", isOn: Binding(get: { date != nil }, set: { date = $0 ? .now : nil }))
            if date != nil {
                DatePicker(
                    "Date", selection: Binding(get: { date ?? .now }, set: { date = $0 }),
                    displayedComponents: .date
                )
                .environment(\.timeZone, HouseholdDay.timeZone)
            }
            LabeledContent("Place") {
                HStack {
                    Button(place?.title ?? "Add") { picking = .place }
                        .accessibilityIdentifier("ratings.form.place")
                    if place != nil {
                        Button {
                            place = nil
                        } label: {
                            Label("Remove place", icon: .clear)
                                .labelStyle(.iconOnly)
                                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                        }
                    }
                }
                .buttonStyle(.borderless)
            }
        }
    }

    /// The household, plus anyone already named on this experience.
    private var peopleSection: some View {
        var options = model.household
        if case .edit(let experience) = mode {
            for person in experience.participants
            where !options.contains(where: { $0.id == person.ledgerPartyId }) {
                options.append(.init(id: person.ledgerPartyId, name: person.name))
            }
        }
        return Section {
            ForEach(options, id: \.id) { person in
                Toggle(
                    person.id == model.me ? "Me" : person.name,
                    isOn: Binding(
                        get: { people.contains(person.id) },
                        set: { if $0 { people.insert(person.id) } else { people.remove(person.id) } }))
            }
        } header: {
            Text("Who tried it")
        } footer: {
            Text("Each person adds their own note and comparisons.")
        }
    }

    private var noteSection: some View {
        Section("My note") {
            RatingScoreGrid(score: $score)
            TextField("What stood out?", text: $note, axis: .vertical).lineLimit(2...6)
        }
    }

    private var choose: some View {
        Section {
            ForEach(candidates, id: \.id) { candidate in
                Button {
                    Task { await save(as: known(candidate.id)) }
                } label: {
                    HStack(spacing: CubbyTokens.Space.md) {
                        MediaCover(
                            url: candidate.photoUrl.flatMap(URL.init(string:)), width: 36, height: 48,
                            symbol: .product, contentMode: .fill
                        )
                        .accessibilityHidden(true)
                        VStack(alignment: .leading) {
                            Text(candidate.name).font(.cubbyTitle)
                            Text(
                                ([candidate.brand].compactMap(\.self) + model.identity(candidate)
                                    + [candidate.size].compactMap(\.self)).joined(separator: " · ")
                            )
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            Button("None of these, add a new one", systemImage: CubbyIcon.add.systemName) {
                Task { await save(as: .init(facts: factsInput, createNew: true)) }
            }
        } header: {
            Text("Which one is it?")
        } footer: {
            Text("Nothing is saved yet.")
        }
        .disabled(model.isSaving)
    }

    private func picker(_ picking: Picking) -> some View {
        switch picking {
        case .product:
            EntityPickerSheet(
                target: .product,
                scope: EntityPickerScope(
                    filters: EntityFilterState(["category": [model.scope.categoryId]]), ready: true)
            ) { product = $0.first }
        case .place:
            EntityPickerSheet(target: .place, selected: [place?.id].compactMap(\.self)) { place = $0.first }
        }
    }

    // MARK: Photo

    /// Uploads the photo, then fills blank fields with what is legible on it. The member edits the
    /// result before anything is logged; a failed read leaves the photo in place.
    private func use(_ item: PhotoSelectionItem) {
        photoTask?.cancel()
        photo = Photo(preview: item.preview)
        photoError = nil
        photoStatus = "Uploading photo"
        let client = model.client
        photoTask = Task {
            do {
                let uploaded = try await Self.upload(item, client: client)
                try Task.checkCancellation()
                photo = Photo(id: uploaded.id, url: uploaded.url, preview: item.preview)
                if case .log = mode, product == nil, let url = uploaded.url {
                    photoStatus = "Reading the label"
                    let read = try await client.identifyProduct(
                        .init(imageUrls: [url.absoluteString], categoryId: model.scope.categoryId))
                    try Task.checkCancellation()
                    let next = ProductFactsDraft(read)
                    facts.fill(from: next, replacing: identified)
                    identified = next
                }
            } catch {
                // A newer photo, or Remove, owns the state now.
                if Task.isCancelled { return }
                Diagnostics.report(error, context: "ratings.photo")
                if photo?.id == nil {
                    photo = nil
                    photoError = "Couldn’t upload the photo: \(error.userMessage)"
                } else {
                    photoError = "Couldn’t read the label. Fill in what you know."
                }
            }
            (photoTask, photoStatus) = (nil, nil)
        }
    }

    private static func upload(
        _ item: PhotoSelectionItem, client: CubbyClient
    ) async throws -> (id: ImageCode, url: URL?) {
        if let existing = item.existingImageID {
            return (existing, try await client.imageDetail(id: existing.rawValue).imageURL)
        }
        let prepared = try await prepare(item.materialize())
        let result = try await PendingImageUpload(service: client).upload(prepared, entity: nil)
        try await client.markUploaded(result.imageID)
        return (result.imageID, result.url)
    }

    @concurrent private nonisolated static func prepare(_ file: PhotoFile) async throws -> PreparedPhoto {
        try PreparedPhoto.prepare(file: file)
    }

    // MARK: Save

    /// A Product already in Cubby, refused if it doesn't rank here.
    private func known(_ id: ProductCode) -> ExperienceTarget {
        .init(productId: id, categoryId: model.scope.categoryId)
    }

    private var factsInput: ExperienceTargetFacts {
        let facts = facts.normalized
        return .init(
            // Saving waits for a category, so the ranking's own never stands in for a choice.
            categoryId: categoryId ?? model.scope.categoryId, name: facts.name,
            brand: facts.brand.isEmpty ? .absent : .value(facts.brand),
            size: facts.size.isEmpty ? .absent : .value(facts.size), attributes: facts.attributes)
    }

    private func save() async {
        formError = nil
        if case .edit(let experience) = mode {
            let previousError = model.actionError
            if await saveEdit(of: experience) {
                dismiss()
            } else {
                formError = model.actionError
                if previousError == nil { model.clearError() }
            }
        } else {
            await save(as: product.map { known(ProductCode($0.id)) } ?? .init(facts: factsInput))
        }
    }

    private func save(as target: ExperienceTarget) async {
        formError = nil
        let previousError = model.actionError
        let result: CategoryRatingsModel.SaveResult
        switch mode {
        case .edit: return
        case .log:
            let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
            result = await model.log(
                .init(
                    target: target, date: .value(plainDate), placeId: .value(place?.id),
                    imageId: .value(photo?.id),
                    participants: people.sorted().map { id in
                        guard id == model.me else { return .init(ledgerPartyId: id) }
                        return .init(
                            ledgerPartyId: id, score: .value(score),
                            note: .value(trimmed.isEmpty ? nil : trimmed))
                    },
                    idempotencyKey: idempotencyKey))
        case .correct(let experience):
            result =
                corrected == .all
                ? await model.correctAll(experience.product, attributes: facts.normalized.attributes)
                : await model.move(experience, to: target)
        }
        switch result {
        case .saved: dismiss()
        case .choose(let found): candidates = found
        case .failed:
            formError = model.actionError
            if previousError == nil { model.clearError() }
        }
    }

    private var plainDate: PlainDate? { date.map { PlainDate($0, in: HouseholdDay.timeZone) } }

    private func saveEdit(of experience: ProductExperience) async -> Bool {
        let before = Set(experience.participants.map(\.ledgerPartyId))
        let added = people.subtracting(before).sorted()
        let removed = before.subtracting(people).sorted()
        return await model.update(
            .init(
                experienceId: experience.id, date: .value(plainDate),
                placeId: .value(place?.id), imageId: .value(photo?.id),
                participants: added.map { .init(ledgerPartyId: $0) },
                removeParticipantIds: removed),
            message: "Edited \(experience.product.name)",
            // Adding a removed person back restores their note and score.
            inverse: .init(
                experienceId: experience.id, date: .value(experience.date),
                placeId: .value(experience.place?.id), imageId: .value(experience.photo?.id),
                participants: removed.map { .init(ledgerPartyId: $0) },
                removeParticipantIds: added))
    }
}

extension RatingScope {
    /// Where the form files a Product: beside the one it describes, else the ranking's default.
    func filing(for product: RatedProduct?) -> String? {
        assignableCategories.first { $0.categoryId == product?.categoryId }?.categoryId
            ?? defaultCategoryId
    }
}
