import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import NukeUI
import SwiftUI

/// The record a report slot belongs to, so a `records` block's verbs have something to act on.
package struct ReportHost {
    package let entity: EntityKey
    package let row: EntityRow
    /// Runs after a verb changed the record, so the screen reloads what it shows.
    package var onChanged: () -> Void = {}

    package init(entity: EntityKey, row: EntityRow, onChanged: @escaping () -> Void = {}) {
        self.entity = entity
        self.row = row
        self.onChanged = onChanged
    }
}

/// Where a report row goes: one row is one link, to its record, else to its filtered list.
/// Everything else the row names (a reference line, a URL, a list beside the record) is reached
/// from its context menu, never as a second link in the cell.
struct RecordRowLinks: Equatable {
    struct Reference: Equatable {
        let label: String
        let record: RecordSelection
    }

    struct Web: Equatable {
        let label: String
        let url: URL
    }

    let destination: Route?
    let references: [Reference]
    let urls: [Web]
    /// A list the row also counts ("12 recipes") when the record is the destination.
    let list: (label: String, route: Route)?

    init(_ row: ReportPresentation.RecordRow) {
        let record = row.entity.flatMap { entity in row.recordID.map { Route.entityDetail(entity, id: $0) } }
        let list = row.listLink.map { Route.entityList($0.entity, filters: $0.filterState) }
        destination = record ?? list
        self.list = record == nil ? nil : list.map { (row.trailing ?? "View records", $0) }
        references =
            row.lines.compactMap { line in
                guard let ref = line.ref, let entity = EntityKey(rawValue: ref.entity) else { return nil }
                return Reference(label: line.text, record: RecordSelection(key: entity, id: ref.id))
            }
            + row.sources.compactMap { source in
                source.record.map { Reference(label: source.label, record: $0) }
            }
        urls =
            row.lines.compactMap { line in line.url.map { Web(label: line.text, url: $0) } }
            + row.sources.compactMap { source in source.link.map { Web(label: source.label, url: $0) } }
            + [
                row.externalLinkLabel.flatMap { label in
                    row.externalLinkURL.map { Web(label: label, url: $0) }
                }
            ]
            .compactMap { $0 }
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.destination == rhs.destination && lhs.references == rhs.references && lhs.urls == rhs.urls
            && lhs.list?.label == rhs.list?.label && lhs.list?.route == rhs.list?.route
    }
}

/// One server-composed row: an optional thumbnail, the title, its lines, badges, the trailing
/// figure and instant. The whole row is the one link to what it names; its commands sit beside
/// it, outside the link, so a tap on Done never also opens the record.
struct RecordRowView: View {
    let row: ReportPresentation.RecordRow
    var large = false
    /// Runs the row's commands (a run's approve, apply, dismiss); nil where none are offered.
    var model: ReportSlotModel?

    @Environment(AppModel.self) private var appModel

