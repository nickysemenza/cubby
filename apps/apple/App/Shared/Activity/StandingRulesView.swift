import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Observation
import SwiftUI

/// The household's StandingRules, filtered by domain and status, with approve, enable/disable
/// and delete.
@MainActor
@Observable
final class StandingRulesModel {
    private let client: CubbyClient

    struct Filter: Equatable {
        let domain: StandingRuleDomain?
        let status: StandingRuleStatus?
    }

    var domain: StandingRuleDomain?
    var status: StandingRuleStatus?
    private(set) var rules: [StandingRuleRecord] = []
    private var loadedFilter: Filter?
    private var failedFilter: Filter?
    private var listError: String?

    var filter: Filter { Filter(domain: domain, status: status) }
    var hasLoaded: Bool { loadedFilter == filter }
    var loadError: String? { failedFilter == filter ? listError : nil }
    private(set) var actionError: String?
    /// Rule ids with a change in flight.
    private(set) var pending: Set<String> = []
    private var loadGeneration = 0

    init(client: CubbyClient) { self.client = client }

    func load() async {
        loadGeneration += 1
        let generation = loadGeneration
        let requested = filter
        do {
            let page = try await client.standingRules(domain: requested.domain, status: requested.status)
            // A filter change while this read was in flight started a newer one; keep that.
            guard !Task.isCancelled, generation == loadGeneration, requested == filter else { return }
            rules = page.items
            failedFilter = nil
            listError = nil
            loadedFilter = requested
        } catch is CancellationError {
            return
        } catch {
            guard !error.isCancellation, generation == loadGeneration, requested == filter else { return }
            failedFilter = requested
            listError = error.userMessage
            Diagnostics.report(error, context: "standingRules.list")
        }
    }

    func approve(_ rule: StandingRuleRecord) async {
        await mutate(rule, context: "standingRules.approve") {
            try await $0.approveStandingRule(id: rule.shortcode)
        }
    }

    func setEnabled(_ rule: StandingRuleRecord, _ enabled: Bool) async {
        await mutate(rule, context: "standingRules.update") {
            try await $0.updateStandingRuleStatus(
                id: rule.shortcode, status: enabled ? .active : .disabled)
        }
    }

    func delete(_ rule: StandingRuleRecord) async {
        guard hasLoaded, rules.contains(where: { $0.id == rule.id }), !pending.contains(rule.id) else {
            return
        }
        pending.insert(rule.id)
        defer { pending.remove(rule.id) }
        do {
            _ = try await client.deleteStandingRule(id: rule.shortcode)
            rules.removeAll { $0.id == rule.id }
            actionError = nil
            await load()
        } catch is CancellationError {
            return
        } catch {
            actionError = error.userMessage
            Diagnostics.report(error, context: "standingRules.delete")
        }
    }

    private func mutate(
        _ rule: StandingRuleRecord, context: String,
        _ change: (CubbyClient) async throws -> StandingRuleRecord
    ) async {
        guard hasLoaded, rules.contains(where: { $0.id == rule.id }), !pending.contains(rule.id) else {
            return
        }
        pending.insert(rule.id)
        defer { pending.remove(rule.id) }
        do {
            let updated = try await change(client)
            if let index = rules.firstIndex(where: { $0.id == rule.id }) {
                // Drop a rule that no longer matches the status filter.
                if let status = loadedFilter?.status, updated.status != status {
                    rules.remove(at: index)
                } else {
                    rules[index] = updated
                }
            }
            actionError = nil
            await load()
        } catch is CancellationError {
            return
        } catch {
            actionError = error.userMessage
            Diagnostics.report(error, context: context)
        }
    }
}

struct StandingRulesView: View {
    @State private var model: StandingRulesModel
    @State private var deleting: StandingRuleRecord?
    @Environment(\.dismiss) private var dismiss

