import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The typed view of one `EntityFilterState` through a descriptor's filters: each control kind
/// reads and writes its wire parameter(s) here, so the sheet's controls and a test speak the same
/// mapping (`FilterDescriptor` + control value → `EntityFilterState`).
struct EntityFilterDraft: Hashable {
    var state: EntityFilterState

    init(_ state: EntityFilterState = EntityFilterState()) {
        self.state = state
    }

    /// The named states an id filter accepts beside record codes, sent unbranded: "Me" when the
    /// filter declares `currentMember`, then the declaration's own `sentinels` (an Owner
    /// filter's Household).
    static func tokens(_ filter: FilterDescriptor) -> [LabeledOption] {
        (filter.currentMember ? [LabeledOption(value: FilterDescriptor.currentMemberToken, label: "Me")] : [])
            + (filter.sentinels ?? [])
    }

    /// What a record reference reads as; the views answer from their `RecordSelectionResolver`.
    typealias RecordName = (EntityKey, String) -> String

    /// A picked value as shown to a person: a token reads as its label ("Me"), never `@me`, and
    /// a record reads as its name, never its code.
    static func displayName(
        forFilterValue value: String, in filter: FilterDescriptor, recordName: RecordName
    ) -> String {
        if let token = tokens(filter).first(where: { $0.value == value }) { return token.label }
        return filter.targetEntity.map { recordName($0, value) } ?? value
    }

    /// The filters the sheet renders as sections. A reference filter's generated subtree toggle
    /// and a value filter's presence parameter render inside that filter's own section, so their
    /// standalone descriptors would write the same parameter twice.
    static func sections(of descriptor: EntityDescriptor) -> [FilterDescriptor] {
        let embedded = Set(
            descriptor.filters.flatMap { [$0.subtreeParam, $0.presenceParam].compactMap(\.self) })
        return descriptor.filters.filter { filter in
            guard case .param(let name) = filter.wire else { return true }
            return !embedded.contains(name)
        }
    }

    /// `text`, `boolean`, `presence`, and a one-parameter `range`: the one string under the
    /// parameter, empty when unset.
    func value(_ filter: FilterDescriptor) -> String {
        values(filter).first ?? ""
    }

    mutating func setValue(_ value: String, for filter: FilterDescriptor) {
        guard case .param(let name) = filter.wire else { return }
        state.set([value], for: name)
    }

    /// The two sides of a value filter: "is" picks the values rows match (the filter's wire
    /// parameter), "is not" the values they must not match (`excludeParam`). Both can hold values.
    enum Side: Hashable {
        case include
        case exclude
    }

    /// The parameter a side writes; nil for "is not" on a filter without an exclude key.
    static func parameter(_ filter: FilterDescriptor, side: Side) -> String? {
        switch side {
        case .include:
            guard case .param(let name) = filter.wire else { return nil }
            return name
        case .exclude:
            return filter.excludeParam
        }
    }

    /// `multiselect`, `idMulti`: the picked values (any-of) on one side.
    func values(_ filter: FilterDescriptor, side: Side = .include) -> [String] {
        Self.parameter(filter, side: side).flatMap { state[$0] } ?? []
    }

    /// Picking a specific value clears Any value, which already includes it; No value stays.
    /// A value lives on one side only, so picking it removes it from the other.
    mutating func setValues(_ values: [String], for filter: FilterDescriptor, side: Side = .include) {
        guard let name = Self.parameter(filter, side: side) else { return }
        state.set(values, for: name)
        let other: Side = side == .include ? .exclude : .include
        if let otherName = Self.parameter(filter, side: other), let current = state[otherName] {
            state.set(current.filter { !values.contains($0) }, for: otherName)
        }
        if side == .include, !values.isEmpty, presence(filter) == Self.anyValue,
            let param = filter.presenceParam
        {
            state.remove(param)
        }
    }

    func selects(_ value: String, in filter: FilterDescriptor, side: Side = .include) -> Bool {
        values(filter, side: side).contains(value)
    }

    /// Adds or removes one value; the other picks stay.
    mutating func set(_ value: String, _ on: Bool, for filter: FilterDescriptor, side: Side = .include) {
        let rest = values(filter, side: side).filter { $0 != value }
        setValues(on ? [value] + rest : rest, for: filter, side: side)
    }

    /// The "is not" side as one line: "Category is not Outerwear or Socks"; nil when none.
    static func optionLabels(for filter: FilterDescriptor, in descriptor: EntityDescriptor)
        -> [String: String]
    {
        Dictionary(
            options(for: filter, in: descriptor).map { ($0.value, $0.label) },
            uniquingKeysWith: { first, _ in first })
    }

    static func displayLabels(
        for values: [String], filter: FilterDescriptor, in descriptor: EntityDescriptor,
        recordName: RecordName
    ) -> [String] {
        let labels = optionLabels(for: filter, in: descriptor)
        return values.map {
            labels[$0] ?? displayName(forFilterValue: $0, in: filter, recordName: recordName)
        }
    }

    static func excludedSummary(
        _ filter: FilterDescriptor, in descriptor: EntityDescriptor, state: EntityFilterState,
        recordName: RecordName
    ) -> String? {
        guard let name = filter.excludeParam, let excluded = state[name], !excluded.isEmpty else {
            return nil
        }
        let values = displayLabels(for: excluded, filter: filter, in: descriptor, recordName: recordName)
        return "\(label(for: filter, in: descriptor)) is not \(values.joined(separator: " or "))"
    }

    /// Clears the "is not" side alone.
    mutating func clearExcluded(_ filter: FilterDescriptor) {
        if let name = filter.excludeParam { state.remove(name) }
    }

    /// One active filter side as a removable chip at the top of the sheet. The "is" and "is not"
    /// sides are separate chips, so removing the exclusions keeps the picks.
    struct Chip: Hashable, Identifiable {
        let columnId: String
        let side: Side
        let label: String
        let icon: CubbyIcon
        var id: String { "\(columnId).\(side)" }
    }