    var body: some View {
        let links = RecordRowLinks(row)
        let leading = leadingCommand
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .center, spacing: 0) {
                if let leading, let model {
                    LeadingRowCommand(
                        symbol: leading.symbol,
                        busy: model.busyActionID != nil,
                        help: "\(leading.command.label): \(row.title)",
                        accessibilityLabel: "\(leading.command.label): \(row.title)",
                        accessibilityIdentifier: "report.command.\(leading.command.id)"
                    ) {
                        Task { await model.run(leading.command, confirmed: false) }
                    }
                }
                VStack(alignment: .leading, spacing: 0) {
                    if let destination = links.destination {
                        NavigationLink(value: destination) { content(linked: true) }
                            // Several rows share one list cell: each link takes only its own tap.
                            .buttonStyle(.plain)
                            .navigationLinkIndicatorVisibility(.hidden)
                            .contextMenu { menu(links, leading: leading) }
                    } else {
                        content(linked: false)
                    }
                    if row.badges.count > 1 { badges }
                }
            }
            let trailing = row.commands.filter { $0.id != leading?.command.id }
            if let model, !trailing.isEmpty {
                ReportCommandBar(commands: trailing, model: model)
            }
        }
    }

    /// The row's sole one-tap command when it is its entity's declared `list.rowCommand` (a
    /// task's Done): drawn leading with the declared verb's glyph, as list rows draw it, instead
    /// of a second line of buttons. Commands with inputs or a confirmation keep the bar.
    private var leadingCommand: (command: ReportCommand, symbol: CubbyIcon)? {
        guard model != nil, row.commands.count == 1, let command = row.commands.first,
            (command.inputs ?? []).isEmpty, command.declaredConfirmation == nil,
            let entity = row.entity, EntityCatalog[entity].presentation.listRowCommand == command.id,
            let verb = EntityHeroActionID(rawValue: command.id),
            let plan = HeroActionRunner.plan(for: verb, on: entity)
        else { return nil }
        // An open task's Done is an empty circle (Reminders), never the filled check that reads
        // as already done.
        return (command, verb == .complete ? .incomplete : plan.symbol)
    }

    /// An open task (its Done still offered) whose household day has passed. Compared as
    /// household calendar days, as web does, so a task due today is never overdue on a device
    /// in another zone.
    private var isOverdue: Bool {
        guard leadingCommand != nil else { return false }
        let today = HouseholdDay.string(for: .now)
        switch row.time {
        case .instant(let date)?: return HouseholdDay.string(for: date) < today
        case .date(let value)?: return PlainDate(rawValue: value).date() != nil && value < today
        case .local?, .unknown?, .unsupported?: return false
        case nil: return row.at.map { HouseholdDay.string(for: $0) < today } ?? false
        }
    }

    /// The row's context menu.
    @ViewBuilder private func menu(
        _ links: RecordRowLinks, leading: (command: ReportCommand, symbol: CubbyIcon)?
    ) -> some View {
        if let leading, let model {
            Button(leading.command.label, systemImage: leading.symbol.systemName) {
                Task { await model.run(leading.command, confirmed: false) }
            }
            .disabled(model.busyActionID != nil)
            Divider()
        }
        ForEach(links.references, id: \.record) { reference in
            Button(reference.label, systemImage: EntityCatalog[reference.record.key].icon.systemName) {
                appModel.navigator.openRecord(reference.record)
            }
        }
        if let list = links.list {
            Button(list.label, systemImage: CubbyIcon.list.systemName) { appModel.navigator.push(list.route) }
        }
        ForEach(links.urls, id: \.url) { web in
            Link(destination: web.url) { Label(web.label, icon: .openInBrowser) }
        }
    }

    private func content(linked: Bool) -> some View {
        CompactEntityRow(
            title: row.title,
            imageURL: row.imageURL,
            symbol: row.entity.map { EntityCatalog[$0].icon } ?? row.sources.first?.symbol ?? .emptySlot,
            thumbnailSize: thumbnailSize,
            // A line here is often a reason or an error, read in full.
            contextLineLimit: nil,
            // The leading command already supplies the row's glyph; real images still show.
            showsFallbackImage: leadingCommand == nil
        ) {
            // One server status leads line two, as a list row's status mark does; several keep
            // their own wrapping line below. The source follows the status, wrapping whole when
            // the two don't fit; without one, the row's first line does.
            let badge = row.badges.count == 1 ? row.badges.first : nil
            let inline = badge != nil && row.sources.isEmpty ? row.lines.first : nil
            if !row.sources.isEmpty {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: CubbyTokens.Space.xs) { statusAndSources(badge, linked: linked) }
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        statusAndSources(badge, linked: linked)
                    }
                }
            } else if let badge {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    statusPill(badge)
                    if let inline { lineView(inline, linked: linked) }
                }
            }
            ForEach(row.lines.dropFirst(inline == nil ? 0 : 1).stableKeyed(by: \.text)) { item in
                lineView(item.value, linked: linked)
            }
        } rail: {
            if let trailing = row.trailing, !trailing.isEmpty {
                Text(trailing)
            }
            if let time = row.time {
                switch time {
                case .instant(let date):
                    DateDisplay(date: date).modifier(OverdueTone(isOverdue: isOverdue))
                case .date(let value):
                    Text(ValueFormat.plainDate(value)).modifier(OverdueTone(isOverdue: isOverdue))
                case .local(let value, let timezone):
                    Text(LocalWallTimeFormatter.format(value, timezone: timezone))
                        .help("\(value) (\(timezone ?? "local time, timezone not reported"))")
                case .unknown(let receipt):
                    VStack(alignment: .trailing) {
                        Text("Event time unknown")
                        if let receipt {
                            HStack {
                                Text("Email received"); DateDisplay(date: receipt)
                            }
                        }
                    }
                case .unsupported(let raw):
                    VStack(alignment: .trailing) {
                        Text("Unsupported time")
                        Text(String(describing: raw)).font(.caption.monospaced()).textSelection(.enabled)
                    }
                }
            } else if let at = row.at {
                DateDisplay(date: at).modifier(OverdueTone(isOverdue: isOverdue))
            }
        } supplement: {
            extras(linked: linked)
            if !row.paths.isEmpty { RecordPathView(paths: row.paths) }
        }
        .accessibilityElement(children: .contain)
    }

    private func statusPill(_ badge: ReportPresentation.Status) -> some View {
        StatusPill(text: badge.label, tone: badge.tone?.chipTone ?? .neutral)
    }

    @ViewBuilder private func statusAndSources(
        _ badge: ReportPresentation.Status?, linked: Bool
    ) -> some View {
        if let badge { statusPill(badge) }
        EventSourceLine(
            sources: row.sources, linked: linked,
            // Without an image or an entity of its own, the tile already draws the first source.
            tileDrawsFirst: row.entity == nil && row.imageURL == nil && leadingCommand == nil)
    }

    @ViewBuilder private func lineView(_ line: ReportPresentation.Line, linked: Bool) -> some View {
        if !linked, line.ref == nil, let url = line.url {
            Link(line.text, destination: url).buttonStyle(.borderless)
        } else {
            Text(line.text).foregroundStyle(line.tone?.color ?? Color.primary)
                .textSelection(.enabled)
        }
    }

    private var thumbnailSize: CGFloat { large ? 112 : RecordRowMetrics.thumbnail }
    private var showsTile: Bool { row.imageURL != nil || leadingCommand == nil }

    /// Several badges on one line under the text, outside the row's link so "+N more" opens the
    /// rest instead of the record.
    private var badges: some View {
        ChipCluster(row.badges.stableKeyed(by: \.label), label: \.value.label) { statusPill($0.value) }
            .padding(.leading, showsTile ? thumbnailSize + RecordRowMetrics.columnSpacing : 0)
            .padding(.bottom, RecordRowMetrics.verticalPadding)
    }

    /// The raw block and an external link a row carries beyond its title and lines.
    @ViewBuilder private func extras(linked: Bool) -> some View {
        if let label = row.detailLabel, let text = row.detailText {
            VStack(alignment: .leading) {
                Text(label).font(.caption.weight(.medium))
                Text(text).font(.caption.monospaced()).textSelection(.enabled)
            }
            .font(.caption)
        }
        if let label = row.externalLinkLabel, let url = row.externalLinkURL {
            if linked {
                Text(label).font(.cubbyLabel)
            } else {
                Link(label, destination: url).font(.cubbyLabel).frame(minHeight: 44)
                    .buttonStyle(.borderless)
            }
            if let hint = row.externalLinkHint {
                Text(hint).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
    }
}

/// An overdue date in the destructive tone, with "Overdue" spoken so the tone is not color alone.
private struct OverdueTone: ViewModifier {
    let isOverdue: Bool

    func body(content: Content) -> some View {
        if isOverdue {
            content
                .foregroundStyle(CubbyTokens.destructive)
                .accessibilityValue("Overdue")
        } else {
            content
        }
    }
}

/// The commands the server offers on a row or a whole block. One with a declared confirmation
/// asks first; one with inputs opens a form for them first; the rest act on the tap. Nothing is
/// sent from a label: the model runs the exact request the server composed, plus only what the
/// person entered.
struct ReportCommandBar: View {
    let commands: [ReportCommand]
    let model: ReportSlotModel
    @State private var confirming: ReportCommand?
    @State private var draft: ReportCommandDraft?

    var body: some View {
        // Server-worded commands ("Approve import proposal") can be wider than half a phone
        // row: stack them rather than wrapping a label mid-word.
        ViewThatFits(in: .horizontal) {
            HStack { commandButtons }
            VStack(alignment: .leading) { commandButtons }
        }
        .confirmationDialog(
            confirming?.label ?? "", isPresented: confirmingBinding, titleVisibility: .visible,
            presenting: confirming
        ) { command in
            Button(command.label) { Task { await model.run(command, confirmed: true) } }
        } message: { command in
            Text(command.declaredConfirmation ?? "")
        }
        .sheet(item: $draft) { _ in
            if let binding = Binding($draft) {
                ReportCommandFormSheet(draft: binding, model: model)
                    .nativeSheet(.editor)
            }
        }
        // Close an open confirm step if the run's revision or offered commands changed on a poll.
        .onChange(of: commands) { _, updated in
            guard let current = confirming else { return }
            if !updated.contains(current) { confirming = nil }
        }
    }

    @ViewBuilder private var commandButtons: some View {
        ForEach(commands) { command in
            Button {
                start(command)
            } label: {
                Text(command.label)
                    .fontWeight(command.prominent ? .semibold : .regular)
                    .lineLimit(1)
                    .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .disabled(model.busyActionID != nil)
            .accessibilityIdentifier("report.command.\(command.id)")
        }
    }

    private var confirmingBinding: Binding<Bool> {
        Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } })
    }

    private func start(_ command: ReportCommand) {
        if !(command.inputs ?? []).isEmpty {
            draft = ReportCommandDraft(command: command)
        } else if command.declaredConfirmation == nil {
            Task { await model.run(command, confirmed: false) }
        } else {
            confirming = command
        }
    }
}

