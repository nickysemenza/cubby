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
            .accessibilityActions {
                if field.explanation != nil {
                    Button("Explain", action: presentExplanation)
                }
            }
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
                        LoadingIndicator.spinner(label: "Loading explanation")
                    }
                }
            }
            .padding(CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
            // Each step scrolls and reads as its own page.
            .id(inspection.id)
        }
        .task(id: inspection.id) { await inspection.loadIfNeeded(appModel) }
        .reloadsForEntityChanges(of: inspection.sourceKeys) {
            // The inspection's own writes already read the answer back.
            if !inspection.isLoading { await inspection.load(appModel) }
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
                    LoadingIndicator.spinner(label: "Refreshing explanation", controlSize: .mini)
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
    /// duplicate reset buttons, and Product rows (which require an Activity audit cursor).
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
            let offered = FieldAuthorityChoice.offered(by: origin)
            if envelope?.resetIsAvailable == true {
                return offered.filter { $0 != .release }
            }
            return offered
        }
    }

    /// One line naming who set a suggested field's value, or the policy for an unset one.
    /// Predictions themselves render separately in `ReviewPredictionCard`.
    static func originLine(_ origin: FieldOrigin, envelope: FieldEnvelope? = nil) -> String? {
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
            // An inherited or default value is already resolved and explained by the ledger.
            if envelope?.effectiveValue != nil { return nil }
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
        let run: String?

        init(
            heading: String, displayValue: DisplayValue, metadata: [String], run: String? = nil
        ) {
            self.heading = heading
            self.displayValue = displayValue
            self.metadata = metadata
            self.run = run
        }
    }

    /// Extracts Cubby's separate prediction from `origin.guess` (including under direct saved
    /// overrides) without exposing raw IDs or hashes.
    static func reviewPrediction(
        _ origin: FieldOrigin,
        field: FieldDescriptor,
        surface: String = "detail",
        sources: [FieldExplanationSource] = [],
        resolutionEvidence: FieldExplanationOutputResolutionEvidence? = nil,
        referenceName: (EntityKey, String) -> String? = { _, _ in nil }
    ) -> ReviewPrediction? {
        guard let guess = origin.guess else { return nil }
        guard let value = guess.value.stringValue, !value.isEmpty else { return nil }
        let displayValue: ReviewPrediction.DisplayValue
        if let reference = field.reference {
            if EntityCatalog.descriptor(forShortcode: value)?.key == reference.entity {
                let name =
                    resolvedSourceName(value, in: sources, evidence: resolutionEvidence)
                    ?? referenceName(reference.entity, value)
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
        if guess.unscored != true, guess.confidence.isFinite, (0...1).contains(guess.confidence) {
            metadata.append("\(Int((guess.confidence * 100).rounded()))% sure")
        }
        let run = guess.run.flatMap { code in
            EntityCatalog.descriptor(forShortcode: code)?.key == .run ? code : nil
        }
        return ReviewPrediction(
            heading: origin.apply == .review ? "Review prediction" : "Prediction",
            displayValue: displayValue,
            metadata: metadata,
            run: run)
    }

    /// Filter out null source entries that only repeat the deciding inherited/default source.
    static func visibleSources(
        _ sources: [FieldExplanationSource], envelope: FieldEnvelope?
    ) -> [FieldExplanationSource] {
        let named: FieldEnvelope.Source?
        switch (envelope?.result, envelope?.decision?.provenance) {
        case (.live?, .inherited(let source)?), (.cached(_, _, .fresh)?, .inherited(let source)?),
            (.live?, .default(let source?)?), (.cached(_, _, .fresh)?, .default(let source?)?):
            named = source
        default:
            named = nil
        }
        return sources.filter { source in
            if let named, source.value == .null,
                source.entity?.entityKind.rawValue == named.entityKind,
                source.entity?.entityId == named.entityID
            {
                return false
            }
            return true
        }
    }

    static func allocationShares(in sources: [FieldExplanationSource]) -> [AllocationShare] {
        sources.enumerated().compactMap { index, source in
            AllocationShare.parse(source, index: index)
        }
    }

    static func showsAllocationSummary(
        evidence: FieldExplanationOutputResolutionEvidence,
        shares: [AllocationShare]
    ) -> Bool {
        guard !shares.isEmpty else { return false }
        return !(evidence.contributors?.isEmpty ?? true)
            || evidence.outcome == .mixed
            || evidence.chain.rows.isEmpty
    }

    static func remainingSources(
        from sources: [FieldExplanationSource],
        displayedShares: [AllocationShare]
    ) -> [FieldExplanationSource] {
        let displayed = Set(displayedShares.map(\.sourceIndex))
        return sources.enumerated().compactMap { offset, source in
            displayed.contains(offset) ? nil : source
        }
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
        ForEach(
            explanation.actions.stableKeyed {
                "\($0.kind):\($0.target.entityKind.rawValue):\($0.target.entityId):\($0.label)"
            }
        ) { entry in
            let action = entry.value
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
        let evidence = resolutionEvidence(in: explanation)
        let nextSource = envelope?.resetPreviewSource
        if explanation.qualityBreakdown == nil {
            if let envelope {
                explainedResult(envelope, origin: explanation.origin, evidence: evidence)
                choice(envelope, compact: evidence != nil)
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
                let showSummary =
                    evidence == nil || interpretation.summary != explanation.rule.description
                let showResult = evidence == nil
                if showResult || showSummary || !interpretation.caveats.isEmpty
                    || !interpretation.nextSteps.isEmpty
                {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        if showResult {
                            Text(interpretation.result).font(.callout.weight(.semibold))
                        }
                        if showSummary {
                            Text(interpretation.summary).font(.callout)
                        }
                        ForEach(interpretation.caveats, id: \.self) { caveat in
                            Text(caveat).font(.caption).foregroundStyle(.secondary)
                        }
                        ForEach(interpretation.nextSteps, id: \.self) { step in
                            Text(step).font(.caption)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        let filteredSources = Self.visibleSources(explanation.sources, envelope: envelope)
        let allocationShares = Self.allocationShares(in: filteredSources)
        let showsAllocationSummary =
            evidence.map { Self.showsAllocationSummary(evidence: $0, shares: allocationShares) } ?? false
        let remainingSources = Self.remainingSources(
            from: filteredSources,
            displayedShares: showsAllocationSummary ? allocationShares : [])
        if let evidence {
            Divider()
            FieldResolutionLedgerView(
                evidence: evidence,
                subjectKey: subject.entity.rawValue,
                nextSource: nextSource,
                allocationShares: showsAllocationSummary ? allocationShares : [],
                referenceName: { [appModel] entity, id in
                    appModel.referenceTitles.name(for: entity, id: id)
                }
            )
            .accessibilityIdentifier("field.explanation.chain")
            .task(id: explanation.evaluatedAt) {
                requestLedgerTitles(
                    in: evidence, allocationShares: showsAllocationSummary ? allocationShares : [])
            }
        }
        if !remainingSources.isEmpty {
            Divider()
            sectionLabel("Sources")
            let levels = SourceStack.levels(sources: remainingSources, envelope: envelope)
            SourceStackView(label: "Value sources", levels: levels) { level in
                FieldExplanationSourceContent(
                    source: remainingSources[level.index], subjectKey: subject.entity.rawValue)
            }
        }
        if let imageChain = explanation.imageChain {
            Divider()
            sectionLabel("Display image sources")
            DisplayImageChainStack(chain: imageChain, subject: subject)
        }
    }

    private func resolutionEvidence(in explanation: FieldExplanationOutput)
        -> FieldExplanationOutputResolutionEvidence?
    {
        if case .value(.some(let evidence)) = explanation.resolutionEvidence { return evidence }
        return nil
    }

    private func requestLedgerTitles(
        in evidence: FieldExplanationOutputResolutionEvidence,
        allocationShares: [AllocationShare]
    ) {
        let blocks = [evidence.chain] + (evidence.contributors ?? []).map(\.chain)
        for block in blocks {
            for row in block.rows {
                if let kind = row.entity, let entity = EntityKey(rawValue: kind), let id = row.id {
                    appModel.referenceTitles.request(entity, id: id)
                }
            }
        }
        for share in allocationShares {
            if let entity = share.entity, let id = share.entityID {
                appModel.referenceTitles.request(entity, id: id)
            }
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
    private func explainedResult(
        _ envelope: FieldEnvelope, origin: FieldOrigin?,
        evidence: FieldExplanationOutputResolutionEvidence?
    ) -> some View {
        effectiveResult(envelope)
        if let origin, let line = Self.originLine(origin, envelope: envelope) {
            Text(line).font(.caption).foregroundStyle(.secondary)
                .accessibilityIdentifier("field.explanation.origin")
        }
        if let origin,
            let prediction = Self.reviewPrediction(
                origin, field: field, surface: surface,
                sources: resolved?.sources ?? [],
                resolutionEvidence: evidence,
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
    private func choice(_ envelope: FieldEnvelope, compact: Bool = false) -> some View {
        let actions =
            allowsActions && subject.entity.nativeActions.contains(.update)
            ? envelope.actions(field: field) : []
        let canSet =
            allowsActions && subject.entity.nativeActions.contains(.update)
            && envelope.currentIsUnderstood
            && {
                if case .editable = envelope.controls { return true }
                return false
            }()
        let showsAssignment: Bool = {
            if !compact { return true }
            switch envelope.assignment {
            case nil, .inherit?: return false
            case .explicitNone?, .value?, .unsupported?: return true
            }
        }()
        let showsControlsNotice: Bool = {
            switch envelope.controls {
            case .readonly, .unsupported: true
            case .editable: envelope.resetIsAvailable
            }
        }()
        if showsAssignment || showsControlsNotice || canSet {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if !compact {
                    sectionLabel("Your choice")
                }
                if showsAssignment {
                    Text(assignmentText(envelope)).font(.callout)
                        .accessibilityIdentifier("field.explanation.assignment")
                }
                switch envelope.controls {
                case .readonly(let reason):
                    Text(readonlyText(reason)).font(.caption).foregroundStyle(.secondary)
                case .unsupported(let kind):
                    Text("Unsupported controls: \(kind)").font(.caption).foregroundStyle(CubbyTokens.warning)
                case .editable:
                    if envelope.resetIsAvailable { resetPreview(envelope) }
                }
                if canSet {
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
                    .frame(minHeight: CubbyTokens.hitTarget)
                }
            }
        }
    }

    /// Let Cubby decide shows only the server's ready preview, its source record, and whether the
    /// saved override is redundant; otherwise the value is still updating.
    private func resetPreview(_ envelope: FieldEnvelope) -> some View {
        let isRedundant = envelope.state(field: field).tone == .redundant
        let source = envelope.resetPreviewSource
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if isRedundant {
                Text("Redundant override.")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                    .accessibilityIdentifier("field.explanation.redundant")
            }
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Text("\(FieldEnvelopePresentation.resetLabel):").foregroundStyle(.secondary)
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
            if let source {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    Text("from").foregroundStyle(.secondary)
                    if let entity = source.entity {
                        RecordReferenceLink(
                            ref: RecordReference(entity: entity, id: source.entityID, title: source.name),
                            showsMark: true
                        )
                    } else {
                        Text(source.name ?? "another record").foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("field.explanation.fallback-source")
            } else if let label = envelope.labelledResetDefault(field: field) {
                Text(label).foregroundStyle(.secondary)
            }
        }
        .font(.caption)
        .padding(CubbyTokens.Space.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                .fill(CubbyTokens.well)
        )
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
        return Self.resolvedSourceName(
            id, in: resolved.sources, evidence: resolutionEvidence(in: resolved))
    }

    private static func resolvedSourceName(
        _ id: String,
        in sources: [FieldExplanationSource],
        evidence: FieldExplanationOutputResolutionEvidence? = nil
    ) -> String? {
        for source in sources where source.entity?.entityId == id {
            if let name = source.value["name"]?.stringValue, !name.isEmpty, name != id { return name }
        }
        if let evidence {
            if evidence.fallbackSource?.entityId == id, let name = evidence.fallbackSource?.name,
                !name.isEmpty, name != id
            {
                return name
            }
            let stepLists = [evidence.steps ?? []] + (evidence.contributors ?? []).compactMap(\.steps)
            for steps in stepLists {
                for step in steps {
                    for obs in step.observed where obs.entity?.entityId == id {
                        if let name = FieldLedgerEntry.observationName(obs), name != id { return name }
                    }
                }
            }
            let blocks = [evidence.chain] + (evidence.contributors ?? []).map(\.chain)
            for block in blocks {
                for row in block.rows where row.id == id {
                    let trimmed = row.title.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty, trimmed != id { return trimmed }
                }
            }
        }
        return nil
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

    private func sectionLabel(_ text: String) -> some View { CubbySectionHeader(text, style: .inspector) }
}

/// Separate card for `origin.guess` so an unapplied prediction stays distinct from the
/// effective result and the record's own saved choice.
struct ReviewPredictionCard: View {
    let prediction: WhyThisValueView.ReviewPrediction

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            CubbySectionHeader(prediction.heading, style: .inspector)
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
            if !prediction.metadata.isEmpty || prediction.run != nil {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        metadataText.fixedSize()
                        runLink.fixedSize()
                    }
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        metadataText
                        runLink
                    }
                }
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

    @ViewBuilder private var metadataText: some View {
        if !prediction.metadata.isEmpty {
            Text(prediction.metadata.joined(separator: " · "))
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .monospacedDigit()
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("field.explanation.review-prediction.meta")
        }
    }

    @ViewBuilder private var runLink: some View {
        if let run = prediction.run {
            RecordReferenceLink(
                ref: RecordReference(entity: .run, id: run, title: "View run"),
                showsMark: true
            )
            .font(.caption)
            .accessibilityIdentifier("field.explanation.review-prediction.run")
        }
    }
}

// MARK: - Allocation shares

/// Parsed summary of a `"Category share"` or `"Unclassified share"` explanation source.
struct AllocationShare: Equatable, Identifiable {
    let id: String
    let sourceIndex: Int
    let entity: EntityKey?
    let entityID: String?
    let label: String
    let amount: Double?
    let basis: String?
    let incomplete: Bool
    /// The category is only a saved suggestion; the share counts as incomplete until confirmed.
    var suggested = false

    /// The one thing worth flagging about the share, if anything.
    var flag: String? {
        if suggested { return "Suggested" }
        return incomplete ? "Partly unclassified" : nil
    }

    var displayBasis: String? {
        guard let basis else { return nil }
        let trimmed = basis.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return FieldKeyWords.spaced(trimmed).capitalized
    }

    var formattedAmount: String? {
        amount.map { ValueFormat.currency($0) }
    }

    var compactSummaryText: String {
        [formattedAmount, displayBasis].compactMap { $0 }.joined(separator: " · ")
    }

    static func parse(_ source: FieldExplanationSource, index: Int) -> AllocationShare? {
        guard source.label == "Category share" || source.label == "Unclassified share",
            let object = source.value.objectValue
        else { return nil }
        guard object["amount"] != nil || object["basis"] != nil || object["incomplete"] != nil else {
            return nil
        }
        let entity = source.entity?.entityKind
        let entityID = source.entity?.entityId
        return AllocationShare(
            id: "\(index):\(entity?.rawValue ?? "unclassified"):\(entityID ?? source.label)",
            sourceIndex: index,
            entity: entity,
            entityID: entityID,
            label: entity == nil ? "Unclassified" : source.label,
            amount: object["amount"]?.doubleValue,
            basis: object["basis"]?.stringValue,
            incomplete: object["incomplete"]?.boolValue ?? false,
            suggested: object["suggested"]?.boolValue ?? false)
    }
}

/// Compact rounded well listing allocation shares on single horizontal lines (stacked at
/// accessibility Dynamic Type sizes).
private struct AllocationShareSummaryWell: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let shares: [AllocationShare]
    var referenceName: (EntityKey, String) -> String? = { _, _ in nil }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ForEach(shares) { share in
                row(share)
            }
        }
        .padding(CubbyTokens.Space.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                .fill(CubbyTokens.well)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("field.explanation.allocation-shares")
    }

    @ViewBuilder
    private func row(_ share: AllocationShare) -> some View {
        if typeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                shareTitle(share, singleLine: false)
                shareMetrics(share)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    shareTitle(share, singleLine: true)
                    Spacer(minLength: CubbyTokens.Space.xs)
                    shareMetrics(share).fixedSize()
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    shareTitle(share, singleLine: false)
                    shareMetrics(share)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func shareTitle(_ share: AllocationShare, singleLine: Bool) -> some View {
        if let entity = share.entity, let id = share.entityID {
            let link = RecordReferenceLink(
                ref: RecordReference(entity: entity, id: id, title: referenceName(entity, id)),
                showsMark: true
            )
            .font(.callout)
            if singleLine {
                link.lineLimit(1).truncationMode(.tail)
            } else {
                link.fixedSize(horizontal: false, vertical: true)
            }
        } else {
            Text(share.label)
                .font(.callout.weight(.medium))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .lineLimit(singleLine ? 1 : nil)
                .truncationMode(.tail)
        }
    }

    private func shareMetrics(_ share: AllocationShare) -> some View {
        let amount = share.formattedAmount
        return HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            if let amount {
                Text(amount)
                    .font(.callout.monospacedDigit().weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
            }
            if let basis = share.displayBasis {
                Text(amount == nil ? basis : "· \(basis)")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            if let flag = share.flag {
                AllocationShareFlagBadge(text: flag)
            }
        }
    }
}

/// Compact one-line rendering for a share source rendered outside the top summary well.
struct AllocationShareInlineSummary: View {
    let share: AllocationShare

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            if !share.compactSummaryText.isEmpty {
                Text(share.compactSummaryText)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.foreground)
            }
            if let flag = share.flag {
                AllocationShareFlagBadge(text: flag)
            }
        }
    }
}

private struct AllocationShareFlagBadge: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption2.weight(.medium))
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .padding(.horizontal, CubbyTokens.Space.xs)
            // token-ok: compact 1pt vertical inset for inline explanation tag
            .padding(.vertical, 1)
            .background(
                Capsule().fill(CubbyTokens.surface)
            )
            .accessibilityIdentifier("field.explanation.share-flag")
    }
}

// MARK: - Resolution ledger

/// Fully expanded priority ledger backed directly by `resolutionEvidence.chain`, `steps`, and
/// `contributors` in server order, with no disclosure caps.
struct FieldResolutionLedgerView: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let evidence: FieldExplanationOutputResolutionEvidence
    let subjectKey: String
    var nextSource: FieldEnvelope.Source? = nil
    var allocationShares: [AllocationShare] = []
    var referenceName: (EntityKey, String) -> String? = { _, _ in nil }

    private var hasAllocationSummary: Bool {
        WhyThisValueView.showsAllocationSummary(evidence: evidence, shares: allocationShares)
    }

    private var suppressesEmptyChainBoilerplate: Bool {
        hasAllocationSummary && evidence.chain.rows.isEmpty
    }

    private var contributionCountLabel: String? {
        guard hasAllocationSummary else { return nil }
        let count = evidence.contributors?.count ?? allocationShares.count
        guard count > 0 else { return nil }
        return count == 1 ? "Follows 1 contributing item" : "Follows \(count) contributing items"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if hasAllocationSummary {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    outcomeBadge
                    if let summary = contributionCountLabel {
                        Text(
                            evidence.outcome == .mixed || evidence.outcome == .blocked
                                ? "· \(summary)" : summary
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    Spacer(minLength: 0)
                }
                AllocationShareSummaryWell(shares: allocationShares, referenceName: referenceName)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    CubbySectionHeader(
                        evidence.chain.title ?? "All sources in priority order", style: .inspector)
                    Spacer(minLength: 0)
                    outcomeBadge
                }
            }
            coverage(evidence.coverage, noun: "evaluation rows")
            coverage(evidence.branches, noun: "inventory entries")
            if !suppressesEmptyChainBoilerplate {
                chain(evidence.chain, steps: evidence.steps, nextSource: nextSource)
            } else if let links = evidence.chain.links, !links.isEmpty {
                chainLinks(links)
            }
            if let contributors = evidence.contributors, !contributors.isEmpty {
                Divider()
                CubbySectionHeader("Contributing records (\(contributors.count))", style: .inspector)
                if FieldLedgerEntry.flattensContributors(contributors) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(
                            contributors.stableKeyed {
                                $0.chain.title ?? $0.chain.rows.first?.title ?? ""
                            }
                        ) { entry in
                            let index = entry.position
                            let contributor = entry.value
                            let entries = FieldLedgerEntry.entries(
                                block: contributor.chain, steps: nil, offset: index,
                                referenceName: referenceName)
                            ForEach(entries) { entry in
                                if index > 0 { Divider() }
                                ledgerEntry(entry)
                            }
                        }
                    }
                } else {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        ForEach(
                            contributors.stableKeyed {
                                $0.chain.title ?? $0.chain.rows.first?.title ?? ""
                            }
                        ) { entry in
                            let index = entry.position
                            let contributor = entry.value
                            if index > 0 { Divider() }
                            contributorLedger(contributor)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var outcomeBadge: some View {
        if evidence.outcome == .mixed {
            Text("Mixed")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(CubbyTokens.warningInk)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background(
                    Capsule().fill(CubbyTokens.warningSurface)
                )
                .accessibilityIdentifier("field.explanation.outcome.mixed")
        } else if evidence.outcome == .blocked {
            Text("Blocked")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(CubbyTokens.destructive)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background(
                    Capsule().fill(CubbyTokens.destructiveSurface)
                )
                .accessibilityIdentifier("field.explanation.outcome.blocked")
        }
    }

    @ViewBuilder
    private func chain(
        _ block: ReportRecordsBlock, steps: [FieldDecisionStep]?,
        nextSource: FieldEnvelope.Source?
    ) -> some View {
        let entries = FieldLedgerEntry.entries(
            block: block, steps: steps, nextSource: nextSource, referenceName: referenceName)
        chainEntries(entries, empty: block.empty, footer: block.footer, links: block.links)
    }

    @ViewBuilder
    private func chainEntries(
        _ entries: [FieldLedgerEntry], empty: String, footer: String?,
        links: [ReportRecordsBlockLinksItem]?
    ) -> some View {
        if entries.isEmpty {
            if !empty.isEmpty {
                Text(empty).font(.caption).foregroundStyle(.secondary)
            }
        } else {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                    if index > 0 { Divider() }
                    ledgerEntry(entry)
                }
            }
        }
        if let footer, !footer.isEmpty {
            Text(footer).font(.caption).foregroundStyle(.secondary)
        }
        if let links, !links.isEmpty {
            chainLinks(links)
        }
    }

    private func chainLinks(_ links: [ReportRecordsBlockLinksItem]) -> some View {
        HStack(spacing: CubbyTokens.Space.md) {
            ForEach(links.stableKeyed { "\($0.href)|\($0.label)" }) { entry in
                let link = entry.value
                if let url = URL(string: link.href) {
                    Link(link.label, destination: url).font(.caption)
                }
            }
        }
    }

    private func contributorLedger(
        _ contributor: FieldExplanationOutputResolutionEvidenceContributorsItem
    ) -> some View {
        let block = contributor.chain
        let parts = FieldLedgerEntry.contributorParts(contributor, referenceName: referenceName)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let headerTitle = parts.headerTitle {
                Text(headerTitle)
                    .font(parts.summaryRow == nil ? .callout.weight(.medium) : .caption.weight(.medium))
                    .foregroundStyle(
                        parts.summaryRow == nil ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary
                    )
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let summary = parts.summaryRow {
                contributorSummaryHeader(summary)
            }
            chainEntries(parts.entries, empty: block.empty, footer: block.footer, links: block.links)
            coverage(contributor.coverage, noun: "evaluation rows")
        }
    }

    private func contributorSummaryHeader(_ summary: ReportPresentation.RecordRow) -> some View {
        let isResolvedTrailing: Bool = {
            guard let trailing = summary.trailing, !trailing.isEmpty else { return false }
            let lowered = trailing.lowercased()
            return lowered != "not set" && lowered != "uncategorized" && lowered != "unclassified"
                && lowered != "none"
        }()
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    contributorSummaryTitle(summary, singleLine: false)
                    contributorSummaryTrailing(summary.trailing, positive: isResolvedTrailing)
                }
            } else {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    contributorSummaryTitle(summary, singleLine: true)
                    Spacer(minLength: CubbyTokens.Space.xs)
                    contributorSummaryTrailing(summary.trailing, positive: isResolvedTrailing)
                        .fixedSize()
                }
            }
            if !summary.lines.isEmpty {
                // token-ok: compact 1pt vertical inset for inline explanation tag
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(summary.lines.stableKeyed(by: \.text)) { entry in
                        let line = entry.value
                        if let ref = line.ref, let entity = EntityKey(rawValue: ref.entity) {
                            RecordReferenceLink(
                                ref: RecordReference(entity: entity, id: ref.id, title: line.text))
                        } else if let url = line.url {
                            Link(line.text, destination: url)
                        } else {
                            Text(line.text)
                                .foregroundStyle(
                                    line.tone == nil
                                        ? CubbyTokens.graphiteSecondary
                                        : FieldLedgerRow.toneColor(line.tone))
                        }
                    }
                }
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("field.explanation.contributor-header")
    }

    @ViewBuilder
    private func contributorSummaryTitle(_ summary: ReportPresentation.RecordRow, singleLine: Bool)
        -> some View
    {
        if let entity = summary.entity, let id = summary.recordID {
            let title = referenceName(entity, id) ?? summary.title
            let link = RecordReferenceLink(
                ref: RecordReference(entity: entity, id: id, title: title),
                showsMark: true
            )
            .font(.callout.weight(.medium))
            if singleLine {
                link.lineLimit(1).truncationMode(.tail)
            } else {
                link.fixedSize(horizontal: false, vertical: true)
            }
        } else {
            Text(summary.title)
                .font(.callout.weight(.medium))
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(singleLine ? 1 : nil)
                .truncationMode(.tail)
        }
    }

    @ViewBuilder
    private func contributorSummaryTrailing(_ trailing: String?, positive: Bool) -> some View {
        if let trailing, !trailing.isEmpty {
            Text(trailing)
                .font(.callout.monospacedDigit().weight(positive ? .semibold : .medium))
                .foregroundStyle(positive ? CubbyTokens.positive : CubbyTokens.graphiteSecondary)
                .multilineTextAlignment(typeSize.isAccessibilitySize ? .leading : .trailing)
        }
    }

    private func ledgerEntry(_ entry: FieldLedgerEntry) -> some View {
        let row = entry.row
        let branch = entry.primaryStep?.branch.map {
            RecordReference(entity: $0.entityKind, id: $0.entityId)
        }
        let externalLink = row?.externalLinkURL.map { url in
            (label: row?.externalLinkLabel ?? url.absoluteString, url: url, hint: row?.externalLinkHint)
        }
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            FieldLedgerRow(
                rank: entry.rank,
                title: entry.title,
                reference: entry.reference,
                showsTitleBesideReference: entry.showsTitleBesideReference,
                status: entry.status,
                statusLabel: entry.statusLabel,
                value: row?.trailing,
                isNextOnReset: entry.isNextOnReset,
                badges: entry.rowBadges,
                modeTag: entry.modeTag,
                branch: branch,
                externalLink: externalLink)
            ledgerFacts(entry)
                .padding(.leading, typeSize.isAccessibilitySize ? 0 : FieldLedgerRow.indent)
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    @ViewBuilder
    private func ledgerFacts(_ entry: FieldLedgerEntry) -> some View {
        let row = entry.row
        let lines = row?.lines ?? []
        let timestamp = row.flatMap(Self.formattedTimestamp)
        let observations = entry.steps.flatMap { step in
            step.observed.filter { !Self.isTrivialDuplicateObservation($0, step: step, entry: entry) }
        }
        let coverageSteps = entry.steps.filter { ($0.coverage?.omitted ?? 0) > 0 }
        let fallbackReason: String? = {
            guard lines.isEmpty, let primary = entry.primaryStep,
                primary.reason != .assigned, primary.reason != .notSet
            else { return nil }
            return FieldKeyWords.spaced(primary.reason.rawValue).capitalized
        }()
        if timestamp != nil || !lines.isEmpty || fallbackReason != nil || !observations.isEmpty
            || !coverageSteps.isEmpty || row?.detailText != nil
        {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if let timestamp {
                    Text(timestamp).foregroundStyle(.secondary)
                }
                if !lines.isEmpty {
                    ForEach(lines.stableKeyed(by: \.text)) { entry in
                        let line = entry.value
                        if let ref = line.ref, let entity = EntityKey(rawValue: ref.entity) {
                            RecordReferenceLink(
                                ref: RecordReference(entity: entity, id: ref.id, title: line.text))
                        } else if let url = line.url {
                            Link(line.text, destination: url)
                        } else {
                            Text(line.text)
                                .foregroundStyle(
                                    line.tone == nil
                                        ? CubbyTokens.foreground
                                        : FieldLedgerRow.toneColor(line.tone))
                        }
                    }
                } else if let fallbackReason {
                    Text(fallbackReason).foregroundStyle(.secondary)
                }
                ForEach(observations.stableKeyed { String(describing: $0) }) { entry in
                    observationView(entry.value, row: row)
                }
                ForEach(coverageSteps.stableKeyed { String(describing: $0.coverage) }) { entry in
                    coverage(entry.value.coverage, noun: "inputs")
                }
                if let detailText = row?.detailText {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        if let label = row?.detailLabel {
                            Text(label).font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                        }
                        Text(detailText)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                            .padding(CubbyTokens.Space.xs)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                                    .fill(CubbyTokens.well)
                            )
                    }
                }
            }
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.bottom, CubbyTokens.Space.xs)
        }
    }

    @ViewBuilder
    private func observationView(
        _ observation: FieldExplanationSource, row: ReportPresentation.RecordRow?
    ) -> some View {
        let name = FieldLedgerEntry.observationName(observation)
        let sameAsRowSource =
            observation.entity != nil
            && observation.entity?.entityKind == row?.entity
            && observation.entity?.entityId == row?.recordID
        let repeatsRowTitle = sameAsRowSource && observation.label == row?.title
        let showHeading =
            !repeatsRowTitle
            && (observation.label != name || observation.entity == nil || sameAsRowSource)
        let facts = FieldExplanationSourceContent.facts(
            observation.value, reference: observation.entity?.entityId)
        let showFacts: Bool = {
            if observation.entity == nil { return true }
            if facts == .null { return false }
            if let object = facts.objectValue { return !object.isEmpty }
            return true
        }()
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if showHeading || (observation.entity != nil && !sameAsRowSource) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    if showHeading {
                        Text(observation.label).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                    }
                    if let reference = observation.entity, !sameAsRowSource {
                        RecordReferenceLink(
                            ref: RecordReference(
                                entity: reference.entityKind, id: reference.entityId, title: name)
                        )
                        .font(.caption)
                    }
                }
            }
            if showFacts || !(observation.fields?.isEmpty ?? true) {
                FieldExplanationSourceContent(source: observation, subjectKey: subjectKey)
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

    static func formattedTimestamp(_ row: ReportPresentation.RecordRow) -> String? {
        if let time = row.time {
            switch time {
            case .date(let day): return DatePresentation.format(day: day, as: .dateShort) ?? day
            case .instant(let date): return DatePresentation.format(date, as: .monthDayTime)
            case .local(let value, let timezone):
                return timezone.map { "\(value) (\($0))" } ?? value
            case .unknown(let receiptAt):
                return receiptAt.map { "Receipt \(DatePresentation.format($0, as: .dateShort))" }
                    ?? "Date unknown"
            case .unsupported: return nil
            }
        }
        return row.at.map { DatePresentation.format($0, as: .dateShort) }
    }

    static func isTrivialDuplicateObservation(
        _ observation: FieldExplanationSource,
        step: FieldDecisionStep,
        entry: FieldLedgerEntry
    ) -> Bool {
        if let fields = observation.fields, !fields.isEmpty { return false }
        let row = entry.row
        if FieldLedgerEntry.isModeBindingObservation(
            observation, rowEntity: row?.entity, rowID: row?.recordID)
        {
            return true
        }
        let sameEntity =
            observation.entity?.entityKind == row?.entity
            && observation.entity?.entityId == row?.recordID
        guard sameEntity, observation.label == entry.title else { return false }
        if observation.value == .null { return true }
        let isGenericAssignment = step.reason == .assigned || step.reason == .notSet
        switch observation.value {
        case .string(let text):
            return isGenericAssignment || text == row?.trailing
        case .number(let number):
            return isGenericAssignment
                || row?.trailing.map { ValueFormat.number(number) == $0 || String(number) == $0 } ?? false
        case .bool:
            return isGenericAssignment
        default:
            return false
        }
    }
}

/// Renders one `FieldExplanationSource`'s field links and non-redundant facts.
private struct FieldExplanationSourceContent: View {
    let source: FieldExplanationSource
    let subjectKey: String

    var body: some View {
        if let share = AllocationShare.parse(source, index: 0) {
            AllocationShareInlineSummary(share: share)
        } else {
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
                if source.value != .null || source.entity == nil {
                    ExplanationEvidenceValue(
                        value: Self.facts(source.value, reference: source.entity?.entityId),
                        subjectKey: subjectKey
                    )
                    .font(.caption)
                }
            }
        }
    }

    static func facts(_ value: JSONValue, reference: String?) -> JSONValue {
        guard let reference, let object = value.objectValue else { return value }
        return .object(
            object.filter { key, field in
                key != "name" && !((key == "id" || key == "shortcode") && field.stringValue == reference)
            })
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
                            preferred: item.representations.flatMap { URL(string: $0.preferred) }
                                ?? URL(string: item.url),
                            surface: item.chosen ? .hero : .strip,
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
                    LoadingIndicator.spinner(label: "Loading image sources")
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