    static func chips(
        in descriptor: EntityDescriptor, state: EntityFilterState, recordName: RecordName
    ) -> [Chip] {
        sections(of: descriptor).flatMap { filter in
            [
                includedSummary(filter, in: descriptor, state: state, recordName: recordName).map {
                    Chip(columnId: filter.columnId, side: .include, label: $0, icon: filter.icon)
                },
                excludedSummary(filter, in: descriptor, state: state, recordName: recordName).map {
                    Chip(columnId: filter.columnId, side: .exclude, label: $0, icon: filter.icon)
                },
            ].compactMap(\.self)
        }
    }

    mutating func remove(_ chip: Chip, in descriptor: EntityDescriptor) {
        guard let filter = descriptor.filters.first(where: { $0.columnId == chip.columnId }) else { return }
        switch chip.side {
        case .include:
            let excluded = filter.excludeParam.flatMap { state[$0] }
            clear(filter)
            if let name = filter.excludeParam, let excluded { state.set(excluded, for: name) }
        case .exclude:
            clearExcluded(filter)
        }
    }

    /// Everything but the "is not" side as one line: "Category is Outerwear or No value",
    /// "Verified from 2026-01-01"; nil when that side is unset.
    static func includedSummary(
        _ filter: FilterDescriptor, in descriptor: EntityDescriptor, state: EntityFilterState,
        recordName: RecordName
    ) -> String? {
        let draft = EntityFilterDraft(state)
        let label = label(for: filter, in: descriptor)
        var parts: [String] = []
        switch filter.kind {
        case .multiselect, .idMulti:
            let values = displayLabels(
                for: draft.values(filter), filter: filter, in: descriptor, recordName: recordName)
            var alternatives: [String] = []
            if !values.isEmpty {
                alternatives.append(values.joined(separator: draft.matchesAll(filter) ? " and " : " or "))
            }
            switch draft.presence(filter) {
            case anyValue: alternatives.append("Any value")
            case noValue: alternatives.append("No value")
            default: break
            }
            if !alternatives.isEmpty {
                parts.append("\(label) is \(alternatives.joined(separator: " or "))")
            }
            if !draft.includesSubtree(filter) {
                let target = filter.targetEntity.map { EntityCatalog[$0].plural.lowercased() } ?? "records"
                parts.append(parts.isEmpty ? "\(label) without sub-\(target)" : "without sub-\(target)")
            }
        case .range:
            if case .param = filter.wire {
                let value = draft.value(filter)
                guard !value.isEmpty else { return nil }
                let option = options(for: filter, in: descriptor).first { $0.value == value }
                return "\(label): \(option?.label ?? value)"
            }
            let range = draft.range(filter)
            let bound = { (value: String) in RelativeDate.offset(value).map(RelativeDate.describe) ?? value }
            switch (range.from.isEmpty, range.to.isEmpty) {
            case (false, false): parts.append("\(label) \(bound(range.from)) – \(bound(range.to))")
            case (false, true): parts.append("\(label) from \(bound(range.from))")
            case (true, false): parts.append("\(label) to \(bound(range.to))")
            case (true, true): break
            }
            switch range.presence {
            case anyValue: parts.append(parts.isEmpty ? "\(label) has a value" : "has a value")
            case noValue: parts.append(parts.isEmpty ? "\(label) has no value" : "or no value")
            default: break
            }
        case .text, .presence, .boolean:
            let value = draft.value(filter)
            guard !value.isEmpty else { return nil }
            let shown: String =
                switch (filter.kind, value) {
                case (.presence, "has"): "Has"
                case (.presence, "none"): "None"
                case (.boolean, "true"): "Yes"
                case (.boolean, "false"): "No"
                default: value
                }
            return "\(label): \(shown)"
        }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    /// The presence parameter's values: Any value (`has`) and No value (`none`).
    static let anyValue = "has"
    static let noValue = "none"

    /// `has`, `none`, or nil when the filter has no presence parameter or it is unset.
    func presence(_ filter: FilterDescriptor) -> String? {
        filter.presenceParam.flatMap { state[$0]?.first }
    }

    /// Any value includes every specific value, so turning it on clears them and No value.
    mutating func setAnyValue(_ on: Bool, for filter: FilterDescriptor) {
        guard let param = filter.presenceParam else { return }
        if on {
            if case .param(let name) = filter.wire { state.remove(name) }
            state.set([Self.anyValue], for: param)
        } else if presence(filter) == Self.anyValue {
            state.remove(param)
        }
    }

    /// No value combines with specific values ("A or no value") and replaces Any value.
    mutating func setNoValue(_ on: Bool, for filter: FilterDescriptor) {
        guard let param = filter.presenceParam else { return }
        if on {
            state.set([Self.noValue], for: param)
        } else if presence(filter) == Self.noValue {
            state.remove(param)
        }
    }

    /// Match all (`matchParam=all`) on a multi-valued field; absent means Match any.
    func matchesAll(_ filter: FilterDescriptor) -> Bool {
        filter.matchParam.flatMap { state[$0]?.first } == "all"
    }

    mutating func setMatchesAll(_ on: Bool, for filter: FilterDescriptor) {
        guard let param = filter.matchParam else { return }
        state.set(on ? ["all"] : [], for: param)
    }

    /// Include sub-‹entity› on a hierarchical reference: on by default, so only "false" is sent.
    func includesSubtree(_ filter: FilterDescriptor) -> Bool {
        filter.subtreeParam.flatMap { state[$0]?.first } != "false"
    }

    mutating func setIncludesSubtree(_ on: Bool, for filter: FilterDescriptor) {
        guard let param = filter.subtreeParam else { return }
        state.set(on ? [] : ["false"], for: param)
    }

    /// `range`: the `from`/`to` bounds and the presence arm, each empty when unset.
    struct Range: Hashable {
        var from = ""
        var to = ""
        var presence = ""
    }

    func range(_ filter: FilterDescriptor) -> Range {
        guard case .range(let from, let to, let presence) = filter.wire else { return Range() }
        return Range(
            from: state[from]?.first ?? "",
            to: state[to]?.first ?? "",
            presence: presence.flatMap { state[$0]?.first } ?? "")
    }

    mutating func setRange(_ range: Range, for filter: FilterDescriptor) {
        guard case .range(let from, let to, let presence) = filter.wire else { return }
        state.set([range.from], for: from)
        state.set([range.to], for: to)
        if let presence { state.set([range.presence], for: presence) }
    }

    /// Whether any of the filter's parameters carry a value.
    func isActive(_ filter: FilterDescriptor) -> Bool {
        filter.parameterNames.contains { state[$0] != nil }
    }

    mutating func clear(_ filter: FilterDescriptor) {
        for name in filter.parameterNames { state.remove(name) }
    }

    /// A `range` filter edits dates when its column is a date/timestamp field, else numbers.
    static func rangeIsDates(_ filter: FilterDescriptor, in descriptor: EntityDescriptor) -> Bool {
        guard let field = descriptor.field(filter.columnId) else {
            return filter.columnId.hasSuffix("At") || filter.columnId.hasSuffix("Date")
                || filter.columnId.hasSuffix("On")
        }
        return field.kind == .date || field.kind == .timestamp
    }

    /// The choices a `multiselect` offers: declared `options`, else the list route's
    /// enum values under the wire name.
    struct Option: Hashable, Identifiable {
        let value: String
        let label: String
        var id: String { value }
    }

    static func options(for filter: FilterDescriptor, in descriptor: EntityDescriptor) -> [Option] {
        if let options = filter.options { return options.map { Option(value: $0.value, label: $0.label) } }
        guard case .param(let name) = filter.wire, let values = descriptor.filterValues(for: name) else {
            return []
        }
        return values.map {
            Option(value: $0, label: $0.replacingOccurrences(of: "_", with: " ").capitalized)
        }
    }

    /// The record ids the active filters pick, by target: what a view resolves to name them.
    static func recordIDs(
        in descriptor: EntityDescriptor, state: EntityFilterState
    ) -> [(EntityKey, [String])] {
        let draft = EntityFilterDraft(state)
        return sections(of: descriptor).compactMap { filter in
            guard let target = filter.targetEntity else { return nil }
            let tokens = Set(tokens(filter).map(\.value))
            let ids = (draft.values(filter) + draft.values(filter, side: .exclude))
                .filter { !tokens.contains($0) }
            return ids.isEmpty ? nil : (target, ids)
        }
    }

    static func label(for filter: FilterDescriptor, in descriptor: EntityDescriptor) -> String {
        if let label = filter.label { return label }
        if let field = descriptor.field(filter.columnId) { return field.label }
        let stripped = filter.placeholder.replacingOccurrences(of: "...", with: "")
        if stripped.lowercased().hasPrefix("filter by ") { return String(stripped.dropFirst(10)).capitalized }
        if stripped.lowercased().hasPrefix("filter ") { return String(stripped.dropFirst(7)).capitalized }
        return stripped.isEmpty ? filter.columnId : stripped
    }
}

package extension RecordSelectionResolver {
    func name(_ entity: EntityKey, _ id: String) -> String {
        title(id, descriptor: EntityCatalog[entity])
    }

    func resolve(filters: EntityFilterState, of descriptor: EntityDescriptor, client: CubbyClient) async {
        for (target, ids) in EntityFilterDraft.recordIDs(in: descriptor, state: filters) {
            await resolve(ids, descriptor: EntityCatalog[target], client: client)
        }
    }
}

/// Live record counts for a filter state, read through the same list route the list uses: the
/// total, what each single removal would show once nothing matches, and each choice's count under
/// the other filters. The server counts; nothing here is inferred from loaded rows. The search query
/// scopes every read, but never becomes a removable chip.
@MainActor @Observable
final class EntityFilterCounts {
    struct Total: Hashable {
        let filters: EntityFilterState
        let query: String?
        let revision: Int
        let known: Int
        /// Records whose membership still waits on a derived result.
        let unresolved: Int
    }