/// A command's inputs being filled in; each presentation starts from the server's starting values.
struct ReportCommandDraft: Identifiable {
    let id = UUID()
    let command: ReportCommand
    var form: ReportCommandForm

    init(command: ReportCommand) {
        self.command = command
        form = ReportCommandForm(command: command)
    }
}

/// The inputs a command asks for (a number, a record from the picker, one of a few options). Run
/// stays unavailable until every input has a usable answer, and asks the command's confirmation
/// first when it declares one.
struct ReportCommandFormSheet: View {
    @Binding var draft: ReportCommandDraft
    let model: ReportSlotModel
    @Environment(\.dismiss) private var dismiss
    @State private var picking: ReportCommandForm.Field?
    @State private var confirming = false
    @State private var isDirty = false
    @State private var draftDismissal = DraftDismissalState()

    private var isSaving: Bool { model.busyActionID != nil }

    var body: some View {
        NavigationStack {
            Form {
                ForEach(draft.form.fields) { field in
                    switch field.kind {
                    case .number:
                        LabeledContent(field.label) {
                            TextField(
                                field.label,
                                text: Binding(
                                    get: { draft.form.numberText(field.key) },
                                    set: {
                                        isDirty = true
                                        draft.form.setNumberText(field.key, $0)
                                    }),
                                prompt: Text("Required")
                            )
                            .labelsHidden()
                            .multilineTextAlignment(.trailing)
                            #if os(iOS)
                                .keyboardType(.decimalPad)
                            #endif
                            .accessibilityIdentifier("report.input.\(field.key)")
                        }
                    case .record(let entity):
                        Button {
                            picking = field
                        } label: {
                            LabeledContent(field.label) {
                                if let id = draft.form.text(field.key),
                                    let target = EntityKey(rawValue: entity)
                                {
                                    StoredRecordSelection(id: id, entity: target)
                                        .foregroundStyle(CubbyTokens.foreground)
                                } else {
                                    Text("Choose…").foregroundStyle(.secondary)
                                }
                            }
                            .frame(minHeight: CubbyTokens.touchTarget)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("report.input.\(field.key)")
                    case .choice(let options):
                        Picker(
                            field.label,
                            selection: Binding(
                                get: { draft.form.text(field.key) },
                                set: {
                                    isDirty = true
                                    draft.form.setChoice(field.key, $0)
                                })
                        ) {
                            ForEach(options) { option in
                                Text(option.label).tag(Optional(option.value))
                            }
                        }
                        .accessibilityIdentifier("report.input.\(field.key)")
                    case .text:
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(field.label)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            TextField(
                                field.label,
                                text: Binding(
                                    get: { draft.form.text(field.key) ?? "" },
                                    set: {
                                        isDirty = true
                                        draft.form.setText(field.key, $0)
                                    }),
                                axis: .vertical
                            )
                            .labelsHidden()
                            .lineLimit(2...6)
                            .accessibilityIdentifier("report.input.\(field.key)")
                        }
                    }
                }
                if !draft.form.isComplete {
                    Text("Still needed: \(draft.form.missing.joined(separator: ", "))")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let error = model.actionError {
                    ActionFailureNotice(message: error)
                }
            }
            .navigationTitle(draft.command.label)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        draftDismissal.request(isDirty: isDirty, isSaving: isSaving, dismiss: dismiss)
                    }
                    .keyboardShortcut(.cancelAction)
                    .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(draft.command.label) {
                        if draft.command.declaredConfirmation == nil { run() } else { confirming = true }
                    }
                    .disabled(!draft.form.isComplete || isSaving)
                    .accessibilityIdentifier("report.input.run")
                }
            }
            .draftDismissal(
                $draftDismissal, isDirty: isDirty, isSaving: isSaving, confirmInteractiveDismissal: true
            ) { dismiss() }
            .confirmationDialog(
                draft.command.label, isPresented: $confirming, titleVisibility: .visible
            ) {
                Button(draft.command.label) { run() }
            } message: {
                Text(draft.command.declaredConfirmation ?? "")
            }
            .sheet(item: $picking) { field in
                if case .record(let entity) = field.kind, let target = EntityKey(rawValue: entity) {
                    EntityPickerSheet(
                        target: target, selected: [draft.form.text(field.key)].compactMap { $0 }
                    ) {
                        picks in
                        guard let picked = picks.first else { return }
                        isDirty = true
                        draft.form.setRecord(field.key, id: picked.id)
                    }
                }
            }
        }
    }

    private func run() {
        let command = draft.command
        let form = draft.form
        Task {
            if await model.run(command, confirmed: true, form: form) != nil { dismiss() }
        }
    }
}

