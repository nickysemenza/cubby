import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

// MARK: - Presenter

extension EnvironmentValues {
    @Entry package var fieldExplanationListFilters = EntityFilterState()
}

/// One row menu owns Explain and the assignment actions; a parent menu masks a nested label's
/// context menu on iOS. Explain opens the one inspector: on top of the explanation it was asked
/// from, in the docked column when one is pinned, otherwise in a popover on the field.
package struct FieldExplanationPresenter: ViewModifier {
    let field: FieldDescriptor
    let subject: EntityRef
    var surface = "detail"
    var menuActions: AnyView? = nil
    /// The editor already owns staging; its explanation is read-only.
    var allowsActions = true
    /// A pointer click on the content opens the explanation (Mac field labels).
    var opensOnClick = false
    var displayed: FieldEnvelope?
    @Environment(\.fieldExplanationListFilters) private var listFilters
    @Environment(InspectorDock.self) private var dock: InspectorDock?
    @Environment(InspectionTrail.self) private var trail: InspectionTrail?
    @State private var opened: InspectionTrail?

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
        allowsActions: Bool = true, opensOnClick: Bool = false, displayed: FieldEnvelope? = nil
    ) {
        self.field = field
        self.subject = subject
        self.surface = surface
        self.menuActions = menuActions
        self.allowsActions = allowsActions
        self.opensOnClick = opensOnClick
        self.displayed = displayed
    }

    package func body(content: Content) -> some View {
        trigger(content)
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
            .onChange(of: subject) { _, _ in opened = nil }
            .onChange(of: explanationScope) { _, _ in opened = nil }
            .popover(item: $opened) { FieldInspectorPanel(trail: $0) { opened = nil } }
    }

    @ViewBuilder private func trigger(_ content: Content) -> some View {
        if opensOnClick, field.explanation != nil {
            Button(action: presentExplanation) { content }
                .buttonStyle(ExplainableLabelStyle())
                .accessibilityHint("Explains this value")
        } else {
            content
        }
    }

    private func presentExplanation() {
        guard field.explanation != nil else { return }
        opened = InspectionTrail.open(
            FieldInspection(
                field: field, subject: subject, surface: surface, scope: explanationScope,
                allowsActions: allowsActions, displayed: displayed),
            from: trail, dock: dock)
    }
}

/// A field label that opens its explanation: a dotted rule under the pointer, nothing at rest.
private struct ExplainableLabelStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        let configuration: Configuration
        @State private var hovering = false

        var body: some View {
            configuration.label
                .underline(hovering, pattern: .dot)
                .opacity(configuration.isPressed ? 0.6 : 1)
                .contentShape(Rectangle())
                .onHover { hovering = $0 }
        }
    }
}

extension InspectionTrail {
    /// Opens `inspection` where the reader already is: on the explanation it was asked from, or in
    /// the docked column. Returns a trail only when the caller must present one itself.
    package static func open(
        _ inspection: FieldInspection, from trail: InspectionTrail? = nil, dock: InspectorDock?
    ) -> InspectionTrail? {
        if let trail {
            trail.push(inspection)
            return nil
        }
        if let dock, dock.visible != nil {
            dock.show(inspection)
            return nil
        }
        return InspectionTrail(inspection)
    }
}

// MARK: - Panel

/// The inspector as a popover (a sheet on iPhone): the same content the docked column shows, with
/// its own navigation so a source record opens in place and Back returns to the evidence.
package struct FieldInspectorPanel: View {
    let trail: InspectionTrail
    let onClose: () -> Void
    @Environment(InspectorDock.self) private var dock: InspectorDock?

    package init(trail: InspectionTrail, onClose: @escaping () -> Void) {
        self.trail = trail
        self.onClose = onClose
    }

    package var body: some View {
        NavigationStack {
            WhyThisValueView(
                trail: trail,
                onPin: dock?.hasRoom == true
                    ? {
                        dock?.pin(trail)
                        onClose()
                    } : nil,
                onClose: onClose
            )
            // Only the evidence joins the trail; a record opened from it starts its own.
            .environment(trail)
            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
        }
        #if os(macOS)
            .frame(
                minWidth: 360, idealWidth: 480, maxWidth: 560, minHeight: 320, idealHeight: 620,
                maxHeight: 760
            )
            .accessibilityElement(children: .contain)
        #else
            .frame(idealWidth: 400, idealHeight: 620)
            .presentationDetents([.medium, .large])
        #endif
        .accessibilityIdentifier("field.explanation.popover")
        .presentationCompactAdaptation(.sheet)
        .restorePresentationColorScheme()
    }
}

