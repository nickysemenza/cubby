import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Rate and compare the Products of one category. The category's rating profile supplies every
/// label and field, so any category works, rated before or not.
package struct ProductRatingsView: View {
    @Environment(AppModel.self) private var appModel
    @AppStorage("productRatings.categoryId") private var categoryId = ""
    @State private var load = RetainedLoad<RankingScopesOut>(context: "ranking.scopes")
    @State private var picking: CategoryPick?
    @State private var settingUp: RankingScopesOutProfilesItem?
    @State private var setupError: String?
    @State private var loadedHost: String?

    package init() {}

    /// Why the category picker is open: to rate one as it is, or to give it a profile first.
    private struct CategoryPick: Identifiable {
        let id = UUID()
        var profile: RankingScopesOutProfilesItem?
    }

    private var scope: RatingScope? {
        guard let scopes = load.value?.scopes else { return nil }
        return scopes.first { $0.covers(categoryId) } ?? scopes.first
    }

    /// Profiles no category uses yet, offered as one-step setups.
    private var unusedProfiles: [RankingScopesOutProfilesItem] {
        guard let value = load.value else { return [] }
        let used = Set(value.scopes.compactMap(\.profileKey))
        return value.profiles.filter { !used.contains($0.key) }
    }

    package var body: some View {
        Group {
            if load.value == nil, let failure = load.failure {
                LoadFailureView(title: "ratings", message: failure) { await reload() }
            } else if load.value == nil {
                LoadingIndicator.screen(label: "Loading ratings")
            } else if let scope {
                CategoryRatingsView(scope: scope, client: appModel.client)
                    .id([scope.categoryId, scope.defaultCategoryId ?? "", scope.profileKey ?? ""])
            } else {
                chooseCategory
            }
        }
        .navigationTitle(scope?.name ?? "Ratings")
        .toolbar {
            if load.value?.scopes.isEmpty == false {
                ToolbarItem { categoryMenu }
            }
        }
        .sheet(item: $picking) { pick in
            EntityPickerSheet(target: .productCategory) { picks in
                guard let id = picks.first?.id else { return }
                Task { await choose(id, profile: pick.profile) }
            }
        }
        .confirmationDialog(
            "Set up \(settingUp?.profile.labels.product ?? "category")",
            isPresented: Binding(get: { settingUp != nil }, set: { if !$0 { settingUp = nil } }),
            titleVisibility: .visible, presenting: settingUp
        ) { option in
            Button("Create “\(option.profile.labels.product)” category") {
                Task { await create(option) }
            }
            Button("Use an existing category") { picking = CategoryPick(profile: option) }
        } message: { option in
            Text("The category gets fields and wording for \(option.profile.labels.experiences).")
        }
        .alert(
            "Couldn't set up category",
            isPresented: Binding(get: { setupError != nil }, set: { if !$0 { setupError = nil } })
        ) {
            Button("OK") {}
        } message: {
            Text(setupError ?? "")
        }
        .task(id: appModel.host) {
            if loadedHost != appModel.host {
                load.reset()
                loadedHost = appModel.host
            }
            await reload()
        }
    }

    private var chooseCategory: some View {
        ScrollView {
            EmptyState(
                "Choose what to rate", icon: .rankings,
                description: "Pick any product category. Nothing needs to be bought or in stock.",
                style: .page
            ) {
                VStack(spacing: CubbyTokens.Space.sm) {
                    ForEach(unusedProfiles, id: \.key) { option in
                        CubbyButton("Set up \(option.profile.labels.product)", icon: .add, role: .primary) {
                            settingUp = option
                        }
                    }
                    CubbyButton("Choose a category", icon: .productCategory, role: .secondary) {
                        picking = CategoryPick()
                    }
                    .accessibilityIdentifier("ratings.chooseCategory")
                }
            }
            .padding(CubbyTokens.Space.lg)
        }
        .background(CubbyTokens.canvas)
    }

    private var categoryMenu: some View {
        Menu {
            Picker(
                "Category",
                selection: Binding(
                    get: { scope?.categoryId ?? "" }, set: { categoryId = $0 })
            ) {
                ForEach(load.value?.scopes ?? [], id: \.categoryId) { scope in
                    Text([scope.emoji, scope.name].compactMap(\.self).joined(separator: " "))
                        .tag(scope.categoryId)
                }
            }
            .pickerStyle(.inline)
            Button("Other category…", systemImage: CubbyIcon.productCategory.systemName) {
                picking = CategoryPick()
            }
            ForEach(unusedProfiles, id: \.key) { option in
                Button("Set up \(option.profile.labels.product)…", systemImage: CubbyIcon.add.systemName) {
                    settingUp = option
                }
            }
        } label: {
            Label("Category", icon: .productCategory)
        }
        .accessibilityIdentifier("ratings.category")
    }

    /// The list holds categories already set up or rated. A remembered or just-picked one that is
    /// neither yet is resolved by itself, which also maps a child category to the one it ranks in.
    private func reload() async {
        let client = appModel.client
        let wanted = categoryId
        await load.refresh {
            var out = try await client.rankingScopes(.init())
            guard !wanted.isEmpty, !out.scopes.contains(where: { $0.covers(wanted) })
            else { return out }
            do {
                let resolved = try await client.rankingScopes(.init(categoryId: wanted))
                guard let scope = resolved.scopes.first else { return out }
                // The same ranking, now filing new Products in the category that was picked.
                if let known = out.scopes.firstIndex(where: { $0.categoryId == scope.categoryId }) {
                    out.scopes[known] = scope
                } else {
                    out.scopes.append(scope)
                }
                if categoryId == wanted, !scope.covers(wanted) { categoryId = scope.categoryId }
            } catch  where !error.isCancellation {
                // A category deleted since, or remembered from another server: show the rest.
                Diagnostics.report(error, context: "ranking.scopes.remembered")
            }
            return out
        }
    }

    private func choose(_ id: String, profile: RankingScopesOutProfilesItem?) async {
        if let profile {
            do {
                try await appModel.client.update(
                    EntityCatalog[.productCategory], id: id,
                    patch: EntityPatch(values: ["ratingProfile": .string(profile.key)]))
                appModel.recordEntityMutation(keys: [.productCategory])
            } catch {
                setupError = error.userMessage
                return
            }
        }
        categoryId = id
        await reload()
    }

    private func create(_ option: RankingScopesOutProfilesItem) async {
        do {
            let id = try await appModel.client.create(
                EntityCatalog[.productCategory],
                body: [
                    "name": .string(option.profile.labels.product),
                    "ratingProfile": .string(option.key),
                ])
            appModel.recordEntityMutation(keys: [.productCategory])
            await choose(id, profile: nil)
        } catch {
            setupError = error.userMessage
        }
    }
}