extension ReportPresentation.Tone {
    fileprivate var chipTone: StatusPill.Tone {
        switch self {
        case .positive: .positive
        case .warning: .warning
        case .destructive: .destructive
        case .muted: .neutral
        }
    }
}

/// A `records` report block: the server's rows and the slot's declared verbs, which the one
/// generic hero-action runner executes from their plans. Nothing here is per entity: the server
/// says which rows and which verbs; the plans say which operations.
struct RecordsBlockView: View {
    let records: ReportPresentation.Records
    let host: ReportHost?
    /// Runs row commands and shows their outcome; nil where the slot has none.
    var model: ReportSlotModel?
    /// Overview row cap for plain `records` blocks; timelines, filmstrips, forms, choice rows and
    /// disclosed blocks stay whole (`ReportPresentation.Block.isCutTo`).
    var rowLimit: Int? = nil
    /// Opens the full view of a capped block.
    var onShowAll: (() -> Void)? = nil

    @Environment(AppModel.self) private var appModel
    @State private var action: HeroActionModel?
    @State private var staged: StagedEdit?
    @State private var reviewing: AIReviewRequest?
    @State private var notice: String?
    @State private var busy = false
    @State private var selectedCapture: String?
    @State private var captureOffset = 0
    // The answers to the block's choices (a prepared import's per-line decisions).
    @State private var answers = ReportChoiceAnswers()

