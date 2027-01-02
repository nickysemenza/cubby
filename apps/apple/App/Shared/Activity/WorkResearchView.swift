import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

struct WorkResearchView: View {
    let initialEntity: EntityKey?

    @Environment(AppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var model = WorkResearchModel()
    @State private var view: WorkResearchInputView = .open
    @State private var entity: EntityKey?
    @State private var query = ""
    @State private var expanded: WorkResearchRecordID?
    @State private var approval: SiteApproval?

    init(initialEntity: EntityKey?) {
        self.initialEntity = initialEntity
        // The route owns this filter until the member changes it on the screen.
        _entity = State(initialValue: initialEntity)  // state-init-ok
    }

    private var filter: WorkResearchFilter { .init(view: view, entity: entity, query: query) }

    private struct LoadRequest: Hashable {
        let filter: WorkResearchFilter
        let session: Int
        let active: Bool
    }

    var body: some View {
        List {
            Section {
                filters
                if let notice = model.actionNotice {
                    Label(notice, icon: .check)
                        .foregroundStyle(CubbyTokens.positive)
                        .font(.callout)
                }
                if let error = model.actionError {
                    Label(error, icon: .warning)
                        .foregroundStyle(CubbyTokens.warningInk)
                        .font(.callout)
                }
            }

            Section {
                results
            } header: {
                if !model.rows.isEmpty {
                    columnHeading
                }
            }

            if model.page > 0 || model.hasNextPage {
                Section { paging }
            }
        }
        .sunroomListCanvas()
        .cubbySectionStyle()
        .navigationTitle("Research")
        .accessibilityIdentifier("research.screen")
        .searchable(text: $query, prompt: "Search records")
        .refreshControl { await load() }
        .task(
            id: LoadRequest(
                filter: filter, session: appModel.sessionGeneration, active: scenePhase == .active)
        ) {
            guard appModel.phase == .signedIn, scenePhase == .active else { return }
            if !query.isEmpty {
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            }
            await load()
        }
        .confirmationDialog(
            "Allow research on this site?",
            isPresented: Binding(
                get: { approval != nil },
                set: { if !$0 { approval = nil } }),
            titleVisibility: .visible,
            presenting: approval
        ) { pending in
            Button(pending.action.label) { dispatch(pending.action, for: pending.record) }
        } message: { pending in
            Text(pending.host)
        }
    }

    private var filters: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: CubbyTokens.Space.md) {
                viewPicker
                Spacer()
                recordTypeMenu
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                viewPicker
                recordTypeMenu
            }
        }
    }

    private var viewPicker: some View {
        ChoiceStrip("Research view", selection: $view, options: [(.open, "Open"), (.history, "History")])
            .accessibilityIdentifier("research.view")
    }

    private var recordTypeMenu: some View {
        Menu(entity.map { EntityCatalog[$0].plural } ?? "All record types") {
            Button("All record types") { entity = nil }
            ForEach(researchEntities, id: \.self) { key in
                Button(EntityCatalog[key].plural) { entity = key }
            }
        }
        .accessibilityIdentifier("research.entity")
    }

    private var researchEntities: [EntityKey] {
        var keys = EntityCatalog.browsable.filter { descriptor in
            descriptor.fields.contains { $0.listRenderer == .dataQuality }
        }.map(\.key)
        if let initialEntity, !keys.contains(initialEntity) { keys.append(initialEntity) }
        return keys.sorted {
            EntityCatalog[$0].plural.localizedStandardCompare(EntityCatalog[$1].plural) == .orderedAscending
        }
    }

    @ViewBuilder private var results: some View {
        if let error = model.error {
            InlineLoadFailure(message: error) { await load(page: model.page) }
        }
        if model.rows.isEmpty, model.error == nil {
            if model.isLoading || !model.hasLoaded {
                LoadingIndicator(label: "Loading research")
            } else {
                ContentUnavailableView(
                    query.isEmpty
                        ? (view == .history ? "No research history" : "No open research")
                        : "No matching records",
                    systemImage: CubbyIcon.search.systemName
                )
            }
        }
        let storeCounts = model.storeCounts
        ForEach(model.rows, id: \.recordID) { row in
            let isExpanded = expanded == row.recordID
            let storeCount = row.storeGroup.flatMap { storeCounts[$0] } ?? 0
            WorkResearchRowView(
                row: row,
                isExpanded: isExpanded,
                toggle: { expanded = isExpanded ? nil : row.recordID }
            )
            .sunroomRowOnPhone()
            if isExpanded {
                WorkResearchExpandedRows(
                    row: row,
                    isSending: model.isSending,
                    storeCount: storeCount,
                    perform: { choose($0, row: row) }
                )
            }
        }
    }

    @ViewBuilder private var columnHeading: some View {
        if dynamicTypeSize.isAccessibilitySize {
            Text(view == .open ? "Open research" : "Research history")
                .accessibilityAddTraits(.isHeader)
        } else {
            ViewThatFits(in: .horizontal) {
                ResearchColumns {
                    Text("Record")
                } quality: {
                    Text("Quality")
                } status: {
                    Text("Research")
                } reason: {
                    Text("What happened or what’s missing")
                } attempt: {
                    Text("Last attempt")
                }
                .font(.caption.weight(.semibold))
                .fixedSize(horizontal: true, vertical: false)

                Text(view == .open ? "Open research" : "Research history")
            }
            .accessibilityAddTraits(.isHeader)
        }
    }

    private var paging: some View {
        HStack {
            Button {
                Task { await load(page: model.page - 1) }
            } label: {
                Text("Previous page")
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .disabled(model.page == 0 || model.isLoading)
            Spacer()
            Text("\(model.page * 25 + 1)–\(model.page * 25 + model.rows.count) of \(model.total)")
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
            Spacer()
            Button {
                Task { await load(page: model.page + 1) }
            } label: {
                Text("Next page")
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .disabled(!model.hasNextPage || model.isLoading)
        }
        .buttonStyle(.borderless)
    }

    private func load(page: Int? = nil) async {
        guard appModel.phase == .signedIn else { return }
        let client = appModel.client
        await model.load(filter, page: page, session: appModel.sessionGeneration) {
            try await client.research($0)
        }
    }

    private struct SiteApproval {
        let record: WorkResearchRecordID
        let action: WorkResearchPresentedAction
        let host: String
    }

    private func choose(_ action: WorkResearchPresentedAction, row: WorkResearchModel.Row) {
        if action.input.action == .approveSite {
            guard let host = row.handoff?.host else { return }
            approval = .init(record: row.recordID, action: action, host: host)
        } else {
            dispatch(action, for: row.recordID)
        }
    }

    private func dispatch(_ action: WorkResearchPresentedAction, for record: WorkResearchRecordID) {
        let client = appModel.client
        let session = appModel.sessionGeneration
        Task {
            guard appModel.phase == .signedIn, appModel.sessionGeneration == session else { return }
            let accepted = await model.perform(action, record: record) { try await client.researchAction($0) }
            if accepted, appModel.sessionGeneration == session { await load() }
        }
    }
}

/// Fixed columns align on wide windows. The compact row is the same record in reading order.
private struct ResearchColumns<Record: View, Quality: View, Status: View, Reason: View, Attempt: View>: View {
    @ViewBuilder let record: () -> Record
    @ViewBuilder let quality: () -> Quality
    @ViewBuilder let status: () -> Status
    @ViewBuilder let reason: () -> Reason
    @ViewBuilder let attempt: () -> Attempt

    var body: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
            record().frame(width: 155, alignment: .leading)
            quality().frame(width: 58, alignment: .leading)
            status().frame(width: 125, alignment: .leading)
            reason().frame(width: 230, alignment: .leading)
            attempt().frame(width: 110, alignment: .leading)
        }
    }
}