extension RatingScope {
    /// Whether this is the ranking opened for a category, or for the one it files new Products in.
    fileprivate func covers(_ id: String) -> Bool { categoryId == id || defaultCategoryId == id }
}

/// One category's Recent, Compare and Rankings.
private struct CategoryRatingsView: View {
    @Environment(AppModel.self) private var appModel
    @State private var model: CategoryRatingsModel
    @State private var logging = false

    init(scope: RatingScope, client: CubbyClient) {
        _model = State(initialValue: CategoryRatingsModel(scope: scope, client: client))  // state-init-ok
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
                ChoiceStrip(
                    "View", selection: $model.tab,
                    options: CategoryRatingsModel.Tab.allCases.map { ($0, $0.rawValue) })
                RatingNotices(model: model)
                switch model.tab {
                case .recent: RecentExperiencesView(model: model, onLog: { logging = true })
                case .compare: CompareProductsView(model: model, onLog: { logging = true })
                case .rankings: ProductRankingView(model: model)
                }
            }
            .padding(CubbyTokens.Space.lg)
            .frame(maxWidth: 720)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .cubbyScreen()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button(model.labels.log, systemImage: CubbyIcon.add.systemName) { logging = true }
                    .accessibilityIdentifier("ratings.log")
            }
        }
        .sheet(isPresented: $logging) { ExperienceForm(model: model, mode: .log(nil)) }
        .refreshControl { await model.refresh() }
        .task { await model.start() }
        .onChange(of: model.productRevision) { appModel.recordEntityMutation(keys: [.product]) }
    }
}

/// The last change with its undo, and why an action failed.
struct RatingNotices: View {
    let model: CategoryRatingsModel

    var body: some View {
        Group {
            if let failure = model.actionError {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    ActionFailureNotice(message: failure)
                    Button {
                        model.clearError()
                    } label: {
                        Text("Dismiss")
                            .font(.caption.weight(.medium))
                            .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                }
            }
            if let undo = model.undo {
                WellInset(padding: CubbyTokens.Space.md) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Text(undo.message)
                            .font(.subheadline)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        CubbyButton("Undo", icon: .undo, role: .secondary) {
                            Task { await model.runUndo() }
                        }
                        .disabled(model.isSaving)
                        .accessibilityIdentifier("ratings.undo")
                    }
                }
            }
        }
        .onChange(of: model.actionError) { _, failure in
            guard let failure else { return }
            AccessibilityNotification.Announcement(failure).post()
        }
        .onChange(of: model.undo?.message) { _, message in
            guard let message else { return }
            AccessibilityNotification.Announcement("\(message). Undo available.").post()
        }
    }
}