    /// An update editor a verb opened with a derived value staged for review.
    private struct StagedEdit: Identifiable {
        let id = UUID()
        let entity: EntityKey
        let recordID: String
        let values: [String: JSONValue]
    }

    private func plans(
        _ actions: [CollectionActionID], scope: CollectionActionScope
    ) -> [(CollectionActionID, HeroActionPlan)] {
        guard let host else { return [] }
        return actions.compactMap { id in
            guard id.scope == scope, let plan = HeroActionRunner.plan(for: id, on: host.entity) else {
                return nil
            }
            return (id, plan)
        }
    }

    private var captureFilmstrip: some View {
        let start = min(captureOffset, max(0, ((records.rows.count - 1) / 8) * 8))
        let selected = records.rows.first { $0.key == selectedCapture } ?? records.rows.first
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ScrollView(.horizontal) {
                HStack {
                    ForEach(Array(records.rows.dropFirst(start).prefix(8))) { row in
                        Button {
                            selectedCapture = row.key
                        } label: {
                            Text(row.title)
                        }
                        .accessibilityLabel("View \(row.title)")
                        .accessibilityAddTraits(row.id == selected?.id ? .isSelected : [])
                    }
                }
            }
            HStack {
                Button {
                    captureOffset = start - 8
                } label: {
                    Text("Previous captures")
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .disabled(start == 0)
                Text("\(start + 1)–\(min(start + 8, records.rows.count)) of \(records.rows.count)")
                    .font(.caption.monospacedDigit())
                Button {
                    captureOffset = start + 8
                } label: {
                    Text("Next captures")
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .disabled(start + 8 >= records.rows.count)
            }
            if let selected {
                if let url = selected.imageURL {
                    LazyImage(url: url) { state in
                        if let image = state.image {
                            image.resizable().scaledToFit()
                        } else if let error = state.error {
                            Text(error.userMessage)
                        } else {
                            LoadingIndicator(label: "Loading capture")
                        }
                    }.frame(maxWidth: .infinity, maxHeight: 500)
                        .accessibilityLabel(selected.title)
                }
                RecordRowView(row: selected, model: model)
            }
        }
    }

    var body: some View {
        if let label = records.disclosureLabel {
            DisclosureGroup(label) { content }
        } else {
            content
        }
    }

    private var held: HeldRows? {
        ReportPresentation.Block.records(records).isCutTo(rowLimit)
            ? HeldRows(limit: rowLimit, total: records.rows.count) : nil
    }

    private var visibleRows: [ReportPresentation.RecordRow] {
        held.map { Array(records.rows.prefix($0.shown)) } ?? records.rows
    }

    private var content: some View {
        VStack(
            alignment: .leading,
            spacing: records.timeline ? CubbyTokens.Space.sm : CubbyTokens.Space.xs
        ) {
            if let title = records.title {
                HStack {
                    Text(title).cubbyEyebrow().foregroundStyle(records.rows.isEmpty ? .secondary : .primary)
                    if records.rows.isEmpty { Text("Empty").font(.caption).foregroundStyle(.secondary) }
                }
            }
            ForEach(plans(records.actions, scope: .section), id: \.0) { id, plan in
                actionButton(id, plan, itemID: nil)
            }
            if records.rows.isEmpty {
                EmptyState(records.empty.isEmpty ? "No items" : records.empty, style: .inline)
            }
            if records.filmstrip && !records.rows.isEmpty { captureFilmstrip }
            ForEach(records.filmstrip ? [] : visibleRows) { row in
                if records.timeline {
                    HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                        TimelineRail(
                            state: row.stateKind, isFirst: row.id == visibleRows.first?.id,
                            isLast: row.id == visibleRows.last?.id)
                        recordRow(row)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                } else {
                    recordRow(row)
                }
            }
            if let held {
                HeldRowsFooter(
                    held: held, noun: records.title?.lowercased() ?? "rows",
                    identifier: "report.showAll", onShowAll: onShowAll)
            }
            if let footer = records.footer {
                Divider()
                Text(footer).font(.subheadline).foregroundStyle(.secondary)
            }
            if let model, !records.commands.isEmpty {
                ReportCommandBar(commands: records.commands, model: model)
            }
            if let form = records.form, let model {
                ReportFormFooterView(
                    form: form, rowChoices: records.rowChoices, answers: $answers, model: model)
            }
            verbs
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(item: $action) { model in
            HeroActionSheet(model: model) { outcome in finish(outcome) }
                .environment(appModel)
        }
        .sheet(item: $staged) { edit in
            EntityEditorSheet(
                key: edit.entity, mode: .update(id: edit.recordID), original: host?.row.raw,
                stagedValues: edit.values
            ) { _ in host?.onChanged() }
            .environment(appModel)
        }
        .sheet(item: $reviewing) { request in
            AIReviewSheet(review: request.review)
                .nativeSheet(.preview)
        }
        .alert(notice ?? "", isPresented: noticeBinding) { Button("OK") {} }
    }

    private func recordRow(_ row: ReportPresentation.RecordRow) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            RecordRowView(row: row, large: records.largeThumbnails, model: model)
            if let choice = row.choice {
                ReportChoiceView(
                    choice: choice, answers: $answers, disabled: model?.busyActionID != nil)
            }
            ForEach(plans(row.actions, scope: .row), id: \.0) { id, plan in
                if let itemID = row.recordID { actionButton(id, plan, itemID: itemID) }
            }
        }
    }