private struct WorkResearchRowView: View {
    let row: WorkResearchModel.Row
    let isExpanded: Bool
    let toggle: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Button(action: toggle) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                if dynamicTypeSize.isAccessibilitySize {
                    stackedSummary
                } else {
                    ViewThatFits(in: .horizontal) {
                        ResearchColumns {
                            record
                        } quality: {
                            score
                        } status: {
                            status
                        } reason: {
                            reason
                        } attempt: {
                            lastAttempt
                        }
                        .fixedSize(horizontal: true, vertical: false)

                        stackedSummary
                    }
                }
                Spacer(minLength: 0)
                Image(isExpanded ? .chevronUp : .chevronDown)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
        .accessibilityHint(isExpanded ? "Hide research details" : "Show research details")
        .accessibilityIdentifier("research.row.\(row.id)")
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private var stackedSummary: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .top) {
                record
                Spacer(minLength: CubbyTokens.Space.sm)
                score
            }
            status
            reason
            HStack(spacing: CubbyTokens.Space.xs) {
                Text("Last attempt").foregroundStyle(.secondary)
                lastAttempt
            }
            .font(.caption)
        }
    }

    private var record: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(row.name).font(.subheadline.weight(.semibold))
            Text(EntityKey(rawValue: row.entity.rawValue).map { EntityCatalog[$0].singular } ?? "Record")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var score: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(row.score.map { String($0) } ?? "—")
                .font(.subheadline.monospacedDigit().weight(.semibold))
            Text("Quality").font(.caption2).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Quality")
        .accessibilityValue(row.score.map { "\($0) out of 100" } ?? "Unscored")
    }

    private var status: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            StatusPill(
                text: statusText,
                tone: row.status == .needsMember ? .warning : row.status == .resolved ? .positive : .neutral)
            Text(automaticText)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var reason: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(row.reason.message).font(.subheadline)
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(row.reason.code)
                    .font(.caption2.monospaced())
                    .textSelection(.enabled)
                if row.moreCount > 0 {
                    Text("+\(row.moreCount) more").font(.caption2)
                }
            }
            .foregroundStyle(.secondary)
            if !row.nextStep.isEmpty {
                Text(row.nextStep)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var lastAttempt: some View {
        if let attempt = row.latestAttempt {
            Text(DatePresentation.absolute(attempt.at))
                .font(.caption.monospacedDigit())
        } else {
            Text("None yet").font(.caption).foregroundStyle(.secondary)
        }
    }

    private var statusText: String {
        switch row.status {
        case .open: "Open"
        case .running: "Researching"
        case .waiting: "Waiting"
        case .needsMember: "Needs you"
        case .resolved: "Resolved"
        case .unrecognized: "Unknown status"
        }
    }

    private var automaticText: String {
        switch row.automatic {
        case .eligible: "Can run automatically"
        case .inProgress: "Automatic work in progress"
        case .waiting: "Automatic work on hold"
        case .member: "Member action needed"
        case .unavailable: "No automatic step"
        case .unassessed: "Automatic eligibility unassessed"
        case .unrecognized: "Automatic eligibility unknown"
        }
    }

}