    /// One condition whose removal alone brings records back.
    struct Recovery: Hashable, Identifiable {
        let chipID: String
        let count: Int
        var id: String { chipID }
    }

    /// A choice filter the list can also group by, so one grouped read counts all its values.
    struct ChoiceScope: Hashable {
        let columnId: String
        let grouping: String
        /// Every other filter; picking values in this one never changes its own counts.
        let filters: EntityFilterState

        init?(_ filter: FilterDescriptor, in descriptor: EntityDescriptor, draft: EntityFilterDraft) {
            // A subtree filter also matches descendants, which a group's own count leaves out.
            guard filter.kind == .multiselect, filter.subtreeParam == nil,
                let choice = descriptor.grouping.first(where: {
                    $0.filter?.columnId == filter.columnId && $0.reason == nil && $0.buckets.isEmpty
                })
            else { return nil }
            var others = draft
            others.clear(filter)
            columnId = filter.columnId
            grouping = choice.id
            filters = others.state
        }
    }

    private(set) var total: Total?
    private(set) var recoveries: [Recovery] = []
    private(set) var failure: String?
    private(set) var isLoading = false
    private var choices: [ChoiceScope: [String: Int]] = [:]

    static func supports(_ descriptor: EntityDescriptor) -> Bool {
        descriptor.key.nativeReadKind == .kernel && descriptor.key.httpActions.contains(.list)
    }