    @ViewBuilder private func actionButton(
        _ id: CollectionActionID, _ plan: HeroActionPlan, itemID: String?
    ) -> some View {
        if let host, let reason = HeroActionRunner.unmet(plan, in: host.row.raw) {
            Label(reason, icon: .info).font(.cubbyLabel).foregroundStyle(.secondary)
        } else {
            Button {
                start(plan, itemID: itemID)
            } label: {
                Label(plan.label, icon: plan.symbol)
                    .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                    .contentShape(Rectangle())
            }
            // Several tappable things share one list row: each must take only its own tap.
            .buttonStyle(.borderless)
            .disabled(busy)
            .accessibilityIdentifier("report.\(id.rawValue)")
        }
    }

    @ViewBuilder private var verbs: some View {
        ForEach(records.verbs.filter { NativePresentationCoverage.sectionAction($0.verb) == .implemented }) {
            verb in
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                verbButton(verb)
                    .buttonStyle(.borderless)
                if let reason = verb.disabledReason {
                    Text(reason).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        if let host {
            let handoffs = records.verbs.compactMap {
                NativePresentationCoverage.sectionAction($0.verb).handoff
            }
            ForEach(handoffs, id: \.label) { handoff in
                OpenOnWebButton(
                    target: handoff.target(key: host.entity, id: host.row.id), label: handoff.label
                )
                .font(.caption)
            }
        }
    }

    @ViewBuilder
    private func verbButton(_ verb: ReportPresentation.Records.Verb) -> some View {
        switch verb.verb {
        case .receiveExpense:
            let productID = host?.row.raw.recordValue("productId")?.stringValue
            ReceiveExpenseButton(expenseID: host?.row.id ?? "", productID: productID ?? "")
                .disabled(verb.disabledReason != nil || productID == nil)
        // Handed off to web (`native-coverage.ts`): `verbs` draws their web rows instead.
        case .matchStatement, .splitExpense, .assignLinePerson, .linkExpenses, .linkProducts:
            EmptyView()
        }
    }

    private var noticeBinding: Binding<Bool> {
        Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })
    }