    init(client: CubbyClient) {
        _model = State(initialValue: StandingRulesModel(client: client))
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            List {
                Section {
                    Picker("Domain", selection: $model.domain) {
                        Text("All").tag(StandingRuleDomain?.none)
                        Text("Finance").tag(StandingRuleDomain?.some(.finance))
                        Text("Email").tag(StandingRuleDomain?.some(.email))
                        Text("Purchase").tag(StandingRuleDomain?.some(.purchase))
                    }
                    .accessibilityIdentifier("standingRules.domain")
                    Picker("Status", selection: $model.status) {
                        Text("All").tag(StandingRuleStatus?.none)
                        Text("Proposed").tag(StandingRuleStatus?.some(.proposed))
                        Text("Active").tag(StandingRuleStatus?.some(.active))
                        Text("Disabled").tag(StandingRuleStatus?.some(.disabled))
                    }
                    .accessibilityIdentifier("standingRules.status")
                }
                if let error = model.actionError {
                    Section {
                        ActionFailureNotice(title: "Couldn't change rule", message: error, canRetry: false)
                    }
                }
                Section {
                    rulesContent
                } footer: {
                    Text(
                        "Standing rules answer matching records automatically. AI proposals wait for your approval."
                    )
                }
            }
            .cubbySectionStyle()
            .sunroomListCanvas()
            .navigationTitle("Standing rules")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .refreshable { await model.load() }
            .task(id: model.filter) { await model.load() }
            .confirmationDialog(
                "Delete “\(deleting?.label ?? "")”?",
                isPresented: Binding(
                    get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                titleVisibility: .visible,
                presenting: deleting
            ) { rule in
                Button("Delete rule", role: .destructive) {
                    Task { await model.delete(rule) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { rule in
                Text(
                    "\(rule.shortcode) stops matching new records. Records it already answered keep their answers."
                )
            }
        }
        #if os(macOS)
            .frame(minWidth: 520, idealWidth: 640, minHeight: 480, idealHeight: 680)
        #endif
    }

    @ViewBuilder private var rulesContent: some View {
        if let error = model.loadError {
            InlineLoadFailure(message: error) { await model.load() }
        }
        if !model.hasLoaded {
            if model.loadError == nil { LoadingIndicator(label: "Loading standing rules") }
        } else if model.rules.isEmpty {
            Text("No standing rules match these filters.")
                .font(.callout)
                .foregroundStyle(.secondary)
        } else {
            ForEach(model.rules) { rule in
                StandingRuleRow(
                    rule: rule,
                    isPending: model.pending.contains(rule.id),
                    onApprove: { Task { await model.approve(rule) } },
                    onSetEnabled: { enabled in Task { await model.setEnabled(rule, enabled) } },
                    onDelete: { deleting = rule })
            }
        }
    }
}

private struct StandingRuleRow: View {
    let rule: StandingRuleRecord
    let isPending: Bool
    let onApprove: () -> Void
    let onSetEnabled: (Bool) -> Void
    let onDelete: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    Text(rule.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text(rule.shortcode)
                        .font(.caption.monospaced())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .textSelection(.enabled)
                }
                HStack(spacing: CubbyTokens.Space.xs) {
                    StatusPill(text: domainLabel, category: true)
                    StatusPill(text: statusLabel, tone: statusTone)
                    if rule.source == .ai, let confidence = rule.confidence {
                        NeedsYouAIBadge(confidence: confidence)
                    }
                }
                Text(rule.matchSummary)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foreground)
                Label(rule.outcomeSummary, icon: .inherited)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    Text(hitsText(now: context.date))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                if isPending {
                    LoadingIndicator.spinner(label: "Updating rule")
                } else if rule.status == .proposed {
                    Button("Approve", action: onApprove)
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("standingRules.approve.\(rule.shortcode)")
                }
                Menu {
                    menuItems
                } label: {
                    Image(.more)
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .menuStyle(.button)
                .buttonStyle(.borderless)
                .menuIndicator(.hidden)
                .fixedSize()
                .accessibilityLabel("More actions for \(rule.label)")
                .disabled(isPending)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .contextMenu { menuItems }
        .accessibilityIdentifier("standingRules.row.\(rule.shortcode)")
    }

    @ViewBuilder private var menuItems: some View {
        if rule.status == .proposed {
            Button("Approve", systemImage: CubbyIcon.approve.systemName, action: onApprove)
        }
        if rule.status == .active {
            Button("Disable", systemImage: CubbyIcon.paused.systemName) { onSetEnabled(false) }
        } else if rule.status == .disabled {
            Button("Enable", systemImage: CubbyIcon.play.systemName) { onSetEnabled(true) }
        }
        Button("Copy shortcode", systemImage: CubbyIcon.copy.systemName) { Clipboard.copy(rule.shortcode) }
        Divider()
        Button("Delete…", systemImage: CubbyIcon.delete.systemName, role: .destructive, action: onDelete)
    }

    private var domainLabel: String {
        switch rule.domain {
        case .finance: "Finance"
        case .email: "Email"
        case .purchase: "Purchase"
        case .unrecognized(let value): value.capitalized
        }
    }

    private var statusLabel: String {
        switch rule.status {
        case .proposed: "Proposed"
        case .active: "Active"
        case .disabled: "Disabled"
        case .unrecognized(let value): value.capitalized
        }
    }

    private var statusTone: StatusPill.Tone {
        switch rule.status {
        case .active: .positive
        case .proposed: .warning
        case .disabled, .unrecognized: .neutral
        }
    }

    private func hitsText(now: Date) -> String {
        let hits = rule.hitCount == 1 ? "1 match" : "\(ValueFormat.count(rule.hitCount)) matches"
        guard let last = rule.lastMatchedAt else { return hits }
        return "\(hits) · last \(DatePresentation.relativeInstant(last, now: now))"
    }
}
