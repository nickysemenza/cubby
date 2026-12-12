import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

// MARK: - Value marks

/// Published values retain their stale wording; unsupported states remain visible.
package struct FieldValueStatus: View {
    package let raw: JSONValue
    /// `nil` summarizes every envelope the row carries.
    package var field: FieldDescriptor? = nil

    package init(raw: JSONValue, field: FieldDescriptor? = nil) {
        self.raw = raw
        self.field = field
    }

    package static func envelopes(in raw: JSONValue, field: FieldDescriptor? = nil) -> [FieldEnvelope] {
        if let field { return FieldEnvelope.of(raw, field: field).map { [$0] } ?? [] }
        return raw["fields"]?.objectValue?.values.compactMap(FieldEnvelope.init) ?? []
    }

    package static func isUpdating(in raw: JSONValue, field: FieldDescriptor? = nil) -> Bool {
        envelopes(in: raw, field: field).contains(where: \.isUpdating)
    }

    package var body: some View {
        let envelopes = Self.envelopes(in: raw, field: field)
        if envelopes.contains(where: \.isUpdating) {
            Text(FieldEnvelopePresentation.staleLabel)
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        let unsupported = envelopes.flatMap(\.unsupportedKinds)
        if !unsupported.isEmpty {
            Image(systemName: "questionmark.diamond")
                .font(.caption)
                .foregroundStyle(CubbyTokens.warning)
                .help("Unsupported field state: \(unsupported.joined(separator: ", "))")
                .accessibilityLabel("Unsupported field state: \(unsupported.joined(separator: ", "))")
        }
    }
}

/// Where the shown value came from, per the result's own provenance: the inherited/default source
/// as a link when the server names one.
package struct FieldProvenanceCaption: View {
    let raw: JSONValue
    let field: FieldDescriptor

    package init(raw: JSONValue, field: FieldDescriptor) {
        self.raw = raw
        self.field = field
    }

    package var body: some View {
        if let envelope = FieldEnvelope.of(raw, field: field) {
            switch envelope.decision?.provenance {
            case .inherited(let source)?:
                sourceLine("Inherited from", source: source)
            case .default(let source)?:
                if let source {
                    sourceLine("Default from", source: source)
                } else {
                    Text("Default").font(.caption).foregroundStyle(.secondary)
                }
            default:
                EmptyView()
            }
        }
    }

    private func sourceLine(_ prefix: String, source: FieldEnvelope.Source) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 3) {
            Text(prefix).foregroundStyle(.secondary)
            if let entity = source.entity {
                // Never the raw code: an unnamed source reads as "Linked product". The caption sits
                // in rows that own a context menu, so it adds none of its own.
                RecordReferenceLink(
                    ref: RecordReference(entity: entity, id: source.entityID, title: source.name),
                    hasMenu: false)
            } else {
                Text(source.name ?? "another record").foregroundStyle(.secondary)
            }
        }
        .font(.caption)
    }
}

// MARK: - Presenter

extension EnvironmentValues {
    @Entry package var fieldExplanationListFilters = EntityFilterState()
}

/// One row menu owns Explain and the assignment actions; a parent menu masks a nested label's
/// context menu on iOS. Explain opens the one Why this value surface.
package struct FieldExplanationPresenter: ViewModifier {
    let field: FieldDescriptor
    let subject: EntityRef
    var surface = "detail"
    var menuActions: AnyView? = nil
    /// The editor already owns staging; its explanation is read-only.
    var allowsActions = true
    @Environment(\.fieldExplanationListFilters) private var listFilters
    @State private var showingExplanation = false

    /// Only an unambiguous declared list scope can explain a contextual value.
    private var explanationScope: EntityRef? {
        guard surface == "list", let bindings = field.explanation?.scopeFilters else { return nil }
        let candidates = bindings.flatMap { entity, filter -> [EntityRef] in
            guard let key = EntityKey(rawValue: entity) else { return [] }
            return (listFilters[filter] ?? []).map { EntityRef(entity: key, id: $0) }
        }
        return candidates.count == 1 ? candidates.first : nil
    }

    package init(
        field: FieldDescriptor, subject: EntityRef, surface: String = "detail", menuActions: AnyView? = nil,
        allowsActions: Bool = true
    ) {
        self.field = field
        self.subject = subject
        self.surface = surface
        self.menuActions = menuActions
        self.allowsActions = allowsActions
    }

    package func body(content: Content) -> some View {
        content
            .accessibilityAction(named: Text("Explain")) { presentExplanation() }
            .contextMenu {
                if field.explanation != nil {
                    #if os(macOS)
                        Button("Explain “\(field.label)”") { presentExplanation() }
                    #else
                        Button("Explain") { presentExplanation() }
                    #endif
                }
                menuActions
            }
            .onChange(of: subject) { _, _ in showingExplanation = false }
            .onChange(of: explanationScope) { _, _ in showingExplanation = false }
            .popover(isPresented: $showingExplanation) {
                NavigationStack {
                    WhyThisValueView(
                        field: field, subject: subject, surface: surface,
                        scope: explanationScope, allowsActions: allowsActions
                    ) {
                        showingExplanation = false
                    }
                    .id(subject.stableKey + field.key + (explanationScope?.stableKey ?? ""))
                    .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
                }
            }
    }

    private func presentExplanation() {
        guard field.explanation != nil else { return }
        showingExplanation = true
    }
}