    private func start(_ plan: HeroActionPlan, itemID: String?) {
        guard let host else { return }
        let runner = HeroActionRunner(client: appModel.client)
        guard plan.runsOnTap else {
            action = HeroActionModel(
                plan: plan, entity: host.entity, row: host.row, itemID: itemID, runner: runner)
            return
        }
        // No form and nothing destructive: one explicit tap runs it. The flag flips before the
        // task is scheduled so a second tap cannot start a second request.
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                finish(
                    try await runner.perform(
                        plan, on: host.entity, row: host.row, itemID: itemID, values: [:], confirmed: false))
            } catch {
                Diagnostics.report(error, context: "report.recordsAction")
                notice = error.userMessage
            }
        }
    }

    private func finish(_ outcome: HeroActionOutcome) {
        switch outcome {
        case .completed(let message, let changed):
            appModel.recordEntityMutation(keys: changed)
            notice = message
            host?.onChanged()
        case .editRecord(let entity, let id, let values):
            staged = StagedEdit(entity: entity, recordID: id, values: values)
        case .review(let review):
            appModel.recordEntityMutation(keys: review.changed)
            host?.onChanged()
            reviewing = AIReviewRequest(review: review)
        case .editor:
            // Only hero verbs open a create editor; no records verb has such a plan.
            break
        }
    }
}