    /// The total for the current criteria; nil while a new scope is being counted.
    func total(for filters: EntityFilterState, query: String?, revision: Int) -> Total? {
        guard let total, total.filters == filters, total.query == query, total.revision == revision
        else { return nil }
        return total
    }

    /// How many records hold `value` under the other filters. Nil when the server did not count
    /// it: a value absent from the groups is left unnumbered rather than claimed as zero.
    func count(_ value: String, in scope: ChoiceScope?) -> Int? {
        scope.flatMap { choices[$0]?[value] }
    }

    private static func scoped(_ filters: EntityFilterState, descriptor: EntityDescriptor, query: String?)
        -> EntityFilterState
    {
        guard let query, !query.isEmpty, let search = descriptor.primarySearch else { return filters }
        var result = filters
        result.set([query], for: search.key)
        return result
    }

    /// Starts a count for the current scope. The sheet's `.task(id:)` cancels superseded loads,
    /// so results and errors are applied only after checking cancellation.
    func load(
        _ filters: EntityFilterState, of descriptor: EntityDescriptor, query: String?, revision: Int,
        client: CubbyClient
    ) async {
        guard Self.supports(descriptor) else { return }
        isLoading = true
        failure = nil
        if total != nil { try? await Task.sleep(for: .milliseconds(300)) }
        guard !Task.isCancelled else { return }
        do {
            let meta = try await client.list(
                descriptor, page: 1, pageSize: 1,
                filters: Self.scoped(filters, descriptor: descriptor, query: query)
            ).meta
            guard !Task.isCancelled else { return }
            guard let known = meta.totalCount else {
                total = nil
                recoveries = []
                isLoading = false
                return
            }
            recoveries = []
            total = Total(
                filters: filters, query: query, revision: revision, known: known,
                unresolved: meta.unresolvedCount ?? 0)
            if known == 0 {
                let found = try await Self.recoveries(
                    from: filters, of: descriptor, query: query, client: client)
                guard !Task.isCancelled else { return }
                recoveries = found
            }
            isLoading = false
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "list.filterCount")
            total = nil
            recoveries = []
            failure = error.userMessage
            isLoading = false
        }
    }

    /// Counts the list without each active condition in turn, largest first.
    private static func recoveries(
        from filters: EntityFilterState, of descriptor: EntityDescriptor, query: String?, client: CubbyClient
    ) async throws -> [Recovery] {
        let chips = EntityFilterDraft.chips(in: descriptor, state: filters) { _, id in id }
        let relaxed = chips.map { chip in
            var draft = EntityFilterDraft(filters)
            draft.remove(chip, in: descriptor)
            return scoped(draft.state, descriptor: descriptor, query: query)
        }
        let counts = try await withThrowingTaskGroup(of: (Int, Int).self) { group in
            for (index, state) in relaxed.enumerated() {
                group.addTask {
                    let page = try await client.list(descriptor, page: 1, pageSize: 1, filters: state)
                    return (index, page.meta.totalCount ?? 0)
                }
            }
            var counts: [Int: Int] = [:]
            for try await (index, count) in group { counts[index] = count }
            return counts
        }
        return chips.enumerated()
            .compactMap { index, chip in
                counts[index].flatMap { $0 > 0 ? Recovery(chipID: chip.id, count: $0) : nil }
            }
            .sorted { $0.count > $1.count }
    }

    /// Counts the open choice filters not yet counted. A failed read leaves the choices
    /// unnumbered and usable.
    func loadChoices(
        _ scopes: [ChoiceScope], of descriptor: EntityDescriptor, query: String?, client: CubbyClient
    ) async {
        guard Self.supports(descriptor) else { return }
        for scope in scopes where choices[scope] == nil {
            do {
                let meta = try await client.list(
                    descriptor, page: 1, pageSize: 1,
                    filters: Self.scoped(scope.filters, descriptor: descriptor, query: query),
                    groupBy: [ListGroupDimension(key: scope.grouping)]
                ).meta
                guard !Task.isCancelled else { return }
                choices[scope] = Dictionary(
                    (meta.groups ?? []).compactMap { group in group.path.first.map { ($0, group.count) } },
                    uniquingKeysWith: { first, _ in first })
            } catch {
                guard !Task.isCancelled else { return }
                Diagnostics.report(error, context: "list.filterChoiceCounts")
            }
        }
    }
}

/// When the filters together match nothing: one button per condition that alone brings records
/// back, with how many. Rows only; the caller places them in a form or under the chips.
struct EntityFilterRecoveryRows: View {
    let descriptor: EntityDescriptor
    let chips: [EntityFilterDraft.Chip]
    let recoveries: [EntityFilterCounts.Recovery]
    let remove: (EntityFilterDraft.Chip) -> Void

    var body: some View {
        // A recovery outlives its chip for one pass while new filters are counted.
        ForEach(recoveries) { recovery in
            if let chip = chips.first(where: { $0.id == recovery.chipID }) {
                let count = EntityFilterRecoveryRows.countText(recovery.count, of: descriptor)
                Button {
                    remove(chip)
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        Label("Remove \(chip.label)", icon: .clear)
                            .foregroundStyle(CubbyTokens.interaction)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text(count).monospacedDigit().foregroundStyle(.secondary)
                    }
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove \(chip.label), shows \(count)")
                .accessibilityIdentifier("filter.recover.\(chip.id)")
            }
        }
    }

    static func countText(_ count: Int, of descriptor: EntityDescriptor) -> String {
        "\(ValueFormat.count(count)) \((count == 1 ? descriptor.singular : descriptor.plural).lowercased())"
    }
}