/// The inspector docked beside the record. Its links open in the record's own navigation, so Back
/// returns to the record with the inspector as it was.
package struct FieldInspectorColumn: View {
    let trail: InspectionTrail
    let dock: InspectorDock

    package init(trail: InspectionTrail, dock: InspectorDock) {
        self.trail = trail
        self.dock = dock
    }

    package var body: some View {
        WhyThisValueView(trail: trail, docked: true, onClose: { dock.unpin() })
            .environment(trail)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("field.explanation.docked")
    }
}

// MARK: - Why this value

/// The unified explanation (web `WhyValueContents`): the effective result, the record's own
/// choice and the actions its current controls allow, the source stack, interpretation, quality
/// checks and technical details. Actions open the ordinary editor with the declared patch
/// staged; Save remains the only write, and the editor re-reads the record first. Everything the
/// reader has selected or drafted lives in the trail, so moving it between hosts keeps it.
package struct WhyThisValueView: View {
    @Environment(\.dynamicTypeSize) private var typeSize

    let trail: InspectionTrail
    var docked = false
    var onPin: (() -> Void)? = nil
    let onClose: () -> Void

    @Environment(AppModel.self) private var appModel
    @State private var editor: EditorRequest?

    private struct EditorRequest: Identifiable, Hashable {
        let action: ResolutionActionRequest?
        var id: String { action?.id ?? "set" }
    }

    private var inspection: FieldInspection { trail.current }
    private var field: FieldDescriptor { inspection.field }
    private var subject: EntityRef { inspection.subject }
    private var surface: String { inspection.surface }
    private var allowsActions: Bool { inspection.allowsActions }
    private var resolved: FieldExplanationOutput? { inspection.explanation }

    package init(
        trail: InspectionTrail, docked: Bool = false, onPin: (() -> Void)? = nil,
        onClose: @escaping () -> Void
    ) {
        self.trail = trail
        self.docked = docked
        self.onPin = onPin
        self.onClose = onClose
    }

    package var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                header
                if inspection.notAssessed {
                    notAssessedContent
                } else {
                    if let loadError = inspection.loadError {
                        InlineLoadFailure(diagnostic: loadError, isRetrying: inspection.isLoading) {
                            await inspection.load(appModel)
                        }
                        if resolved != nil {
                            Text("Showing the last explanation that loaded.")
                                .font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                    if let resolved {
                        content(resolved)
                    } else if inspection.loadError == nil {
                        ProgressView().controlSize(.small)
                            .accessibilityLabel("Loading explanation")
                    }
                }
            }
            .padding(CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
            // Each step scrolls and reads as its own page.
            .id(inspection.id)
        }
        .task(id: inspection.id) { await inspection.loadIfNeeded(appModel) }
        .onChange(of: appModel.entityMutationRevision) { _, _ in
            // The inspection's own writes already read the answer back.
            guard !inspection.isLoading, inspection.depends(on: appModel.entityMutationKeys) else { return }
            Task { await inspection.load(appModel) }
        }
        .sheet(item: $editor) { request in
            EntityEditorSheet(
                key: subject.entity, mode: .update(id: subject.id), resolutionAction: request.action,
                // The mutation refreshes the explanation with the rest of the record.
                onSaved: { _ in appModel.recordEntityMutation(keys: [subject.entity]) })
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let previous = trail.previous {
                Button {
                    trail.back()
                } label: {
                    Label("Back to \(previous.field.label)", icon: .back)
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .font(.callout)
                .accessibilityIdentifier("field.explanation.back")
            }
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Text("Why this value · \(resolved?.label ?? field.label)").font(.headline)
                    .fixedSize(horizontal: false, vertical: true)
                if inspection.isLoading, resolved != nil {
                    ProgressView().controlSize(.mini).accessibilityLabel("Refreshing explanation")
                }
                Spacer()
                if let onPin {
                    headerButton(.pin, "Pin beside the record", action: onPin)
                        .accessibilityIdentifier("field.explanation.pin")
                }
                if docked {
                    headerButton(.unpin, "Unpin and show Properties", action: onClose)
                        .accessibilityIdentifier("field.explanation.unpin")
                } else {
                    headerButton(.close, "Close field explanation", action: onClose)
                        // Escape releases a locked check before it closes the inspector.
                        .keyboardShortcut(inspection.check.isLocked ? nil : .cancelAction)
                        .accessibilityIdentifier("field.explanation.close")
                }
            }
            if trail.previous != nil, subject != trail.steps.first?.subject {
                RecordReferenceLink(
                    ref: RecordReference(entity: subject.entity, id: subject.id), showsMark: true
                )
                .font(.callout)
            }
        }
    }

    private func headerButton(_ icon: CubbyIcon, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(icon)
                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(label)
        .accessibilityLabel(label)
    }

    /// Hands a suggested field over through `fieldAuthority.apply`: Keep or "Wrong, clear it" on
    /// Cubby's value, Let Cubby decide on a person's (web `FieldOriginLine`).
    @ViewBuilder
    private func authorityActions(_ origin: FieldOrigin, envelope: FieldEnvelope) -> some View {
        let actions = Self.authorityChoices(for: origin, entity: subject.entity, envelope: envelope)
        if allowsActions, !actions.isEmpty, inspection.authorityNotice == nil {
            HStack(spacing: CubbyTokens.Space.sm) {
                ForEach(actions, id: \.self) { action in
                    Button(action.label) {
                        Task { await inspection.applyAuthority(action, appModel) }
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .disabled(inspection.authorityPending)
                    .accessibilityIdentifier("field.explanation.authority.\(action.rawValue)")
                }
            }
        }
        if let notice = inspection.authorityNotice {
            Text(notice).font(.caption).foregroundStyle(.secondary)
        }
        if let error = inspection.authorityError {
            DiagnosticMessage(diagnostic: error)
        }
    }

    // MARK: Content

    /// Guards `fieldAuthority.apply` against review-only fields, unknown policies, unsaved values,
    /// and Product rows (which require an Activity audit cursor).
    static func authorityChoices(
        for origin: FieldOrigin, entity: EntityKey, envelope: FieldEnvelope? = nil
    ) -> [FieldAuthorityChoice] {
        if let envelope {
            guard case .value = envelope.assignment else { return [] }
        }
        switch origin.apply {
        case .review, .offer, .unrecognized:
            return []
        case .auto:
            if origin.holder == .cubby, entity == .product { return [] }
            return FieldAuthorityChoice.offered(by: origin)
        }
    }

    /// One line naming who set a suggested field's value, or the policy for an unset one.
    /// Predictions themselves render separately in `ReviewPredictionCard`.
    static func originLine(_ origin: FieldOrigin) -> String? {
        let when = origin.at.map { " · \(DatePresentation.format($0, as: .monthDay))" } ?? ""
        if origin.released { return "You let Cubby decide\(when)" }
        switch origin.holder {
        case .cubby:
            let sure = origin.confidence.map { " · \(Int(($0 * 100).rounded()))% sure" } ?? ""
            return "Set by Cubby\(when)\(sure)"
        case .person:
            if let kept = origin.keptAt {
                return "Set by Cubby · kept by you \(DatePresentation.format(kept, as: .monthDay))"
            }
            switch origin.writer?.kind {
            case .agent?: return "Set by an agent\(when)"
            case .import?: return "Set by an import\(when)"
            case .member?: return "Set by \(origin.writer?.name ?? "you")\(when)"
            default: return "Set here"
            }
        case .open:
            guard origin.guess != nil else { return "Not set." }
            switch origin.apply {
            case .auto:
                return "Not set. Saves automatically at 85% confidence."
            case .review:
                return "Not set. Predictions wait for review."
            case .offer:
                return "Not set. Predictions are offered in the picker."
            case .unrecognized:
                return "Not set."
            }
        case .unrecognized:
            return nil
        }
    }

    struct ReviewPrediction: Equatable {
        enum DisplayValue: Equatable {
            case reference(entity: EntityKey, id: String, label: String?)
            case text(String)
        }

        let heading: String
        let displayValue: DisplayValue
        let metadata: [String]
    }

    /// Extracts Cubby's separate review prediction from `origin.guess` (including under direct
    /// saved overrides) without exposing raw IDs or hashes.
    static func reviewPrediction(
        _ origin: FieldOrigin,
        field: FieldDescriptor,
        surface: String = "detail",
        sources: [FieldExplanationSource] = [],
        referenceName: (EntityKey, String) -> String? = { _, _ in nil }
    ) -> ReviewPrediction? {
        guard let guess = origin.guess else { return nil }
        guard let value = guess.value.stringValue, !value.isEmpty else { return nil }
        let displayValue: ReviewPrediction.DisplayValue
        if let reference = field.reference {
            if EntityCatalog.descriptor(forShortcode: value)?.key == reference.entity {
                let name = resolvedSourceName(value, in: sources) ?? referenceName(reference.entity, value)
                displayValue = .reference(entity: reference.entity, id: value, label: name)
            } else {
                displayValue = .text(EntityCatalog[reference.entity].linkedRecordLabel)
            }
        } else {
            guard UUID(uuidString: value) == nil else { return nil }
            let formatted =
                EntityFieldValue.text(in: .object([field.key: guess.value]), field: field, surface: surface)
                ?? EntityFieldValue.text(guess.value, field: field)
            displayValue = .text(formatted ?? value)
        }
        var metadata: [String] = []
        if let date = guess.predictedAt {
            metadata.append(DatePresentation.format(date, as: .monthDay))
        }
        if let model = guess.model {
            metadata.append(model)
        }
        if guess.confidence.isFinite, (0...1).contains(guess.confidence) {
            metadata.append("\(Int((guess.confidence * 100).rounded()))% sure")
        }
        return ReviewPrediction(
            heading: "Review prediction",
            displayValue: displayValue,
            metadata: metadata)
    }

    @ViewBuilder
    private func content(_ explanation: FieldExplanationOutput) -> some View {
        let envelope = (try? JSONValue(encoding: explanation.envelope)).flatMap(FieldEnvelope.init)
        publicationNotice(explanation.publication)
        if let breakdown = explanation.qualityBreakdown {
            sectionLabel("Quality checks")
            QualityExplanationView(
                breakdown: breakdown, currentControls: explanation.currentQualityControls,
                inspection: inspection)
        }
        let unlisted = CurrentQualityControls.unlisted(in: explanation)
        if !unlisted.isEmpty {
            Divider()
            CurrentQualityControls(checks: unlisted, inspection: inspection)
        }
        if explanation.qualityBreakdown != nil {
            DisclosureGroup("Published evidence") {
                sourceEvidence(explanation, envelope: envelope)
            }
        } else {
            sourceEvidence(explanation, envelope: envelope)
        }
        if explanation.truncated {
            Text("Evidence is bounded; the displayed sources are not an exhaustive list.")
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        ForEach(Array(explanation.actions.enumerated()), id: \.offset) { _, action in
            if action.kind == "editSource" {
                NavigationLink(
                    value: Route.entityDetail(action.target.entityKind, id: action.target.entityId)
                ) {
                    Label(action.label, icon: .open)
                        .foregroundStyle(CubbyTokens.interaction)
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        technicalDetails(explanation, envelope: envelope)
        if let envelope { freshness(envelope) }
    }

    @ViewBuilder
    private func sourceEvidence(_ explanation: FieldExplanationOutput, envelope: FieldEnvelope?) -> some View
    {
        if explanation.qualityBreakdown == nil {
            if let envelope {
                explainedResult(envelope, origin: explanation.origin)
                choice(envelope)
                if case .cached = envelope.result {
                    Text(
                        "Sources below describe current inputs. The cached result keeps its recorded provenance until it is recalculated."
                    )
                    .font(.caption).foregroundStyle(.secondary)
                }
            } else {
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
        }
        if case .value(.some(let evidence)) = explanation.resolutionEvidence {
            Divider()
            sectionLabel("Current source evidence")
            coverage(evidence.coverage, noun: "evaluation rows")
            coverage(evidence.branches, noun: "inventory entries")
            chain(evidence.chain, steps: evidence.steps)
                .accessibilityIdentifier("field.explanation.chain")
            if let contributors = evidence.contributors, !contributors.isEmpty {
                if !evidence.chain.rows.isEmpty || !evidence.chain.empty.isEmpty {
                    sectionLabel("Contributing records")
                }
                ForEach(Array(contributors.enumerated()), id: \.offset) { index, contributor in
                    contributorView(
                        contributor.chain, steps: contributor.steps, coverage: contributor.coverage,
                        index: index)
                }

            }
        }
        if !explanation.sources.isEmpty {
            Divider()
            sectionLabel("Sources")
            let levels = SourceStack.levels(sources: explanation.sources, envelope: envelope)
            SourceStackView(label: "Value sources", levels: levels) { level in
                sourceContent(explanation.sources[level.index])
            }

        }
        if let imageChain = explanation.imageChain {
            Divider()
            sectionLabel("Display image sources")
            DisplayImageChainStack(chain: imageChain, subject: subject)
        }
    }

    /// Whether the evidence below still describes the published value.
    @ViewBuilder
    private func publicationNotice(_ publication: FieldExplanationOutputPublication?) -> some View {
        switch publication {
        case .superseded(let notice):
            Label(notice.reason, icon: .warning)
                .font(.callout).foregroundStyle(CubbyTokens.warningInk)
            Button("Refresh value and explanation") {
                appModel.recordEntityMutation(keys: [subject.entity])
            }
            .buttonStyle(.borderless)
        case .unavailable(let notice):
            Text(notice.reason).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
        case .current, .unrecognized, nil:
            EmptyView()
        }
    }

    @ViewBuilder
    private func explainedResult(_ envelope: FieldEnvelope, origin: FieldOrigin?) -> some View {
        effectiveResult(envelope)
        if let origin, let line = Self.originLine(origin) {
            Text(line).font(.caption).foregroundStyle(.secondary)
                .accessibilityIdentifier("field.explanation.origin")
        }
        if let origin,
            let prediction = Self.reviewPrediction(
                origin, field: field, surface: surface,
                sources: resolved?.sources ?? [],
                referenceName: { [appModel] entity, id in
                    appModel.referenceTitles.name(for: entity, id: id)
                })
        {
            ReviewPredictionCard(prediction: prediction)
        }
        if let origin { authorityActions(origin, envelope: envelope) }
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
                Label(state.label, icon: state.icon)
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
        return Self.resolvedSourceName(id, in: resolved.sources)
    }

    private static func resolvedSourceName(_ id: String, in sources: [FieldExplanationSource]) -> String? {
        for source in sources where source.entity?.entityId == id {
            if let name = source.value["name"]?.stringValue, !name.isEmpty, name != id { return name }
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
                ExplanationEvidenceValue(
                    value: sourceFacts(value, reference: source.entity?.entityId),
                    subjectKey: subject.entity.rawValue
                )
                .font(.caption)
            }
        }
    }

    private func sourceFacts(_ value: JSONValue, reference: String?) -> JSONValue {
        guard let reference, let facts = value.objectValue else { return value }
        return .object(facts.filter { $0.key != "name" && $0.value.stringValue != reference })
    }

    @ViewBuilder
    private func chain(
        _ block: ReportRecordsBlock, steps: [FieldDecisionStep]?, header: Bool = true, offset: Int = 0
    )
        -> some View
    {
        let rows = ReportPresentation.records(block).rows
        if rows.isEmpty {
            Text(block.empty).font(.caption).foregroundStyle(.secondary)
        } else {
            let stacked = typeSize.isAccessibilitySize
            let columns =
                stacked
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm))
            let rank: CGFloat = 20
            let status: CGFloat = 84
            let amount: CGFloat = 86
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if header && !stacked {
                    columns {
                        Text("#").accessibilityLabel("Priority").frame(width: rank, alignment: .leading)
                        Text("Source").frame(maxWidth: .infinity, alignment: .leading)
                        Text("Status").frame(width: status, alignment: .leading)
                        Text("Value").frame(width: amount, alignment: .trailing)
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .accessibilityAddTraits(.isHeader)
                }
                ForEach(SourceStack.levels(chain: block, steps: steps)) { level in
                    let row = rows[level.index]
                    let step = steps?.first { $0.rowIndex == level.index }
                    Divider()
                    columns {
                        Text(String(offset + level.index + 1)).monospacedDigit().foregroundStyle(.secondary)
                            .frame(width: stacked ? nil : rank, alignment: .leading)
                        ledgerTitle(row).frame(maxWidth: .infinity, alignment: .leading)
                        Text(
                            level.status == .overridden
                                ? level.status.label
                                : block.rows[level.index].state?.label ?? level.status.label
                        )
                        .font(.caption.weight(.medium))
                        .foregroundStyle(
                            level.status == .deciding ? CubbyTokens.positive : CubbyTokens.graphiteSecondary
                        )
                        .frame(width: stacked ? nil : status, alignment: .leading)
                        Text(row.trailing ?? "—").monospacedDigit().multilineTextAlignment(
                            stacked ? .leading : .trailing
                        )
                        .fontWeight(level.status == .deciding ? .semibold : .regular)
                        .frame(width: stacked ? nil : amount, alignment: .trailing)
                    }
                    .accessibilityElement(children: .contain)
                    ledgerFacts(row, step: step)
                        .padding(.leading, stacked ? 0 : rank + CubbyTokens.Space.sm)
                }
            }
            .font(.callout)
            .fixedSize(horizontal: false, vertical: true)
        }
        if let footer = block.footer {
            Text(footer).font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private func ledgerTitle(_ row: ReportPresentation.RecordRow) -> some View {
        if let entity = row.entity, let id = row.recordID {
            RecordReferenceLink(ref: RecordReference(entity: entity, id: id, title: row.title))
        } else {
            Text(row.title).fontWeight(.medium)
        }
    }

    private func ledgerFacts(_ row: ReportPresentation.RecordRow, step: FieldDecisionStep?) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if case .date(let day) = row.time {
                Text(DatePresentation.format(day: day, as: .dateShort) ?? day)
            } else if let date = row.at {
                Text(DatePresentation.format(date, as: .dateShort))
            }
            ForEach(Array(row.lines.enumerated()), id: \.offset) { _, line in
                if let ref = line.ref, let entity = EntityKey(rawValue: ref.entity) {
                    RecordReferenceLink(ref: RecordReference(entity: entity, id: ref.id, title: line.text))
                } else if let url = line.url {
                    Link(line.text, destination: url)
                } else if row.lines.count > 1 || (step?.reason != .assigned && step?.reason != .notSet) {
                    Text(line.text)
                }
            }
            if let step { inputs(step, row: row) }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func inputs(_ step: FieldDecisionStep, row: ReportPresentation.RecordRow) -> some View {
        let facts = step.observed.filter { observation in
            // The generic assignment observation repeats the row's title, source and scalar.
            observation.label != row.title || observation.entity?.entityId != row.recordID
                || observation.fields?.isEmpty == false || observation.value.objectValue != nil
                || (step.reason != .assigned && step.reason != .notSet)
        }
        ForEach(Array(facts.enumerated()), id: \.offset) { _, observation in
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

    private func contributorView(
        _ block: ReportRecordsBlock, steps: [FieldDecisionStep]?, coverage evidence: FieldEvidenceCoverage?,
        index: Int
    ) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let title = block.title, title != block.rows.first?.title {
                Text(title).font(.callout.weight(.medium))
            }
            chain(block, steps: steps, header: index == 0, offset: block.rows.count == 1 ? index : 0)
            coverage(evidence, noun: "evaluation rows")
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

    private func technicalDetails(_ explanation: FieldExplanationOutput, envelope: FieldEnvelope?)
        -> some View
    {
        @Bindable var inspection = inspection
        return DisclosureGroup(isExpanded: $inspection.showsTechnicalDetails) {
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
                if case .value(.some(let evidence)) = explanation.resolutionEvidence,
                    let outcome = evidence.outcome
                {
                    Text("Outcome: \(FieldKeyWords.spaced(outcome.rawValue))").font(.caption)
                }
                DisclosureGroup(
                    "Raw evidence and check identifiers", isExpanded: $inspection.showsRawEvidence
                ) {
                    if inspection.showsRawEvidence {
                        RawEvidenceView(
                            raw: inspection.raw ?? .null, lines: inspection.rawLines,
                            query: $inspection.evidenceQuery)
                    }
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

    private func sectionLabel(_ text: String) -> some View { InspectorSectionLabel(text) }
}

/// Separate card for `origin.guess` so an unapplied review prediction stays distinct from the
/// effective result and the record's own saved choice.
struct ReviewPredictionCard: View {
    let prediction: WhyThisValueView.ReviewPrediction

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            InspectorSectionLabel(prediction.heading)
            Group {
                switch prediction.displayValue {
                case .reference(let entity, let id, let label):
                    RecordReferenceLink(ref: RecordReference(entity: entity, id: id, title: label))
                case .text(let text):
                    Text(text).textSelection(.enabled)
                }
            }
            .font(.callout)
            .accessibilityIdentifier("field.explanation.review-prediction.value")
            if !prediction.metadata.isEmpty {
                Text(prediction.metadata.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .monospacedDigit()
                    .accessibilityIdentifier("field.explanation.review-prediction.meta")
            }
        }
        .padding(CubbyTokens.Space.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                .fill(CubbyTokens.well)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("field.explanation.review-prediction")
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
                DisplayImageRule(level: rawLevel)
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
                        let caption: String? =
                            if case .value(let text) = item.caption { text } else { nil }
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
                            captureDeviceLabel: deviceLabel,
                            marks: [
                                item.pinned == true ? "Pinned" : nil, item.hidden == true ? "Hidden" : nil,
                            ].compactMap { $0 },
                            caption: caption)
                    },
                    subject: subject)
            }
        }
    }
}

/// Why a level's images are candidates at all: the record they came through and the rule's id.
private struct DisplayImageRule: View {
    let level: ImageChainExplanationLevelsItem

    private var via: EntityRef? {
        if case .value(let ref) = level.via { ref } else { nil }
    }
    private var ruleID: String? {
        if case .value(let id) = level.ruleId { id } else { nil }
    }

    var body: some View {
        if via != nil || ruleID != nil {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                if let via {
                    Text("Through")
                    RecordReferenceLink(ref: RecordReference(entity: via.entity, id: via.id))
                }
                if let ruleID { Text(ruleID).monospaced().textSelection(.enabled) }
            }
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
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
                        Image(.close)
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
