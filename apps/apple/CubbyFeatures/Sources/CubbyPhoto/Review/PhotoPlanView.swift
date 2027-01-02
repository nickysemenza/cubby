import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import SwiftUI

/// Where Cubby thinks every selected photo goes, one section per destination, for the member to
/// correct before one Assign saves all of it. Nothing here writes: every change edits the
/// manifest's plan.
struct PhotoPlanView: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.developerOverlays) private var developerOverlays
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let manifest: PhotoImportManifest
    let tasks: PhotoAssignTasks
    /// The placed photos, all at once, and what to call where they go ("4 meals").
    let onAssign: (Set<String>, String) -> Void
    let onFinished: () -> Void
    let onSortWithCubby: ((PhotoImportRunBatch) -> Void)?

    @State private var push: Push?
    @State private var notice: String?
    @State private var didHandOffSort = false
    /// The finished plan, held still while the sheet closes over photos already handed off.
    @State private var closing: (groups: [PhotoImportGroup], photoIDs: Set<String>)?

    private struct Push: Hashable, Identifiable {
        enum Kind {
            case choose(PhotoAssignSeed?)
            case newRecord(PhotoDestinationOption)
        }

        let id = UUID()
        let kind: Kind

        static func == (lhs: Push, rhs: Push) -> Bool { lhs.id == rhs.id }
        func hash(into hasher: inout Hasher) { hasher.combine(id) }
    }

    var body: some View {
        let groups = closing?.groups ?? manifest.planGroups
        let pending = closing?.photoIDs ?? Set(manifest.pendingPhotoIDs)
        let unplaced = closing == nil ? manifest.unplacedPhotoIDs : []
        let clusters = clusters(of: unplaced)
        List {
            Section {
                PhotoTypeChips(manifest: manifest, photoIDs: pending) { setType($0, for: pending) }
                PhotoDuplicateMenu(manifest: manifest)
            }
            if let notice {
                Section {
                    Label(notice, icon: .info)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("photos.plan.notice")
                }
            }
            if manifest.mealWindow == .failed {
                Section {
                    InlineLoadFailure(message: "Couldn’t check your meals.") { startMatching() }
                }
            }
            ForEach(groups) { group in
                Section {
                    let ids = group.photoIDs.filter(pending.contains)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        PhotoPlanGroupHeader(
                            group: group,
                            typeMenu: { typeMenu(for: Set(ids)) },
                            moveMenu: { moveMenu(for: Set(ids), from: group, among: groups) })
                        photoGrid(ids, in: group, groups: groups)
                    }
                }
                .accessibilityIdentifier("photos.plan.group.\(group.id)")
            }
            ForEach(clusters) { cluster in
                Section {
                    unplacedCard(cluster, groups: groups)
                } header: {
                    if cluster.id == clusters.first?.id {
                        Text(cluster.isMatching ? "Finding a place" : "Needs a place")
                    }
                }
            }
            if developerOverlays {
                Section { PhotoAnalysisDisclosure(manifest: manifest) }
            }
        }
        .cubbySectionStyle()
        .animation(reduceMotion ? nil : .snappy, value: groups)
        .safeAreaBar(edge: .bottom) {
            PhotoPlanFooter(
                manifest: manifest, pendingIDs: Array(pending),
                placedCount: pending.count - unplaced.count, assign: { assign(groups) })
        }
        .navigationTitle(pending.count == 1 ? "Assign photo" : "Assign \(pending.count) photos")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
            if !manifest.isResumingImage {
                ToolbarItem(placement: .primaryAction) { moreMenu(pending: pending, unplaced: unplaced) }
            }
        }
        .navigationDestination(item: $push) { pushed in screen(pushed) }
        .task {
            guard manifest.mealWindow == .idle else { return }
            startMatching()
            if !manifest.isResumingImage { manifest.beginEagerStaging(client: appModel.client) }
        }
    }

    private func startMatching() {
        manifest.startAnalysis(
            client: appModel.client, matches: appModel.photoMatches, plansMeals: true)
    }

    private func setType(_ scope: PhotoTypeScope?, for photoIDs: Set<String>) {
        notice = nil
        manifest.setTypeScope(
            scope, for: photoIDs, client: appModel.client, matches: appModel.photoMatches)
    }

    // MARK: Photos

    @ScaledMetric(relativeTo: .body) private var side = 60.0

    /// Each photo opens its own moves, so one stray in a meal is two taps from the right one.
    private func photoGrid(
        _ ids: [String], in group: PhotoImportGroup?, groups: [PhotoImportGroup]
    ) -> some View {
        let shown = Set(ids)
        return LazyVGrid(
            columns: [GridItem(.adaptive(minimum: side, maximum: side), spacing: CubbyTokens.Space.sm)],
            alignment: .leading, spacing: CubbyTokens.Space.sm
        ) {
            ForEach(manifest.items.filter { shown.contains($0.id) }) { item in
                Menu {
                    moveMenu(for: [item.id], from: group, among: groups)
                    Menu("Match as", systemImage: CubbyIcon.kind.systemName) {
                        typeMenu(for: [item.id])
                    }
                } label: {
                    Image(decorative: item.preview, scale: 1)
                        .resizable()
                        .scaledToFill()
                        .frame(width: side, height: side)
                        .clipShape(.rect(cornerRadius: CubbyTokens.Radius.control))
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                    item.capturedAt.map { "Photo, \(DatePresentation.absolute($0))" } ?? "Undated photo"
                )
                .accessibilityHint("Moves this photo or changes its type")
                .accessibilityIdentifier("photos.plan.photo.\(item.id)")
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .disabled(manifest.isCommitting)
    }

    // MARK: Menus

    @ViewBuilder private func moveMenu(
        for ids: Set<String>, from group: PhotoImportGroup?, among groups: [PhotoImportGroup]
    ) -> some View {
        let others = groups.filter { $0.id != group?.id && $0.holdsMany }
        if !others.isEmpty {
            Section("Move to") {
                ForEach(others) { other in
                    Button {
                        manifest.movePhotos(ids, toGroup: other.id)
                    } label: {
                        Label {
                            Text(PhotoPlanWording.title(of: other))
                            if let day = PhotoPlanWording.day(of: other) { Text(day) }
                        } icon: {
                            Image(.transfer)
                        }
                    }
                }
            }
        }
        Section {
            Button {
                placeInNewMeal(ids)
            } label: {
                Label("New meal", icon: .add)
            }
            Button {
                choose(ids)
            } label: {
                Label("Choose a record…", icon: .search)
            }
            if group != nil {
                Button {
                    manifest.removeFromPlan(ids)
                } label: {
                    Label("Leave out", icon: .remove)
                }
            }
        }
    }

    private func typeMenu(for ids: Set<String>) -> some View {
        PhotoTypeMenuItems(manifest: manifest, photoIDs: ids) { setType($0, for: ids) }
    }

    private func moreMenu(pending: Set<String>, unplaced: [String]) -> some View {
        let loose = unplaced.isEmpty ? pending : Set(unplaced)
        return Menu {
            if let onSortWithCubby {
                Button {
                    sortWithCubby(onSortWithCubby)
                } label: {
                    Label("Let Cubby sort", icon: .sweep)
                    Text("Starts a photo run that groups these into new items")
                }
                .disabled(didHandOffSort)
                .accessibilityIdentifier("photos.assign.run")
            }
            Button {
                manifest.markSelectedUnattached(photoIDs: loose)
            } label: {
                Label("Upload without attaching", icon: .importPhotos)
                Text(
                    unplaced.isEmpty
                        ? "Saves every photo to Images" : "Saves photos without a place to Images")
            }
            .accessibilityIdentifier("photos.assign.unattached")
        } label: {
            Label("More", icon: .more)
        }
        .disabled(pending.isEmpty)
        .accessibilityIdentifier("photos.plan.more")
    }

    // MARK: Photos without a place

    /// Unplaced photos that face the same decision, so one answer covers them together.
    private struct Cluster: Identifiable {
        let id: String
        var photoIDs: [String]
        let isMatching: Bool
        let meals: [EntityRow]
        let isUndatedMeal: Bool
    }

    private func clusters(of ids: [String]) -> [Cluster] {
        ids.reduce(into: []) { clusters, id in
            let isMatching = manifest.isStillMatching(id)
            let meals = manifest.mealChoices[id] ?? []
            let isMeal = manifest.matchedType(of: id) == .meal
            let isUndated = isMeal && manifest.items.first { $0.id == id }?.capturedAt == nil
            let key =
                if isMatching {
                    "matching"
                } else if !meals.isEmpty {
                    "meals:" + meals.map(\.id).joined(separator: ",")
                } else if isUndated {
                    "undated"
                } else {
                    "record:" + (manifest.suggestions(for: [id]).first?.id ?? "none")
                }
            if let index = clusters.firstIndex(where: { $0.id == key }) {
                clusters[index].photoIDs.append(id)
            } else {
                clusters.append(
                    Cluster(
                        id: key, photoIDs: [id], isMatching: isMatching, meals: meals,
                        isUndatedMeal: isUndated))
            }
        }
    }

    private static let offeredSuggestions = 2

    @ViewBuilder private func unplacedCard(_ cluster: Cluster, groups: [PhotoImportGroup]) -> some View {
        let ids = Set(cluster.photoIDs)
        photoGrid(cluster.photoIDs, in: nil, groups: groups)
        if cluster.isMatching {
            LoadingIndicator(label: "Looking for matching records")
        } else {
            let suggestions =
                cluster.meals.isEmpty && !cluster.isUndatedMeal
                ? Array(manifest.suggestions(for: ids).prefix(Self.offeredSuggestions)) : []
            if !cluster.meals.isEmpty {
                explanation("More than one meal fits. Which was it?")
                ForEach(cluster.meals) { meal in
                    PhotoAssignRecordRow(key: .meal, row: meal, note: nil, verb: "Choose") {
                        place(ids, source: .meal, row: meal)
                    }
                }
            } else if cluster.isUndatedMeal {
                explanation("No capture date, so Cubby can’t tell which meal this was.")
            } else if suggestions.isEmpty {
                explanation("No matching records")
            }
            ForEach(suggestions) { suggestion in
                PhotoAssignRecordRow(
                    key: suggestion.source, row: suggestion.row,
                    note: .init(
                        [EntityCatalog[suggestion.source].singular, suggestion.reasonLabel]
                            .compactMap(\.self).joined(separator: " · "), isSuggestion: true), verb: "Choose"
                ) {
                    place(ids, source: suggestion.source, row: suggestion.row)
                }
                .accessibilityIdentifier("photos.plan.suggestion.\(suggestion.row.id)")
            }
            HStack(spacing: CubbyTokens.Space.sm) {
                Button("Choose a record…") { choose(ids) }
                    .accessibilityIdentifier("photos.plan.choose")
                Button("New meal") { placeInNewMeal(ids) }
                    .accessibilityIdentifier("photos.plan.newMeal")
            }
            .buttonStyle(.cubbySecondary)
        }
    }

    private func explanation(_ text: String) -> some View {
        Text(text).font(.subheadline).foregroundStyle(.secondary)
    }

    // MARK: Placing

    private func placeInNewMeal(_ ids: Set<String>) {
        notice = nil
        guard !manifest.placeInNewMeal(ids),
            let option = PhotoImportManifest.createSelfOption(for: .meal)
        else { return }
        // No photo says which day it was, so the member does.
        manifest.selectPhotos(Array(ids))
        push = Push(kind: .newRecord(option))
    }

    private func choose(_ ids: Set<String>) {
        notice = nil
        manifest.selectPhotos(Array(ids))
        push = Push(kind: .choose(nil))
    }

    private func place(_ ids: Set<String>, source: EntityKey, row: EntityRow) {
        guard let type = manifest.sourceTypeOptions.first(where: { $0.source == source }) else { return }
        notice = nil
        if let limit = manifest.photoLimit(for: type, row: row, photoIDs: ids) {
            notice = limit
            return
        }
        manifest.selectPhotos(Array(ids))
        tasks.replace(
            with: Task {
                let resolution = await manifest.chooseSourceRecord(type, row: row, client: appModel.client)
                guard !Task.isCancelled else { return }
                switch resolution {
                case .resolved: break
                case .busy: notice = "Cubby is still placing the last photos. Try again in a moment."
                case .stale: notice = "The plan changed. Try that again."
                case .replaceConfirmation, .routePicker, .relatedChooser, .createEditor:
                    // The manifest selected only the photos this question is about; the rest of
                    // `ids` may be placed already.
                    push = Push(
                        kind: .choose(PhotoAssignSeed(resolution: resolution, type: type, row: row)))
                }
            })
    }

    @ViewBuilder private func screen(_ pushed: Push) -> some View {
        switch pushed.kind {
        case .choose(let seed):
            PhotoAssignContent(
                manifest: manifest, seed: seed, tasks: tasks, onAssigned: { _, _ in },
                onFinished: { push = nil }, isPlanStep: true)
        case .newRecord(let option):
            PhotoRelatedCreateEditor(
                mode: .createSelf(option: option), captureDate: nil, heroItems: manifest.scopedHeroItems,
                importManifest: manifest,
                onDraft: { option, source, body in
                    manifest.stageCreate(option: option, source: source, body: body)
                    push = nil
                })
        }
    }

    // MARK: Handing off

    private func assign(_ groups: [PhotoImportGroup]) {
        let pending = Set(manifest.pendingPhotoIDs)
        let placed = pending.subtracting(manifest.unplacedPhotoIDs)
        guard !placed.isEmpty, closing == nil else { return }
        if placed == pending { closing = (groups, pending) }
        tasks.cancel()
        notice = nil
        onAssign(placed, PhotoPlanWording.destination(of: groups))
        if placed == pending { onFinished() }
    }

    /// Hands every pending photo to a photo run with everything already prepared and staged, so
    /// the run never re-reads, re-analyzes or re-uploads a photo.
    private func sortWithCubby(_ handler: @escaping (PhotoImportRunBatch) -> Void) {
        let ids = Set(manifest.pendingPhotoIDs)
        guard !ids.isEmpty, !didHandOffSort else { return }
        let session = appModel.sessionGeneration
        tasks.startSort {
            let staged = await manifest.stagedImages().filter { ids.contains($0.key) }
            guard !Task.isCancelled, appModel.sessionGeneration == session, appModel.phase == .signedIn,
                Set(manifest.pendingPhotoIDs) == ids
            else { return }
            do {
                let flow = try appModel.makePhotoImportFlow()
                manifest.cancelAnalysis()
                let items = manifest.items.filter { ids.contains($0.id) }
                let prepared = manifest.preparedPhotos.filter { ids.contains($0.key) }
                flow.seed(prepared: prepared, staged: staged)
                didHandOffSort = true
                handler(PhotoImportRunBatch(items: items, flow: flow))
            } catch {
                notice = error.userMessage
            }
        }
    }
}

/// How the plan names a destination.
enum PhotoPlanWording {
    static func title(of group: PhotoImportGroup) -> String {
        guard group.isNew, group.source != nil, let target = group.target else { return group.title }
        return "New \(EntityCatalog[target].singular.lowercased()) · \(group.title)"
    }

    static func day(of group: PhotoImportGroup) -> String? {
        let day = group.newDay ?? (group.isNew ? nil : group.sourceRow?.raw.recordValue("date")?.stringValue)
        return day.flatMap { DatePresentation.format(day: String($0.prefix(10)), as: .weekdayMonthDay) }
    }

    /// What follows "Adding to" and "Added to".
    static func destination(of groups: [PhotoImportGroup]) -> String {
        guard groups.count != 1 else {
            let group = groups[0]
            guard let target = group.target else { return "Images" }
            return group.isNew ? "a new \(EntityCatalog[target].singular.lowercased())" : group.title
        }
        let targets = Set(groups.map(\.target))
        guard targets.count == 1, let target = targets.first ?? nil else { return "\(groups.count) places" }
        return "\(groups.count) \(EntityCatalog[target].plural.lowercased())"
    }
}

/// One destination: its record, why it was chosen, and the two ways to correct the whole group.
private struct PhotoPlanGroupHeader<TypeMenu: View, MoveMenu: View>: View {
    let group: PhotoImportGroup
    @ViewBuilder let typeMenu: () -> TypeMenu
    @ViewBuilder let moveMenu: () -> MoveMenu

    var body: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    typePill
                    if group.isNew { ActionChip(outcome: .create, text: "New") }
                    if !when.isEmpty {
                        Text(when).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                Text(PhotoPlanWording.title(of: group)).font(.headline)
                if let reason {
                    Text(reason).font(.footnote).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            Menu(content: moveMenu) {
                Image(.more)
                    .foregroundStyle(.secondary)
                    .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Change where these photos go")
            .accessibilityIdentifier("photos.plan.change")
        }
    }

    private var typePill: some View {
        Menu(content: typeMenu) {
            HStack(spacing: CubbyTokens.Space.xs) {
                if let target = group.target {
                    Image(entitySymbol(for: target)).imageScale(.small)
                    Text(EntityCatalog[target].singular)
                } else {
                    Text("Images")
                }
                Image(.chevronDown).imageScale(.small)
            }
            .font(.footnote.weight(.medium))
            .foregroundStyle(CubbyTokens.foreground)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(Capsule().fill(CubbyTokens.well))
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Type: \(group.target.map { EntityCatalog[$0].singular } ?? "none")")
        .accessibilityIdentifier("photos.plan.type")
    }

    private var when: String {
        [PhotoPlanWording.day(of: group), slot].compactMap(\.self).joined(separator: " · ")
    }

    /// An exact meal time or the member's own choice needs no explaining; anything else says why.
    private var reason: String? {
        let isObvious =
            group.decision == .user || group.evidence == PhotoEvidenceScorer.Reason.matchingMealSlot.label
        return isObvious ? nil : group.evidence
    }

    private var slot: String? {
        guard !group.isNew, group.target == .meal else { return nil }
        return group.sourceRow?.raw.recordValue("mealType")?.stringValue
            .flatMap { MealSlotPresentation.byID[$0]?.label }
    }
}

/// What the whole selection is matched as. Cubby's own guess per photo is the default.
private struct PhotoTypeChips: View {
    let manifest: PhotoImportManifest
    let photoIDs: Set<String>
    let choose: (PhotoTypeScope?) -> Void
    /// Fixed when the sheet opens, so chips never slide away from a finger as guesses arrive.
    @State private var types: [EntityKey] = []

    var body: some View {
        let scopes = Set(photoIDs.map { manifest.typeScopes[$0] })
        let current = scopes.count == 1 ? scopes.first : nil
        VStack(alignment: .leading, spacing: 0) {
            Text("Match photos as").font(.footnote.weight(.medium)).foregroundStyle(.secondary)
            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    chip("Automatic", icon: .ai, scope: nil, isOn: current == .some(nil))
                    ForEach(types, id: \.self) { type in
                        chip(
                            EntityCatalog[type].singular, icon: entitySymbol(for: type), scope: .type(type),
                            isOn: current == .some(.type(type)))
                    }
                    chip("Any type", icon: .list, scope: .any, isOn: current == .some(.any))
                }
            }
            .scrollIndicators(.hidden)
        }
        .onAppear {
            guard types.isEmpty else { return }
            let all = manifest.sourceTypeOptions.map(\.source)
            types = all.filter { $0 == .meal } + all.filter { $0 != .meal }
        }
    }

    private func chip(_ title: String, icon: CubbyIcon, scope: PhotoTypeScope?, isOn: Bool) -> some View {
        Button {
            if !isOn { choose(scope) }
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(icon).imageScale(.small).accessibilityHidden(true)
                Text(title)
            }
            .font(.footnote.weight(isOn ? .semibold : .regular))
            .foregroundStyle(isOn ? CubbyTokens.interaction : CubbyTokens.foreground)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(Capsule().fill(CubbyTokens.well))
            .overlay(
                Capsule().strokeBorder(
                    isOn ? CubbyTokens.interaction : CubbyTokens.hairline,
                    lineWidth: CubbyTokens.hairlineWidth)
            )
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityIdentifier("photos.plan.match.\(title)")
    }
}

/// The same choices as a menu, for one group or one photo.
private struct PhotoTypeMenuItems: View {
    let manifest: PhotoImportManifest
    let photoIDs: Set<String>
    let choose: (PhotoTypeScope?) -> Void

    var body: some View {
        let scopes = Set(photoIDs.map { manifest.typeScopes[$0] })
        let current = scopes.count == 1 ? scopes.first : nil
        Toggle(
            "Automatic", systemImage: CubbyIcon.automation.systemName,
            isOn: binding(nil, current == .some(nil)))
        Toggle(
            "Any type", systemImage: CubbyIcon.kind.systemName,
            isOn: binding(.any, current == .some(.any)))
        Divider()
        ForEach(manifest.sourceTypeOptions) { type in
            Toggle(isOn: binding(.type(type.source), current == .some(.type(type.source)))) {
                Label(EntityCatalog[type.source].singular, icon: entitySymbol(for: type.source))
            }
        }
    }

    private func binding(_ scope: PhotoTypeScope?, _ isOn: Bool) -> Binding<Bool> {
        Binding(get: { isOn }, set: { _ in if !isOn { choose(scope) } })
    }
}

/// Upload progress and the one Assign. Its own view, so upload events redraw only this.
private struct PhotoPlanFooter: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let manifest: PhotoImportManifest
    let pendingIDs: [String]
    let placedCount: Int
    let assign: () -> Void

    private var label: String {
        switch placedCount {
        case 0: "Assign"
        case 1: "Assign 1 photo"
        default: "Assign \(placedCount) photos"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if !manifest.isResumingImage {
                PhotoPlanUpload(manifest: manifest, photoIDs: pendingIDs)
            }
            Button(action: assign) {
                Text(label).contentTransition(reduceMotion ? .identity : .numericText())
            }
            .buttonStyle(.cubby(.primary, fullWidth: true))
            .disabled(placedCount == 0 || manifest.isCommitting)
            .accessibilityIdentifier("photos.plan.assign")
        }
        .padding(.horizontal, CubbyTokens.Space.lg)
        .padding(.vertical, CubbyTokens.Space.sm)
    }
}

private struct PhotoPlanUpload: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let manifest: PhotoImportManifest
    let photoIDs: [String]

    var body: some View {
        let fraction = manifest.uploads.fraction(of: photoIDs)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label(fraction)).font(.caption).foregroundStyle(.secondary).monospacedDigit()
            ProgressView(value: fraction ?? 0)
                .progressViewStyle(.linear)
                .tint(CubbyTokens.interaction)
                .animation(reduceMotion ? nil : .linear(duration: 0.2), value: fraction)
                .accessibilityHidden(true)
        }
        .opacity(photoIDs.isEmpty ? 0 : 1)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("photos.plan.upload")
    }

    private func label(_ fraction: Double?) -> String {
        if fraction == 1 { return "Uploaded. Not saved until you assign." }
        guard manifest.isEagerStaging else { return "The upload finishes after you assign." }
        guard let fraction else { return "Preparing photos…" }
        // Every byte is out and the server is checking them, so a number would look stuck.
        if fraction >= PhotoUploadMeter.unconfirmed { return "Finishing the upload…" }
        return "Uploading \(fraction.formatted(.percent.precision(.fractionLength(0))))"
    }
}