/// Every declared filter of one entity as a form, applied in one go. Each `EntityFilterKind`
/// maps to a native control; a filter the sheet cannot edit (an id picker whose target has no
/// descriptor) is left untouched rather than dropped.
///
/// The sheet leads with what is active, not with the schema: active conditions first as wrapping
/// summaries with their own Remove, then the editor of each active (or just added) filter, then
/// Add filter for the rest. Every include, exclude, presence, match and subtree control is still
/// drawn for an opened filter; unknown wire keys stay in the draft untouched. The first row
/// counts the draft before it is applied, and offers a way back when it matches nothing.
struct EntityFilterSheet: View {
    let descriptor: EntityDescriptor
    let onApply: (EntityFilterState) async -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @ScaledMetric(relativeTo: .body) private var relativeDaysWidth: CGFloat = 64
    @State private var names = RecordSelectionResolver()
    @State private var draft: EntityFilterDraft
    @State private var picking: FilterDescriptor?
    /// The side the open record picker writes.
    @State private var pickingSide: EntityFilterDraft.Side = .include
    /// Filters whose editor shows the "is not" side (by `columnId`); every editor opens on "is".
    @State private var excluding: Set<String> = []
    @State private var pendingTokens: [String: String] = [:]
    /// Filters whose editor is shown (by `columnId`): the active ones, plus any the member added.
    /// Clearing an opened filter keeps its editor in place rather than making it jump away.
    @State private var opened: Set<String>
    @State private var counts = EntityFilterCounts()
    @State private var countAttempt = 0
    private let query: String?
    private let unresolved: Bool
    private let initial: EntityFilterState

    init(
        descriptor: EntityDescriptor, filters: EntityFilterState, query: String? = nil,
        unresolved: Bool = false,
        onApply: @escaping (EntityFilterState) async -> Void
    ) {
        self.descriptor = descriptor
        self.onApply = onApply
        self.query = query
        self.unresolved = unresolved
        self.initial = filters
        // Presented via `.sheet(isPresented:)` at a fixed call site (`EntityListView`) —
        // dismissing tears the subtree down, so re-presenting rebuilds this seed fresh.
        let seed = EntityFilterDraft(filters)
        _draft = State(initialValue: seed)  // state-init-ok
        let active = EntityFilterDraft.sections(of: descriptor).filter { seed.isActive($0) }
        _opened = State(initialValue: Set(active.map(\.columnId)))  // state-init-ok
    }

    var body: some View {
        NavigationStack {
            Form {
                matches
                activeChips
                ForEach(
                    EntityFilterDraft.sections(of: descriptor).filter { opened.contains($0.columnId) },
                    id: \.columnId
                ) { filter in
                    Section {
                        control(for: filter)
                    } header: {
                        HStack {
                            AttributeLabel(
                                EntityFilterDraft.label(for: filter, in: descriptor), icon: filter.icon)
                            Spacer()
                            if draft.isActive(filter) {
                                Button {
                                    draft.clear(filter)
                                } label: {
                                    Text("Clear")
                                        .font(.caption)
                                        .frame(minHeight: CubbyTokens.hitTarget)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.borderless)
                            } else {
                                Button {
                                    opened.remove(filter.columnId)
                                } label: {
                                    Text("Hide")
                                        .font(.caption)
                                        .frame(minHeight: CubbyTokens.hitTarget)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                    }
                    .accessibilityIdentifier("filter.section.\(filter.columnId)")
                }
                addFilter
            }
            .formStyle(.grouped)
            .task(id: draft.state) {
                await names.resolve(filters: draft.state, of: descriptor, client: appModel.client)
            }
            .task(
                id: CountKey(
                    filters: draft.state, query: query, revision: countRevision, attempt: countAttempt)
            ) {
                await counts.load(
                    draft.state, of: descriptor, query: query, revision: countRevision,
                    client: appModel.client)
            }
            .task(id: choiceScopes) {
                await counts.loadChoices(choiceScopes, of: descriptor, query: query, client: appModel.client)
            }
            .onChange(of: counts.total) { _, total in
                if total?.known == 0, total?.unresolved == 0 {
                    AccessibilityNotification.Announcement(
                        "No matching \(descriptor.plural.lowercased())"
                    ).post()
                }
            }
            .navigationTitle("Filters")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .destructiveAction) {
                    Button("Reset") {
                        draft = EntityFilterDraft()
                        opened = []
                        excluding = []
                        pendingTokens = [:]
                    }
                    .disabled(draft.state.isEmpty)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Apply") {
                        let state = draft.state
                        Task { await onApply(state) }
                        dismiss()
                    }
                    .disabled(draft.state == initial)
                }
            }
            .sheet(item: $picking) { filter in
                if let target = filter.targetEntity {
                    // A declared `singleValue` scope filter takes one record.
                    EntityPickerSheet(
                        target: target, multiple: filter.singleValue != true,
                        selected: pickedIDs(filter, side: pickingSide)
                    ) { picks in
                        // The picker never sees a token ("Me", Household), so keep them across a pick.
                        let kept = EntityFilterDraft.tokens(filter).map(\.value).filter {
                            draft.selects($0, in: filter, side: pickingSide)
                        }
                        draft.setValues(kept + picks.map(\.id), for: filter, side: pickingSide)
                    }
                }
            }
        }
        .nativeSheet(.editor)
    }

    private struct CountKey: Hashable {
        let filters: EntityFilterState
        let query: String?
        let revision: Int
        let attempt: Int
    }

    private var countRevision: Int { appModel.entityRevision(of: [descriptor.key]) }

    private var choiceScopes: [EntityFilterCounts.ChoiceScope] {
        EntityFilterDraft.sections(of: descriptor)
            .filter { opened.contains($0.columnId) }
            .compactMap { EntityFilterCounts.ChoiceScope($0, in: descriptor, draft: draft) }
    }