/// One stage's mark on a `timeline` block's rail: a state dot on the line joining the stages,
/// filled where the stage supplied the result (`done`), hollow where it had nothing or was beaten.
struct TimelineRail: View {
    let state: String?
    let isFirst: Bool
    let isLast: Bool

    private var color: Color {
        switch state {
        case "done": CubbyTokens.positive
        case "warning": CubbyTokens.warning
        case "failed": CubbyTokens.destructive
        case "running": CubbyTokens.interaction
        default: CubbyTokens.graphiteSecondary
        }
    }

    private var filled: Bool { state != "skipped" && state != "not_reached" }

    var body: some View {
        VStack(spacing: 0) {
            Rectangle().fill(isFirst ? Color.clear : CubbyTokens.hairline)
                .frame(width: 1.5, height: 14)
            ZStack {
                Circle().fill(filled ? color : CubbyTokens.surface)
                Circle().strokeBorder(color, lineWidth: 1.5)
            }
            .frame(width: 10, height: 10)
            // Runs through the block's row spacing so the rail reads as one line.
            Rectangle().fill(isLast ? Color.clear : CubbyTokens.hairline)
                .frame(width: 1.5)
                .frame(maxHeight: .infinity)
                .padding(.bottom, isLast ? 0 : -CubbyTokens.Space.sm)
        }
        .frame(width: 12)
        .accessibilityHidden(true)
    }
}

/// Formats a carrier/source local wall-clock string (`YYYY-MM-DDTHH:mm[:ss]`) purely from its
/// lexical components without converting to an instant or inventing a timezone.
package enum LocalWallTimeFormatter {
    private static let monthNames = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]

    package static func format(
        _ value: String,
        timezone: String?,
        currentYear: Int? = nil
    ) -> String {
        let resolvedYear = currentYear ?? Int(HouseholdDay.string(for: .now).prefix(4)) ?? 0
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let zoneSuffix = timezone ?? "local"
        let parts = trimmed.split(maxSplits: 1) { $0 == "T" || $0 == " " }
        guard let datePart = parts.first else { return "\(trimmed) · \(zoneSuffix)" }
        let dateFields = datePart.split(separator: "-")
        guard dateFields.count == 3,
            let year = Int(dateFields[0]),
            let month = Int(dateFields[1]), (1...12).contains(month),
            let day = Int(dateFields[2]), (1...31).contains(day)
        else {
            return "\(trimmed) · \(zoneSuffix)"
        }
        let monthLabel = monthNames[month - 1]
        let dateLabel = year == resolvedYear ? "\(monthLabel) \(day)" : "\(monthLabel) \(day), \(year)"
        if parts.count == 2 {
            let timeFields = parts[1].split(separator: ":")
            if timeFields.count >= 2,
                let hour = Int(timeFields[0]), (0...23).contains(hour),
                let minute = Int(timeFields[1]), (0...59).contains(minute)
            {
                let period = hour >= 12 ? "PM" : "AM"
                let hour12 = hour % 12 == 0 ? 12 : hour % 12
                let minuteText = minute < 10 ? "0\(minute)" : "\(minute)"
                return "\(dateLabel), \(hour12):\(minuteText) \(period) · \(zoneSuffix)"
            }
        }
        return "\(dateLabel) · \(zoneSuffix)"
    }
}

/// A review waiting to be read; each analysis is its own presentation.
private struct AIReviewRequest: Identifiable {
    let id = UUID()
    let review: HeroActionReview
}