/// Emits expanded details as separate List rows so every link and action owns its own cell.
private struct WorkResearchExpandedRows: View {
    let row: WorkResearchModel.Row
    let isSending: Bool
    let storeCount: Int
    let perform: (WorkResearchPresentedAction) -> Void

    var body: some View {
        if let key = EntityKey(rawValue: row.entity.rawValue) {
            NavigationLink("Open record", value: Route.entityDetail(key, id: row.id))
                .sunroomRowOnPhone()
        }
        if let handoff = row.handoff {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Store access")
                    .font(.subheadline.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                detailLine(handoff.host, secondary: "\(handoff.accountLabel) · \(handoff.deviceLabel)")
                if storeCount > 1 {
                    Text("\(storeCount) records on this page share this store account.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if row.presentedActions.contains(where: { $0.input.action == .openStore }) {
                    Text(
                        "If Chrome asks you to sign in, finish there. You can choose 1Password in Chrome. Cubby resumes after it verifies access."
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
            }
            .sunroomRowOnPhone()
            actionRows
        } else if !row.presentedActions.isEmpty {
            actionRows
        }
        if !row.gaps.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Gaps")
                    .font(.subheadline.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                ForEach(row.gaps, id: \.self) { gap in
                    detailLine(gap.message, secondary: gap.code)
                }
            }
            .sunroomRowOnPhone()
        }
        if !row.attempts.isEmpty {
            Text("Attempts")
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
                .sunroomRowOnPhone()
            ForEach(row.attempts, id: \.self) { attempt in
                NavigationLink(value: Route.entityDetail(.run, id: attempt.runId)) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack {
                            Text(attempt.status.replacingOccurrences(of: "_", with: " ").capitalized)
                            Spacer()
                            Text(DatePresentation.absolute(attempt.at))
                                .monospacedDigit()
                        }
                        if let reason = attempt.reason {
                            detailLine(reason.message, secondary: reason.code)
                        }
                    }
                    .font(.callout)
                }
                .sunroomRowOnPhone()
            }
            if row.moreAttempts == true {
                Text("Showing latest 8 attempts")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .sunroomRowOnPhone()
            }
        }
        if !row.evidence.isEmpty {
            Text("Evidence")
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
                .sunroomRowOnPhone()
            ForEach(row.evidence, id: \.self) { evidence in
                if let url = evidence.safeURL {
                    Link(destination: url) { detailLine(evidence.label, secondary: evidence.host) }
                        .sunroomRowOnPhone()
                } else {
                    detailLine(evidence.label, secondary: evidence.host)
                        .sunroomRowOnPhone()
                }
            }
        }
    }

    @ViewBuilder private var actionRows: some View {
        ForEach(row.presentedActions) { action in
            Button {
                perform(action)
            } label: {
                Text(action.label)
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .disabled(isSending)
            .accessibilityIdentifier("research.action.\(action.input.action.rawValue)")
            .sunroomRowOnPhone()
        }
    }

    private func detailLine(_ title: String, secondary: String) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(title).font(.callout)
            Text(secondary).font(.caption).foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