    /// What the draft would show before Apply. While a change is counted the last figure stays,
    /// muted, so the row never jumps or shows an old number as current.
    @ViewBuilder
    private var matches: some View {
        if EntityFilterCounts.supports(descriptor) {
            let current = counts.total(for: draft.state, query: query, revision: countRevision)
            Section {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(unresolved ? "Known matches" : query == nil ? "Matches" : "Search matches")
                    Spacer(minLength: CubbyTokens.Space.sm)
                    if counts.isLoading {
                        LoadingIndicator.spinner(label: "Loading counts", hiddenFromAccessibility: true)
                    }
                    Text(
                        counts.total.map(matchText) ?? (counts.isLoading ? "Counting…" : "Count unavailable")
                    )
                    .monospacedDigit()
                    .multilineTextAlignment(.trailing)
                    .foregroundStyle(current == nil ? Color.secondary : CubbyTokens.foreground)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Matches")
                .accessibilityValue(
                    current.map(matchText) ?? (counts.isLoading ? "Counting" : "Count unavailable")
                )
                .accessibilityIdentifier("filter.matches")
                if let failure = counts.failure {
                    InlineLoadFailure(message: failure, isRetrying: counts.isLoading) { countAttempt += 1 }
                }
                if current?.known == 0, !draft.state.isEmpty {
                    let chips = EntityFilterDraft.chips(
                        in: descriptor, state: draft.state, recordName: names.name)
                    EntityFilterRecoveryRows(
                        descriptor: descriptor, chips: chips, recoveries: counts.recoveries
                    ) { draft.remove($0, in: descriptor) }
                    if chips.count > 1 {
                        Button("Clear all filters") { draft = EntityFilterDraft() }
                            .accessibilityIdentifier("filter.recover.all")
                    }
                }
            }
        }
    }

    private func matchText(_ total: EntityFilterCounts.Total) -> String {
        let known = EntityFilterRecoveryRows.countText(total.known, of: descriptor)
        return unresolved || total.unresolved > 0
            ? "\(known) · \(ValueFormat.count(total.unresolved)) unresolved" : known
    }