// MARK: - Why this value

/// The unified explanation (web `WhyValueContents`): the effective result, the record's own
/// choice and the actions its current controls allow, the source stack, interpretation, quality
/// checks and technical details. Actions open the ordinary editor with the declared patch
/// staged; Save remains the only write, and the editor re-reads the record first.
package struct WhyThisValueView: View {
    let field: FieldDescriptor
    let subject: EntityRef
    var surface = "detail"
    var scope: EntityRef? = nil
    var allowsActions = true
    let onClose: () -> Void

    @Environment(AppModel.self) private var appModel
    private enum CheckFilter: String, CaseIterable {
        case all = "All"
        case missing = "Missing"
        case passed = "Passed"
        case exempt = "Exempt"
    }

    @State private var checkFilter = CheckFilter.all
    @State private var resolved: FieldExplanationOutput?
    @State private var resolvedRaw: JSONValue?
    @State private var authorityPending = false
    @State private var authorityNotice: String?
    @State private var authorityError: ErrorDiagnostic?
    @State private var loadError: ErrorDiagnostic?
    @State private var editor: EditorRequest?

    private struct EditorRequest: Identifiable, Hashable {
        let action: ResolutionActionRequest?
        var id: String { action?.id ?? "set" }
    }

    private var notAssessed: Bool { field.key == "dataQuality" && field.readKey == nil }

    package init(
        field: FieldDescriptor, subject: EntityRef, surface: String = "detail", scope: EntityRef? = nil,
        allowsActions: Bool = true, onClose: @escaping () -> Void
    ) {
        self.field = field
        self.subject = subject
        self.surface = surface
        self.scope = scope
        self.allowsActions = allowsActions
        self.onClose = onClose
    }

    package var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                header
                if notAssessed {
                    notAssessedContent
                } else if let resolved {
                    content(resolved)
                } else if let loadError {
                    InlineLoadFailure(diagnostic: loadError) { await load() }
                } else {
                    ProgressView().controlSize(.small)
                        .accessibilityLabel("Loading explanation")
                }
            }
            .padding(CubbyTokens.Space.md)
            .frame(idealWidth: 340, alignment: .leading)
        }
        #if os(macOS)
            .frame(
                minWidth: 360, idealWidth: 480, maxWidth: 560, minHeight: 320, idealHeight: 620,
                maxHeight: 760
            )
            .accessibilityElement(children: .contain)
        #endif
        .accessibilityIdentifier("field.explanation.popover")
        .presentationCompactAdaptation(.sheet)
        .restorePresentationColorScheme()
        .task(id: subject.stableKey + field.key) {
            authorityNotice = nil
            authorityError = nil
            await load()
        }
        .sheet(item: $editor) { request in
            EntityEditorSheet(
                key: subject.entity, mode: .update(id: subject.id), resolutionAction: request.action,
                onSaved: { _ in
                    appModel.recordEntityMutation(keys: [subject.entity])
                    reload()
                })
        }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline) {
            Text("Why this value · \(resolved?.label ?? field.label)").font(.headline)
                .fixedSize(horizontal: false, vertical: true)
            Spacer()
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.cancelAction)
            .accessibilityLabel("Close field explanation")
            .accessibilityIdentifier("field.explanation.close")
        }
    }

    /// Hands a suggested field over through `fieldAuthority.apply`: Keep or "Wrong, clear it" on
    /// Cubby's value, Let Cubby decide on a person's (web `FieldOriginLine`).
    @ViewBuilder
    private func authorityActions(_ origin: FieldOrigin) -> some View {
        let actions = Self.authorityActions(origin)
        if allowsActions, !actions.isEmpty, authorityNotice == nil {
            HStack(spacing: CubbyTokens.Space.sm) {
                ForEach(actions, id: \.self) { action in
                    Button(Self.authorityLabel(action)) {
                        Task { await applyAuthority(action) }
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .disabled(authorityPending)
                    .accessibilityIdentifier("field.explanation.authority.\(action.rawValue)")
                }
            }
        }
        if let authorityNotice {
            Text(authorityNotice).font(.caption).foregroundStyle(.secondary)
        }
        if let authorityError {
            DiagnosticMessage(diagnostic: authorityError)
        }
    }

    enum AuthorityAction: String, Hashable {
        case keep, clear, release
    }

    /// The actions a field's origin offers, mirroring web `FieldOriginLine`.
    static func authorityActions(_ origin: FieldOrigin) -> [AuthorityAction] {
        switch origin.holder {
        case .cubby:
            // A handed-back value is the member's: Keep takes it back, there is nothing to clear.
            return origin.released ? [.keep] : [.keep, .clear]
        case .person:
            return origin.apply == .auto && !origin.fillOnly ? [.release] : []
        case .open, .unrecognized:
            return []
        }
    }

    static func authorityLabel(_ action: AuthorityAction) -> String {
        switch action {
        case .keep: "Keep"
        case .clear: FieldEnvelopePresentation.vetoLabel
        case .release: FieldEnvelopePresentation.resetLabel
        }
    }

    static func authorityNotice(_ action: AuthorityAction) -> String {
        switch action {
        case .keep: "Kept."
        case .clear: "Cleared. Cubby will try again."
        case .release: "Cubby decides this now. Your value stays until it finds a better one."
        }
    }

    private func applyAuthority(_ action: AuthorityAction) async {
        authorityPending = true
        authorityError = nil
        defer { authorityPending = false }
        do {
            _ = try await appModel.client.applyFieldAuthority(
                .init(
                    entity: .init(rawValue: subject.entity.rawValue), id: subject.id, field: field.key,
                    action: .init(rawValue: action.rawValue)))
            authorityNotice = Self.authorityNotice(action)
            appModel.recordEntityMutation(keys: [subject.entity])
            reload()
        } catch  where error.isCancellation {
        } catch {
            authorityError = appModel.handleInlineError(error, context: "fieldAuthority.apply")
        }
    }

    // MARK: Content

    /// One line naming who set a suggested field's value, or Cubby's guess for an empty one.
    static func originLine(_ origin: FieldOrigin) -> String? {
        let when = origin.at.map { " · \($0.formatted(.dateTime.day().month(.abbreviated)))" } ?? ""
        if origin.released { return "You let Cubby decide\(when)" }
        switch origin.holder {
        case .cubby:
            let sure = origin.confidence.map { " · \(Int(($0 * 100).rounded()))% sure" } ?? ""
            return "Set by Cubby\(when)\(sure)"
        case .person:
            if let kept = origin.keptAt {
                return "Set by Cubby · kept by you \(kept.formatted(.dateTime.day().month(.abbreviated)))"
            }
            switch origin.writer?.kind {
            case .agent?: return "Set by an agent\(when)"
            case .import?: return "Set by an import\(when)"
            case .member?: return "Set by \(origin.writer?.name ?? "you")\(when)"
            default: return "Set here"
            }
        case .open:
            guard let guess = origin.guess else { return "Not set." }
            let sure = Int((guess.confidence * 100).rounded())
            return "Not set. Cubby's guess is \(sure)% sure; it saves on its own at 85%."
        case .unrecognized:
            return nil
        }
    }

    @ViewBuilder
    private func content(_ explanation: FieldExplanationOutput, showsChoice: Bool = true) -> some View {
        let envelope = (try? JSONValue(encoding: explanation.envelope)).flatMap(FieldEnvelope.init)
        if showsChoice, let envelope {
            explainedResult(envelope, origin: explanation.origin)
            choice(envelope)
            if case .cached = envelope.result {
                Text(
                    "Sources below describe current inputs. The cached result keeps its recorded provenance until it is recalculated."
                )
                .font(.caption).foregroundStyle(.secondary)
            }
        } else if showsChoice {
            Text("Unsupported field state").font(.headline).foregroundStyle(CubbyTokens.warning)
            ExplanationEvidenceValue(value: (try? JSONValue(encoding: explanation.envelope)) ?? .null)
        }
        if let interpretation = explanation.interpretation {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if !hasEvidence(explanation) {
                    Text(interpretation.result).font(.callout.weight(.semibold))
                }
                Text(interpretation.summary).font(.callout)
                if explanation.qualityBreakdown == nil {
                    ForEach(interpretation.caveats, id: \.self) { caveat in
                        Text(caveat).font(.caption).foregroundStyle(.secondary)
                    }
                    ForEach(interpretation.nextSteps, id: \.self) { step in
                        Text(step).font(.caption)
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        if case .value(.some(let evidence)) = explanation.resolutionEvidence {
            Divider()
            sectionLabel("Current source evidence")
            coverage(evidence.coverage, noun: "evaluation rows")
            coverage(evidence.branches, noun: "inventory entries")
            chain(evidence.chain, steps: evidence.steps)
                .accessibilityIdentifier("field.explanation.chain")
            inputs(evidence.steps)
            if let contributors = evidence.contributors, !contributors.isEmpty {
                if !evidence.chain.rows.isEmpty || !evidence.chain.empty.isEmpty {
                    sectionLabel("Contributing records")
                }
                ForEach(Array(contributors.prefix(6).enumerated()), id: \.offset) { _, contributor in
                    contributorView(
                        contributor.chain, steps: contributor.steps, coverage: contributor.coverage)
                }
                if contributors.count > 6 {
                    DisclosureGroup("Show \(contributors.count - 6) more contributors") {
                        ForEach(Array(contributors.dropFirst(6).enumerated()), id: \.offset) {
                            _, contributor in
                            contributorView(
                                contributor.chain, steps: contributor.steps, coverage: contributor.coverage)
                        }
                    }
                }
            }
        }
        if !explanation.sources.isEmpty {
            Divider()
            sectionLabel("Sources")
            let levels = SourceStack.levels(sources: explanation.sources, envelope: envelope)
            SourceStackView(label: "Value sources", levels: Array(levels.prefix(6))) { level in
                sourceContent(explanation.sources[level.index])
            }
            if levels.count > 6 {
                DisclosureGroup("Show \(levels.count - 6) more sources") {
                    SourceStackView(label: "More value sources", levels: Array(levels.dropFirst(6))) {
                        level in
                        sourceContent(explanation.sources[level.index])
                    }
                }
            }
        }
        if let imageChain = explanation.imageChain {
            Divider()
            sectionLabel("Display image sources")
            DisplayImageChainStack(chain: imageChain, subject: subject)
        }
        if let breakdown = explanation.qualityBreakdown {
            qualityBreakdown(breakdown)
        }
        if explanation.truncated {
            Text("Evidence is bounded; the displayed sources are not an exhaustive list.")
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        ForEach(Array(explanation.actions.enumerated()), id: \.offset) { _, action in
            if action.kind == "edit_source" {
                NavigationLink(
                    action.label,
                    value: Route.entityDetail(action.target.entityKind, id: action.target.entityId))
            }
        }
        technicalDetails(explanation, envelope: envelope)
        if let envelope { freshness(envelope) }
    }

    @ViewBuilder
    private func explainedResult(_ envelope: FieldEnvelope, origin: FieldOrigin?) -> some View {
        effectiveResult(envelope)
        if let origin, let line = Self.originLine(origin) {
            Text(line).font(.caption).foregroundStyle(.secondary)
                .accessibilityIdentifier("field.explanation.origin")
        }
        if let origin { authorityActions(origin) }
    }

    private func effectiveResult(_ envelope: FieldEnvelope) -> some View {
        let state = envelope.state(field: field)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            sectionLabel("Effective result")
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                resultText(envelope.result)
                    .font(.cubbyData.weight(.semibold))
                    .accessibilityIdentifier("field.explanation.effective-value")
                Spacer(minLength: CubbyTokens.Space.sm)
                Label(state.label, systemImage: state.systemImage)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(
                        state.tone == .redundant || state.tone == .unsupported
                            ? CubbyTokens.warning : CubbyTokens.graphiteSecondary
                    )
                    .accessibilityIdentifier("field.explanation.state")
            }
            if !envelope.unsupportedKinds.isEmpty {
                Text("Unsupported field state: \(envelope.unsupportedKinds.joined(separator: ", "))")
                    .font(.caption).foregroundStyle(CubbyTokens.warning)
            }
        }
    }

    /// The record's own choice (S), kept apart from the effective result (V), and the actions
    /// the current controls allow.
    @ViewBuilder
    private func choice(_ envelope: FieldEnvelope) -> some View {
        let actions =
            allowsActions && subject.entity.nativeActions.contains(.update)
            ? envelope.actions(field: field) : []
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            sectionLabel("Your choice")
            Text(assignmentText(envelope)).font(.callout)
                .accessibilityIdentifier("field.explanation.assignment")
            switch envelope.controls {
            case .readonly(let reason):
                Text(readonlyText(reason)).font(.caption).foregroundStyle(.secondary)
            case .unsupported(let kind):
                Text("Unsupported controls: \(kind)").font(.caption).foregroundStyle(CubbyTokens.warning)
            case .editable:
                if envelope.resetIsAvailable { resetPreview(envelope) }
            }
            if allowsActions, subject.entity.nativeActions.contains(.update), envelope.currentIsUnderstood,
                case .editable = envelope.controls
            {
                HStack(spacing: CubbyTokens.Space.md) {
                    Button("Set value…") { editor = EditorRequest(action: nil) }
                        .accessibilityIdentifier("field.explanation.action.set")
                    ForEach(actions) { action in
                        Button(action.label) {
                            editor = EditorRequest(
                                action: ResolutionActionRequest(field: field.key, kind: action.kind))
                        }
                        .accessibilityIdentifier("field.explanation.action.\(action.kind.rawValue)")
                    }
                }
                .buttonStyle(.borderless)
                .font(.callout)
                .frame(minHeight: CubbyTokens.touchTarget)
            }
        }
    }

    /// Let Cubby decide shows only the server's ready preview; otherwise the value is still updating.
    /// The removed override's value is never presented as the inherited fallback.
    private func resetPreview(_ envelope: FieldEnvelope) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            Text("With inherited values:").foregroundStyle(.secondary)
            Group {
                if let preview = envelope.resetPreview {
                    resultText(preview)
                } else if case .editable(_, _, .available(.unsupported(let kind))) = envelope.controls {
                    Text("Unsupported preview: \(kind)").foregroundStyle(CubbyTokens.warning)
                } else {
                    Text(FieldEnvelope.missingLabel).foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("field.explanation.fallback-value")
        }
        .font(.caption)
    }

    private func assignmentText(_ envelope: FieldEnvelope) -> String {
        switch envelope.assignment {
        case nil: return "Nothing stored on this record"
        case .inherit?: return "Follow the source"
        case .explicitNone?: return FieldEnvelope.noneLabel(field: field)
        case .value(let value, let ownership)?:
            let text = valueText(value) ?? "Set here"
            switch ownership {
            case .record: return text
            case .unsupported(let kind): return "\(text) · Unsupported ownership: \(kind)"
            }
        case .unsupported(let kind)?: return "Unsupported choice: \(kind)"
        }
    }

    private func readonlyText(_ reason: FieldEnvelope.ReadonlyReason) -> String {
        switch reason {
        case .computed: "Calculated from other records; not set directly."
        case .allocated: "Allocated across contributing records; not set directly."
        case .notAllowed: "Not applicable to this record."
        case .unsupported(let kind): "Unsupported controls: \(kind)"
        }
    }

    @ViewBuilder
    private func resultText(_ result: FieldEnvelope.Result) -> some View {
        if let value = result.value {
            if let text = valueText(value) {
                Text(text).textSelection(.enabled)
            } else {
                ExplanationEvidenceValue(value: value)
            }
        } else {
            Text(FieldEnvelope.label(for: result, field: field))
                .foregroundStyle(.secondary)
        }
    }

    private func valueText(_ value: JSONValue) -> String? {
        if let reference = field.reference, let id = value.stringValue {
            return resolvedSourceName(id) ?? appModel.referenceTitles.name(for: reference.entity, id: id)
                ?? EntityCatalog[reference.entity].linkedRecordLabel
        }
        // Explanation values are field-root values; restore that root so the declaration's
        // display projection applies just as it does in the ordinary detail row.
        if let text = EntityFieldValue.text(
            in: .object([field.key: value]), field: field, surface: surface)
            ?? EntityFieldValue.text(value, field: field)
        {
            return text
        }
        switch value {
        case .bool(let flag): return flag ? "Yes" : "No"
        case .number(let number): return ValueFormat.number(number)
        case .string(let string): return string
        default: return nil
        }
    }

    /// A reference id's name only when the explanation names that same record.
    private func resolvedSourceName(_ id: String) -> String? {
        guard let resolved else { return nil }
        for source in resolved.sources where source.entity?.entityId == id {
            if let name = (try? JSONValue(encoding: source.value))?["name"]?.stringValue { return name }
            return source.label
        }
        return nil
    }

    private func hasEvidence(_ explanation: FieldExplanationOutput) -> Bool {
        if case .value(.some) = explanation.resolutionEvidence { return true }
        return false
    }

    // MARK: Sources

    @ViewBuilder
    private func sourceContent(_ source: FieldExplanationSource) -> some View {
        let value = try? JSONValue(encoding: source.value)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let reference = source.entity {
                ForEach(source.fields ?? [], id: \.self) { key in
                    if let sourceField = EntityCatalog[reference.entityKind].field(key) {
                        FieldExplanationLabel(
                            field: sourceField,
                            subject: EntityRef(entity: reference.entityKind, id: reference.entityId)
                        )
                        .font(.caption)
                    }
                }
            }
            if let value, value != .null || source.entity == nil {
                ExplanationEvidenceValue(value: sourceFacts(value, reference: source.entity?.entityId))
                    .font(.caption)
            }
        }
    }

    private func sourceFacts(_ value: JSONValue, reference: String?) -> JSONValue {
        guard let reference, let facts = value.objectValue else { return value }
        return .object(facts.filter { $0.key != "name" && $0.value.stringValue != reference })
    }

    @ViewBuilder
    private func chain(_ block: ReportRecordsBlock, steps: [FieldDecisionStep]?) -> some View {
        if block.rows.isEmpty {
            RecordsBlockView(records: ReportPresentation.records(untitled(block)), host: nil)
        } else {
            SourceStackView(
                label: block.title ?? "Resolution order",
                levels: SourceStack.levels(chain: block, steps: steps),
                showsTitles: false
            ) { level in
                RecordsBlockView(
                    records: ReportPresentation.records(untitled(block, row: level.index)), host: nil)
            }
        }
        if let footer = block.footer {
            Text(footer).font(.caption).foregroundStyle(.secondary)
        }
    }

    /// The report row owns its linked title; the chain owns the block footer.
    private func untitled(_ block: ReportRecordsBlock, row: Int? = nil) -> ReportRecordsBlock {
        var result = block
        result.title = nil
        result.footer = nil
        if let row { result.rows = [block.rows[row]] }
        return result
    }

    @ViewBuilder
    private func inputs(_ steps: [FieldDecisionStep]?) -> some View {
        if let steps, steps.contains(where: { !$0.observed.isEmpty }) {
            DisclosureGroup("Inputs and source settings") {
                ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(step.source).font(.caption.weight(.semibold))
                        ForEach(Array(step.observed.enumerated()), id: \.offset) { _, observation in
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: CubbyTokens.Space.xs) {
                                    Text(observation.label).font(.caption).foregroundStyle(.secondary)
                                    if let reference = observation.entity {
                                        RecordReferenceLink(
                                            ref: RecordReference(
                                                entity: reference.entityKind, id: reference.entityId)
                                        )
                                        .font(.caption)
                                    }
                                }
                                sourceContent(observation)
                            }
                        }
                        coverage(step.coverage, noun: "inputs")
                    }
                }
            }
        }
    }

    private func contributorView(
        _ block: ReportRecordsBlock, steps: [FieldDecisionStep]?, coverage evidence: FieldEvidenceCoverage?
    ) -> some View {
        DisclosureGroup {
            chain(block, steps: steps)
            coverage(evidence, noun: "evaluation rows")
            inputs(steps)
        } label: {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(block.title ?? "Contributor").font(.callout.weight(.medium))
                if let trailing = block.rows.first?.trailing {
                    Text(trailing).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    @ViewBuilder
    private func coverage(_ coverage: FieldEvidenceCoverage?, noun: String) -> some View {
        if let coverage, coverage.omitted > 0 {
            Text("Showing \(coverage.shown) of \(coverage.total) \(noun).")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    // MARK: Quality, details, freshness

    @ViewBuilder
    private func qualityBreakdown(_ breakdown: QualityBreakdown) -> some View {
        Divider()
        sectionLabel("Quality checks")
        if let score = breakdown.score {
            Text(
                "\(score)/100 · \(breakdown.passed) of \(breakdown.passed + breakdown.missing) · \(breakdown.exempt) exempt"
            )
            .font(.headline.monospacedDigit())
        } else if breakdown.exempt > 0 {
            Text("All exempt · \(breakdown.exempt)").font(.headline)
        } else {
            Text("Not assessed").font(.headline)
        }
        Text(breakdown.summary).font(.callout.monospacedDigit())
        Picker("Filter checks", selection: $checkFilter) {
            ForEach(CheckFilter.allCases, id: \.self) { filter in
                Text(filter.rawValue).tag(filter)
            }
        }
        .pickerStyle(.segmented)
        let visible = breakdown.checks.filter { check in
            if check.weight == 0 { return true }
            switch checkFilter {
            case .all: return true
            case .missing: return check.state == .gap
            case .passed: return check.state == .satisfied
            case .exempt: return check.state == .excepted
            }
        }
        if visible.isEmpty { Text("No checks in this view.").foregroundStyle(.secondary) }
        ForEach(visible, id: \.check) { check in
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(check.label).font(.callout.weight(.semibold))
                Text("\(check.stateLabel) · \(check.weightLabel)")
                    .font(.caption).foregroundStyle(.secondary)
                if check.state == .gap { Text(check.description).font(.callout) }
                DataExceptionControl(
                    draft: .init(entityID: subject.id, check: DataCheck(rawValue: check.check)),
                    isGap: check.state == .gap,
                    options: check.exceptionReasons.map { .init(reason: $0.reason, label: $0.label) },
                    recorded: check.exception.map { ($0.reason, $0.note, $0.state == .stale) },
                    onChanged: reload
                )
                Text("\(check.facet) · \(check.check)").font(.caption.monospaced())
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func technicalDetails(_ explanation: FieldExplanationOutput, envelope: FieldEnvelope?)
        -> some View
    {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(explanation.rule.description).font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Rule: \(explanation.rule.id) · r\(explanation.rule.revision)")
                    .font(.caption.monospaced()).textSelection(.enabled)
                if let code = envelope?.effectiveValue?.stringValue,
                    code != explanation.interpretation?.result
                {
                    Text("Result code: \(code)").font(.caption.monospaced()).textSelection(.enabled)
                }
                HStack(spacing: CubbyTokens.Space.xs) {
                    Text("Evaluated:")
                    DateDisplay(date: explanation.evaluatedAt)
                }
                .font(.caption).foregroundStyle(.secondary)
                if explanation.qualityBreakdown != nil {
                    ForEach(explanation.interpretation?.caveats ?? [], id: \.self) { caveat in
                        Text(caveat).font(.caption).foregroundStyle(.secondary)
                    }
                }
                DisclosureGroup("Raw evidence and check identifiers") {
                    RawRecordDisclosure(raw: resolvedRaw ?? .null)
                }
                .font(.caption)
            }
        } label: {
            sectionLabel("Technical details")
        }
    }

    /// The result's own age: a cached
    /// result's recorded provenance is never restated as a current observation.
    private func freshness(_ envelope: FieldEnvelope) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            switch envelope.result {
            case .cached(_, let computedAt, let freshness):
                HStack(spacing: CubbyTokens.Space.xs) {
                    switch freshness {
                    case .fresh: Text("Cached result ·")
                    case .stale: Text(FieldEnvelopePresentation.staleLabel)
                    case .unsupported(let kind): Text("Cached result (unsupported freshness: \(kind)) ·")
                    }
                    DateDisplay(computedAt)
                }
            case .live:
                Text("Live result")
            default:
                EmptyView()
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("field.explanation.derived")
    }

    @ViewBuilder
    private var notAssessedContent: some View {
        sectionLabel("What this means")
        Text("Not assessed").font(.headline)
        Text(
            "No quality checks are defined for this entity. Review its fields and supporting records directly."
        )
        if EntityCatalog.descriptor(forShortcode: subject.id)?.key == subject.entity {
            NavigationLink("Open record", value: Route.entityDetail(subject.entity, id: subject.id))
        }
        Divider()
        sectionLabel("Technical details")
        if let rule = field.explanation {
            Text("Rule: \(rule.ruleId) · r\(rule.version)").font(.caption.monospaced())
        }
        Text("Evaluation: not performed; no checks are defined.").font(.caption)
        Text(
            "There is no score, calculation, or check evaluation for this entity. Not assessed is not a score of zero or a guarantee of completeness."
        )
        .font(.callout)
    }

    private func sectionLabel(_ text: String) -> some View {
        Text(text.uppercased()).font(.caption2.weight(.semibold)).tracking(0.6)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .accessibilityAddTraits(.isHeader)
    }

    // MARK: Loading

    private func reload() {
        resolved = nil
        resolvedRaw = nil
        Task { await load() }
    }

    private func load() async {
        guard !notAssessed, resolved == nil else { return }
        loadError = nil
        do {
            let result = try await appModel.client.fieldExplanationWithRaw(
                subject: subject, field: field.key, surface: surface, scope: scope)
            try Task.checkCancellation()
            resolved = result.explanation
            resolvedRaw = result.raw
        } catch  where error.isCancellation {
        } catch {
            guard !Task.isCancelled else { return }
            loadError = appModel.handleInlineError(error, context: "detail.fieldExplanation")
        }
    }
}

/// Quality exceptions use the existing server commands; failed saves retain the person's draft.
private struct DataExceptionControl: View {
    struct Draft {
        let entityID: String
        let check: DataCheck
    }

    struct Option {
        let reason: DataExceptionReason
        let label: String
    }

    let draft: Draft
    let isGap: Bool
    let options: [Option]
    let recorded: (DataExceptionReason, String, Bool)?
    let onChanged: () -> Void
    @Environment(AppModel.self) private var appModel
    @State private var editing = false
    @State private var reason: DataExceptionReason?
    @State private var note = ""
    @State private var saving = false
    @State private var saveError: ErrorDiagnostic?

    private var knownCheck: Bool { DataCheck.allCases.contains(draft.check) }
    private var permittedOptions: [Option] {
        options.filter { DataExceptionReason.allCases.contains($0.reason) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let recorded {
                Text(recorded.2 ? "Exception needs review" : "Recorded exception")
                    .font(.caption.weight(.medium))
                Text("\(recorded.0.rawValue): \(recorded.1)").font(.caption)
            }
            if editing {
                Picker("Exception reason", selection: $reason) {
                    Text("Choose a reason").tag(DataExceptionReason?.none)
                    ForEach(permittedOptions, id: \.reason) { option in
                        Text(option.label).tag(Optional(option.reason))
                    }
                }
                TextField("Exception note", text: $note, axis: .vertical)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityLabel("Exception note")
                HStack {
                    Button("Save exception") { Task { await save() } }
                        .disabled(
                            saving || reason == nil
                                || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Button("Cancel") { editing = false }
                        .disabled(saving)
                }
            } else if knownCheck && (isGap || recorded != nil) && !permittedOptions.isEmpty {
                Button(recorded == nil ? "Record exception" : "Edit exception") {
                    reason = recorded.flatMap { value in
                        permittedOptions.contains(where: { $0.reason == value.0 }) ? value.0 : nil
                    }
                    note = recorded?.1 ?? ""
                    saveError = nil
                    editing = true
                }
            }
            if knownCheck && recorded != nil {
                Button("Clear exception") { Task { await clear() } }.disabled(saving)
            }
            if let saveError {
                ActionFailureNotice(title: "Couldn’t update exception", diagnostic: saveError)
            }
            if saving { ProgressView().controlSize(.small).accessibilityLabel("Saving exception") }
        }
        .buttonStyle(.borderless)
    }

    private func save() async {
        guard knownCheck, let reason, permittedOptions.contains(where: { $0.reason == reason }) else {
            return
        }
        saving = true
        saveError = nil
        defer { saving = false }
        do {
            _ = try await appModel.client.setDataException(
                .init(entityId: draft.entityID, check: draft.check, reason: reason, note: note))
            editing = false
            onChanged()
        } catch  where error.isCancellation {
        } catch {
            saveError = appModel.handleInlineError(error, context: "detail.saveException")
        }
    }

    private func clear() async {
        guard knownCheck else { return }
        saving = true
        saveError = nil
        defer { saving = false }
        do {
            _ = try await appModel.client.clearDataException(
                .init(entityId: draft.entityID, check: draft.check))
            editing = false
            onChanged()
        } catch  where error.isCancellation {
        } catch {
            saveError = appModel.handleInlineError(error, context: "detail.clearException")
        }
    }
}

// MARK: - Display image chain

/// A display image's precedence chain, through the shared source stack; tiles open the lightbox.
struct DisplayImageChainStack: View {
    let chain: ImageChainExplanation
    var subject: EntityRef? = nil

    var body: some View {
        if chain.levels.isEmpty {
            Text("No display images").font(.caption).foregroundStyle(.secondary)
        } else {
            SourceStackView(label: "Display image chain", levels: SourceStack.levels(imageChain: chain)) {
                level in
                let rawLevel = chain.levels[level.index]
                let images = rawLevel.images
                SourceStackImageStrip(
                    label: level.title,
                    images: images.map { item in
                        let original = item.representations.flatMap { URL(string: $0.original) }
                        let transparent = item.representations?.transparent.flatMap(URL.init(string:))
                        let owner: EntityRef? =
                            if case .value(let ref) = item.owner { ref } else { rawLevel.source }
                        let ownerLabel: String? =
                            if case .value(let label) = item.ownerLabel { label } else { nil }
                        let observedAt: String? =
                            if case .value(let date) = item.observedAt { date } else { nil }
                        let deviceLabel: String? =
                            if case .value(let device) = item.captureDeviceLabel { device } else { nil }
                        let displayURL = DisplayMediaRepresentation.url(
                            original: original,
                            transparent: transparent,
                            preferred: URL(string: item.url),
                            surface: .strip,
                            entityKind: subject?.entity)
                        return .init(
                            id: item.id,
                            url: displayURL,
                            originalURL: original ?? URL(string: item.url),
                            transparentURL: transparent,
                            chosen: item.chosen,
                            isBorrowed: item.isOwn == false || rawLevel.sourceClass != .own,
                            ownerEntity: owner?.entity,
                            ownerID: owner?.id,
                            ownerLabel: ownerLabel,
                            observedAt: observedAt,
                            captureDeviceLabel: deviceLabel)
                    },
                    subject: subject)
            }
        }
    }
}

/// Why this image: loads the record's display-image chain when opened.
package struct DisplayImageChainView: View {
    let subject: EntityRef
    let onClose: () -> Void
    @Environment(AppModel.self) private var appModel
    @State private var chain: ImageChainExplanation?
    @State private var loadError: ErrorDiagnostic?

    package init(subject: EntityRef, onClose: @escaping () -> Void) {
        self.subject = subject
        self.onClose = onClose
    }

    package var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HStack {
                    Text("Display image sources").font(.headline)
                    Spacer()
                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .frame(
                                minWidth: CubbyTokens.touchTarget,
                                minHeight: CubbyTokens.touchTarget
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close image sources")
                }
                if let chain {
                    DisplayImageChainStack(chain: chain, subject: subject)
                } else if let loadError {
                    InlineLoadFailure(diagnostic: loadError) { await load() }
                } else {
                    ProgressView().controlSize(.small).accessibilityLabel("Loading image sources")
                }
            }
            .padding(CubbyTokens.Space.md)
            .frame(idealWidth: 360, alignment: .leading)
        }
        #if os(macOS)
            .frame(minWidth: 360, idealWidth: 440, maxWidth: 560, minHeight: 240, maxHeight: 640)
        #endif
        .accessibilityIdentifier("image.chain.popover")
        .presentationCompactAdaptation(.sheet)
        .restorePresentationColorScheme()
        .task { await load() }
    }

    private func load() async {
        guard chain == nil else { return }
        loadError = nil
        do {
            let result = try await appModel.client.displayImageChain(
                .init(entityKind: subject.entity, entityId: subject.id))
            try Task.checkCancellation()
            chain = result
        } catch  where error.isCancellation {
        } catch {
            guard !Task.isCancelled else { return }
            loadError = appModel.handleInlineError(error, context: "detail.displayImageChain")
        }
    }
}