    /// The draft's active conditions, one wrapping row per "is" or "is not" side. The summary
    /// reads in full; the trailing Remove clears only that side, and its editor sits below.
    @ViewBuilder
    private var activeChips: some View {
        let chips = EntityFilterDraft.chips(
            in: descriptor, state: draft.state, recordName: names.name)
        if !chips.isEmpty {
            Section("Active") {
                ForEach(chips) { chip in
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        AttributeLabel(chip.label, icon: chip.icon)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button("Remove", systemImage: CubbyIcon.clear.systemName) {
                            draft.remove(chip, in: descriptor)
                        }
                        .labelStyle(.iconOnly)
                        .foregroundStyle(.secondary)
                        .buttonStyle(.borderless)
                        #if os(iOS)
                            .frame(
                                minWidth: CubbyTokens.touchTarget,
                                minHeight: CubbyTokens.touchTarget)
                        #endif
                        .contentShape(Rectangle())
                        .accessibilityLabel("Remove \(chip.label)")
                        .accessibilityIdentifier("filter.chip.\(chip.id)")
                    }
                }
            }
        }
    }

    /// The filters not yet shown. With nothing active the fields are listed directly, so the
    /// first condition is one tap away; afterwards they fold into one Add filter menu.
    @ViewBuilder
    private var addFilter: some View {
        let closed = EntityFilterDraft.sections(of: descriptor).filter { !opened.contains($0.columnId) }
        if !closed.isEmpty {
            if opened.isEmpty {
                Section("Filter by") {
                    ForEach(closed, id: \.columnId) { filter in
                        Button {
                            opened.insert(filter.columnId)
                        } label: {
                            AttributeLabel(
                                EntityFilterDraft.label(for: filter, in: descriptor),
                                icon: filter.icon)
                        }
                        .accessibilityIdentifier("filter.add.\(filter.columnId)")
                    }
                }
            } else {
                Section {
                    Menu {
                        ForEach(closed, id: \.columnId) { filter in
                            Button {
                                opened.insert(filter.columnId)
                            } label: {
                                Label(EntityFilterDraft.label(for: filter, in: descriptor), icon: filter.icon)
                            }
                            .accessibilityIdentifier("filter.add.\(filter.columnId)")
                        }
                    } label: {
                        Label("Add filter", icon: .add)
                    }
                    .labelStyle(.titleAndIcon)
                    .accessibilityIdentifier("filter.add")
                }
            }
        }
    }

    /// The ids the picker preselects: real records only, never a token.
    private func pickedIDs(_ filter: FilterDescriptor, side: EntityFilterDraft.Side) -> [String] {
        let tokens = Set(EntityFilterDraft.tokens(filter).map(\.value))
        return draft.values(filter, side: side).filter { !tokens.contains($0) }
    }

    private func side(_ filter: FilterDescriptor) -> EntityFilterDraft.Side {
        excluding.contains(filter.columnId) && filter.excludeParam != nil ? .exclude : .include
    }

    private func valueBinding(_ filter: FilterDescriptor) -> Binding<String> {
        Binding(get: { draft.value(filter) }, set: { draft.setValue($0, for: filter) })
    }

    @ViewBuilder
    private func control(for filter: FilterDescriptor) -> some View {
        switch filter.kind {
        case .text:
            TextField(filter.placeholder, text: valueBinding(filter))
                .textFieldStyle(.plain)
        case .multiselect:
            sideToggle(filter)
            if side(filter) == .include { valueModes(filter) }
            multiselectValues(filter, side: side(filter))
            subtreeToggle(filter)
            excludedSummary(filter)
        case .idMulti:
            sideToggle(filter)
            if side(filter) == .include { valueModes(filter) }
            idValues(filter, side: side(filter))
            subtreeToggle(filter)
            excludedSummary(filter)
        case .presence:
            threeState(filter, on: ("has", "Has"), off: ("none", "None"))
        case .boolean:
            threeState(filter, on: ("true", "Yes"), off: ("false", "No"))
        case .range:
            // A `range` bound to one parameter (product `price`) is its presence arm alone.
            if case .param = filter.wire {
                Picker(EntityFilterDraft.label(for: filter, in: descriptor), selection: valueBinding(filter))
                {
                    Text("Any").tag("")
                    ForEach(EntityFilterDraft.options(for: filter, in: descriptor)) { option in
                        Text(option.label).tag(option.value)
                    }
                }
                .labelsHidden()
            } else {
                rangeControl(filter)
            }
        }
    }

    /// is | is not above a filter that declares an exclude key. Any value, No value, and Match all
    /// belong to "is"; Include sub-… is shared.
    @ViewBuilder
    private func sideToggle(_ filter: FilterDescriptor) -> some View {
        if filter.excludeParam != nil {
            ChoiceStrip(
                "Condition",
                selection: Binding(
                    get: { side(filter) },
                    set: { side in
                        if side == .exclude {
                            excluding.insert(filter.columnId)
                        } else {
                            excluding.remove(filter.columnId)
                        }
                    }),
                options: [(EntityFilterDraft.Side.include, "is"), (.exclude, "is not")]
            )
            .accessibilityIdentifier("filter.\(filter.columnId).side")
        }
    }

    /// The "is not" side's summary while "is" is showing; removing it clears only the exclusions.
    @ViewBuilder
    private func excludedSummary(_ filter: FilterDescriptor) -> some View {
        if side(filter) == .include,
            let summary = EntityFilterDraft.excludedSummary(
                filter, in: descriptor, state: draft.state, recordName: names.name)
        {
            HStack {
                Text(summary).foregroundStyle(.secondary)
                Spacer()
                Button {
                    draft.clearExcluded(filter)
                } label: {
                    Image(.clear)
                        .foregroundStyle(.secondary)
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Remove \(summary)")
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .accessibilityIdentifier("filter.\(filter.columnId).excluded")
        }
    }

    /// The rows above a value filter's values: Match any | Match all on a multi-valued field,
    /// then Any value and No value on a nullable one. The grouped form's row separator below them
    /// is the divider from the values.
    @ViewBuilder
    private func valueModes(_ filter: FilterDescriptor) -> some View {
        if filter.matchParam != nil {
            ChoiceStrip(
                "Match",
                selection: Binding(
                    get: { draft.matchesAll(filter) }, set: { draft.setMatchesAll($0, for: filter) }),
                options: [(false, "Match any"), (true, "Match all")]
            )
            .accessibilityIdentifier("filter.\(filter.columnId).matchAll")
        }
        if filter.presenceParam != nil {
            checkRow(
                "Any value", selected: draft.presence(filter) == EntityFilterDraft.anyValue,
                identifier: "filter.\(filter.columnId).any"
            ) { draft.setAnyValue($0, for: filter) }
            checkRow(
                "No value", selected: draft.presence(filter) == EntityFilterDraft.noValue,
                identifier: "filter.\(filter.columnId).none"
            ) { draft.setNoValue($0, for: filter) }
        }
    }

    @ViewBuilder
    private func multiselectValues(_ filter: FilterDescriptor, side: EntityFilterDraft.Side) -> some View {
        let selected = Set(draft.values(filter, side: side))
        let pendingKey = "\(filter.columnId).\(side)"
        let options = EntityFilterDraft.options(for: filter, in: descriptor)
        let scope = EntityFilterCounts.ChoiceScope(filter, in: descriptor, draft: draft)
        // The server supplies these choices to the web filter bar (distinct column values);
        // native has no such read, so an option-less multiselect takes typed values.
        if options.isEmpty {
            ForEach(draft.values(filter, side: side), id: \.self) { value in
                HStack {
                    Text(value)
                    Spacer()
                    Button {
                        draft.set(value, false, for: filter, side: side)
                    } label: {
                        Image(.clear)
                            .foregroundStyle(.secondary)
                            .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Remove \(value)")
                }
                .frame(minHeight: CubbyTokens.touchTarget)
            }
            TextField(
                filter.placeholder,
                text: Binding(
                    get: { pendingTokens[pendingKey] ?? "" },
                    set: { pendingTokens[pendingKey] = $0 })
            )
            .onSubmit {
                let value = (pendingTokens[pendingKey] ?? "").trimmingCharacters(in: .whitespaces)
                guard !value.isEmpty, !selected.contains(value) else { return }
                draft.setValues(draft.values(filter, side: side) + [value], for: filter, side: side)
                pendingTokens[pendingKey] = nil
            }
        }
        ForEach(options) { option in
            checkRow(
                option.label, selected: selected.contains(option.value),
                count: counts.count(option.value, in: scope),
                identifier: "filter.\(filter.columnId).value.\(option.value)"
            ) {
                draft.set(option.value, $0, for: filter, side: side)
            }
        }
    }

    @ViewBuilder
    private func idValues(_ filter: FilterDescriptor, side: EntityFilterDraft.Side) -> some View {
        let ids = pickedIDs(filter, side: side)
        ForEach(EntityFilterDraft.tokens(filter), id: \.value) { token in
            Toggle(
                token.label,
                isOn: Binding(
                    get: { draft.selects(token.value, in: filter, side: side) },
                    set: { draft.set(token.value, $0, for: filter, side: side) })
            )
            .frame(minHeight: CubbyTokens.touchTarget)
            // `@me` → `filter.<column>.me`, `@household` → `filter.<column>.household`.
            .accessibilityIdentifier("filter.\(filter.columnId).\(token.value.trimmingPrefix("@"))")
        }
        Button {
            pickingSide = side
            picking = filter
        } label: {
            LabeledContent("Choose…") {
                if let target = filter.targetEntity, !ids.isEmpty {
                    VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                        // The sheet's `names` already reads every picked record for its chips.
                        ForEach(ids, id: \.self) {
                            RecordSelectionIdentity(
                                id: $0, descriptor: EntityCatalog[target], resolver: names)
                        }
                    }
                } else {
                    Text(side == .include ? "Any" : "None").foregroundStyle(.secondary)
                }
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(filter.targetEntity == nil)
    }

    /// Include sub-‹entity›: the toggle's own descriptor supplies its label.
    @ViewBuilder
    private func subtreeToggle(_ filter: FilterDescriptor) -> some View {
        if let param = filter.subtreeParam {
            let own = descriptor.filters.first { $0.wire.names == [param] }
            let target = filter.targetEntity.map { EntityCatalog[$0].plural.lowercased() } ?? "records"
            let label = own?.label ?? "Include sub-\(target)"
            Toggle(
                label,
                isOn: Binding(
                    get: { draft.includesSubtree(filter) }, set: { draft.setIncludesSubtree($0, for: filter) }
                )
            )
            .frame(minHeight: CubbyTokens.touchTarget)
            .accessibilityIdentifier("filter.\(filter.columnId).subtree")
        }
    }

    private func checkRow(
        _ label: String, selected: Bool, count: Int? = nil, identifier: String,
        toggle: @escaping (Bool) -> Void
    ) -> some View {
        Button {
            toggle(!selected)
        } label: {
            HStack {
                Text(label).foregroundStyle(CubbyTokens.foreground)
                Spacer()
                if let count {
                    Text(ValueFormat.count(count))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .accessibilityLabel(EntityFilterRecoveryRows.countText(count, of: descriptor))
                }
                // Always laid out, so the counts stay one column.
                Image(.check)
                    .foregroundStyle(CubbyTokens.interaction)
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }

    private func threeState(_ filter: FilterDescriptor, on: (String, String), off: (String, String))
        -> some View
    {
        ChoiceStrip(
            EntityFilterDraft.label(for: filter, in: descriptor), selection: valueBinding(filter),
            options: [("", "Any"), on, off])
    }

    @ViewBuilder
    private func rangeControl(_ filter: FilterDescriptor) -> some View {
        let from = rangeBinding(\.from, for: filter)
        let to = rangeBinding(\.to, for: filter)
        if case .range(_, _, .some) = filter.wire {
            ChoiceStrip(
                "Presence", selection: rangeBinding(\.presence, for: filter),
                options: [("", "Any"), ("has", "Has"), ("none", "None")], showsTitle: true)
        }
        if EntityFilterDraft.rangeIsDates(filter, in: descriptor) {
            dateBound("From", value: from.wrappedValue) { from.wrappedValue = $0 }
            dateBound("To", value: to.wrappedValue) { to.wrappedValue = $0 }
        } else {
            numberBound("Min", value: from)
            numberBound("Max", value: to)
        }
    }

    private func rangeBinding(
        _ keyPath: WritableKeyPath<EntityFilterDraft.Range, String>, for filter: FilterDescriptor
    ) -> Binding<String> {
        Binding(
            get: { draft.range(filter)[keyPath: keyPath] },
            set: { value in
                var range = draft.range(filter)
                range[keyPath: keyPath] = value
                draft.setRange(range, for: filter)
            })
    }

    private func numberBound(_ label: String, value: Binding<String>) -> some View {
        LabeledContent(label) {
            TextField("Any", text: value)
                .multilineTextAlignment(.trailing)
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
        }
    }

    /// How a date bound is set: not at all, a calendar day, or a day relative to today.
    private enum DateBoundMode: Hashable { case any, date, relative }

    /// A date bound is optional. A relative bound keeps its token (`@today-30d`), which the
    /// server resolves against the household's today, so an edited or saved filter stays
    /// current instead of freezing into the day it was set.
    @ViewBuilder
    private func dateBound(_ label: String, value: String, set: @escaping (String) -> Void) -> some View {
        let days = RelativeDate.offset(value)
        let mode: DateBoundMode = value.isEmpty ? .any : days == nil ? .date : .relative
        ChoiceStrip(
            label,
            selection: Binding(
                get: { mode },
                set: { next in
                    switch next {
                    case .any: set("")
                    case .date: set(PlainDate(.now).rawValue)
                    case .relative: set(RelativeDate.token(0))
                    }
                }),
            options: [(DateBoundMode.any, "Any"), (.date, "Date"), (.relative, "Relative")],
            showsTitle: true)
        switch mode {
        case .any:
            EmptyView()
        case .date:
            DatePicker(
                label,
                selection: Binding(
                    get: { PlainDate(rawValue: value).date() ?? .now },
                    set: { set(PlainDate($0).rawValue) }),
                displayedComponents: .date
            )
            .labelsHidden()
        case .relative:
            relativeBound(label, value: value, set: set)
        }
    }

    /// N days ago or ahead of the household's today, shown as "today − 30 days". The direction
    /// reads from the token itself (`@today+0d` is ahead at zero), so it survives a zero count.
    private func relativeBound(_ label: String, value: String, set: @escaping (String) -> Void)
        -> some View
    {
        let days = RelativeDate.offset(value) ?? 0
        let ahead = value.hasPrefix(RelativeDate.today + "+")
        return LabeledContent(RelativeDate.describe(days)) {
            HStack {
                TextField(
                    "Days",
                    value: Binding(
                        get: { abs(days) },
                        set: { set(RelativeDate.token(max($0, 0), ahead: ahead)) }),
                    format: .number
                )
                .multilineTextAlignment(.trailing)
                .frame(minWidth: relativeDaysWidth, maxWidth: relativeDaysWidth * 1.5)
                #if os(iOS)
                    .keyboardType(.numberPad)
                #endif
                Picker(
                    "\(label) direction",
                    selection: Binding(
                        get: { ahead },
                        set: { set(RelativeDate.token(abs(days), ahead: $0)) })
                ) {
                    Text("ago").tag(false)
                    Text("ahead").tag(true)
                }
                .labelsHidden()
                .fixedSize()
            }
        }
    }
}
