import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Compact Trace section on record detail: the ordered steps of where the record came from.
/// Loads lazily when Full Record mounts, renders returned evidence or steps under the Trace
/// header, and keeps load failures inline without breaking the rest of the record.
struct DetailTraceSection: View {
    let model: RecordTraceModel?
    let onRetry: @MainActor () async -> Void

    @State private var expanded = false
    @Environment(\.locale) private var locale

    var body: some View {
        Section {
            if let model {
                if !model.hasLoaded, model.errorMessage == nil {
                    LoadingIndicator(label: "Tracing…")
                } else {
                    if let error = model.errorMessage {
                        InlineLoadFailure(message: error, isRetrying: model.isLoading, retry: onRetry)
                    }
                    if let evidence = model.purchaseEvidence {
                        PurchaseTraceEvidenceView(evidence: evidence, locale: locale)
                    }
                    if !model.steps.isEmpty {
                        traceStack(model: model)
                    }
                }
            } else {
                LoadingIndicator(label: "Tracing…")
            }
        } header: {
            Text("Trace").detailContentsHeader()
        }
        .accessibilityIdentifier("detail.trace")
        .onChange(of: model?.subject) { _, _ in
            expanded = false
        }
    }

    @ViewBuilder
    private func traceStack(model: RecordTraceModel) -> some View {
        let rows = RecordTracePresentation.displayRows(
            for: model.steps, compactRows: model.compactRows, expanded: expanded)
        let hiddenCount = model.foldHiddenCount
        let showsInferredNote = rows.contains { row in
            if case .step(let step) = row { return step.isInferred }
            return false
        }

        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { position, row in
                let incoming: RecordTraceStep.Connector =
                    position == 0 ? .none : row.incomingConnector
                let outgoing: RecordTraceStep.Connector =
                    position == rows.count - 1 ? .none : rows[position + 1].incomingConnector
                switch row {
                case .step(let step):
                    TraceStepRow(
                        step: step,
                        incoming: incoming,
                        outgoing: outgoing,
                        locale: locale
                    )
                case .fold(let count, let label):
                    TraceFoldRow(
                        hiddenCount: count,
                        label: label ?? "+\(count) more",
                        incoming: incoming,
                        outgoing: outgoing
                    ) {
                        expanded = true
                    }
                }
            }

            if hiddenCount > 0, expanded {
                Button("Show fewer") {
                    expanded = false
                }
                .buttonStyle(.borderless)
                .font(.caption.weight(.medium))
                .foregroundStyle(CubbyTokens.interaction)
                .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                .contentShape(Rectangle())
                .accessibilityIdentifier("detail.trace.showFewer")
            }

            if showsInferredNote {
                Text("A dashed line is a link Cubby worked out, not one it recorded.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, CubbyTokens.Space.xs)
            }
        }
    }
}

private struct PurchaseTraceEvidenceView: View {
    let evidence: RecordTracePurchaseEvidence
    let locale: Locale

    var body: some View {
        if !evidence.intake.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Intake timing").font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
                if let elapsed = evidence.elapsed {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        if let ms = elapsed.emailToBookedMs {
                            elapsedTime("Original email to booking", milliseconds: ms)
                        }
                        if let ms = elapsed.captureToBookedMs {
                            elapsedTime("Capture to booking", milliseconds: ms)
                        }
                        link(
                            entity: elapsed.email.entity, id: elapsed.email.shortcode,
                            title: elapsed.email.label)
                    }
                }
                ForEach(evidence.intake, id: \.self) { moment in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        timestamp(moment.label, at: moment.at)
                        if moment.kind != .purchaseBooked {
                            link(
                                entity: moment.record.entity, id: moment.record.shortcode,
                                title: moment.record.label)
                        }
                    }
                }
            }
            .accessibilityIdentifier("detail.trace.intake")
        }

        if !evidence.catalog.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Product catalog").font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
                ForEach(evidence.catalog, id: \.product.shortcode) { entry in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        link(
                            entity: entry.product.entity, id: entry.product.shortcode,
                            title: entry.product.label)
                        Text(entry.label).font(.caption.weight(.medium))
                        if entry.missingIdentifier {
                            Text("Catalog ID missing").font(.caption).foregroundStyle(
                                CubbyTokens.graphiteSecondary)
                        }
                        if let reason = entry.reason {
                            Text(reason).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        if let at = entry.attemptedAt {
                            timestamp("Last attempt", at: at)
                        } else if let at = entry.requestedAt {
                            timestamp("Requested", at: at)
                        }
                        if let at = entry.dueAt {
                            timestamp("Due for lookup or recovery", at: at)
                        }
                        if let research = entry.research {
                            Text("\(research.label) · \(research.status)").font(.caption.weight(.medium))
                            timestamp("Run created", at: research.at)
                            link(
                                entity: research.run.entity, id: research.run.shortcode,
                                title: research.run.label)
                        }
                    }
                }
            }
            .accessibilityIdentifier("detail.trace.catalog")
        }
    }

    private func elapsedTime(_ label: String, milliseconds: Int) -> some View {
        let duration = RunFieldPresentation.formatDuration(seconds: Double(milliseconds) / 1000)
        return Text("\(label) · \(duration)").font(.caption)
    }

    private func timestamp(_ label: String, at date: Date) -> some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
            Text(label)
            Text(DatePresentation.timestamp(date, locale: locale).exact)
                .monospacedDigit()
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .font(.caption)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func link(entity: String, id: String, title: String) -> some View {
        if let key = EntityKey(rawValue: entity), key.nativeActions.contains(.get) {
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            let name =
                trimmed.isEmpty || trimmed.caseInsensitiveCompare(id) == .orderedSame
                ? nil : trimmed
            RecordReferenceLink(
                ref: RecordReference(entity: key, id: id, title: name), style: .inline, showsMark: true
            )
            .font(.caption)
        }
    }
}

private struct TraceStepRow: View {
    let step: RecordTraceStep
    let incoming: RecordTraceStep.Connector
    let outgoing: RecordTraceStep.Connector
    let locale: Locale

    private static var railWidth: CGFloat { 14 }

    var body: some View {
        let dateDisplay = step.at.map {
            DatePresentation.timestamp($0, compact: true, locale: locale)
        }
        let voiceOverDate = step.at.map {
            DatePresentation.format($0, as: .dateShort, locale: locale)
        }
        let sentence = RecordTracePresentation.accessibilitySentence(
            for: step, dateText: voiceOverDate)

        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            titleRow(dateDisplay: dateDisplay)

            if step.metadataLine != nil || step.isInferred {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    if let meta = step.metadataLine {
                        Text(meta)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if step.isInferred {
                        StatusPill(text: "Inferred", tone: .neutral, symbol: .notStarted)
                    }
                }
            }

            if !step.links.isEmpty {
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    ForEach(step.links) { item in
                        linkedView(for: item)
                    }
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .padding(.leading, Self.railWidth + CubbyTokens.Space.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(alignment: .topLeading) {
            TraceRail(
                marker: step.isInferred ? .hollow : .filled,
                incoming: incoming,
                outgoing: outgoing,
                width: Self.railWidth
            )
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(sentence)
        .modifier(TraceStepLinkAccessibilityActions(links: step.links))
        .accessibilityIdentifier("detail.trace.step.\(step.key)")
    }

    @ViewBuilder
    private func titleRow(dateDisplay: DatePresentation?) -> some View {
        if let dateDisplay {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(step.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: CubbyTokens.Space.xs)
                    Text(dateDisplay.absolute)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .fixedSize(horizontal: true, vertical: false)
                        .help(dateDisplay.exact)
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(step.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(dateDisplay.absolute)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .help(dateDisplay.exact)
                }
            }
        } else {
            Text(step.label)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private func linkedView(for item: RecordTraceLinkedItem) -> some View {
        if item.isRoutable, let entity = item.entity {
            RecordReferenceLink(
                ref: RecordReference(
                    entity: entity,
                    id: item.shortcode,
                    title: item.rawTitle
                ),
                style: .inline,
                showsMark: true
            )
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
            .contentShape(Rectangle())
        } else {
            Text(item.displayLabel)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct TraceFoldRow: View {
    let hiddenCount: Int
    let label: String
    let incoming: RecordTraceStep.Connector
    let outgoing: RecordTraceStep.Connector
    let onExpand: () -> Void

    private static var railWidth: CGFloat { 14 }

    var body: some View {
        Button(label, action: onExpand)
            .buttonStyle(.borderless)
            .font(.subheadline)
            .foregroundStyle(CubbyTokens.interaction)
            .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget, alignment: .leading)
            .contentShape(Rectangle())
            .padding(.leading, Self.railWidth + CubbyTokens.Space.sm)
            .background(alignment: .topLeading) {
                TraceRail(
                    marker: .dash,
                    incoming: incoming,
                    outgoing: outgoing,
                    width: Self.railWidth
                )
            }
            .accessibilityLabel(
                "Show \(hiddenCount) earlier \(hiddenCount == 1 ? "step" : "steps")"
            )
            .accessibilityIdentifier("detail.trace.fold")
    }
}

/// Exposes routable record/run links on a combined VoiceOver step as named accessibility actions.
private struct TraceStepLinkAccessibilityActions: ViewModifier {
    let links: [RecordTraceLinkedItem]
    @Environment(AppModel.self) private var appModel: AppModel?

    private var routable: [(entity: EntityKey, item: RecordTraceLinkedItem)] {
        links.compactMap { item in
            guard item.isRoutable, let entity = item.entity else { return nil }
            return (entity, item)
        }
    }

    func body(content: Content) -> some View {
        let targets = routable
        content
            .modifier(OptionalTraceOpenAction(target: targets.first, appModel: appModel))
            .modifier(
                OptionalTraceOpenAction(
                    target: targets.count > 1 ? targets[1] : nil, appModel: appModel))
    }
}

private struct OptionalTraceOpenAction: ViewModifier {
    let target: (entity: EntityKey, item: RecordTraceLinkedItem)?
    let appModel: AppModel?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let target {
            content.accessibilityAction(named: "Open \(target.item.displayLabel)") {
                appModel?.navigator.openRecord(
                    RecordSelection(key: target.entity, id: target.item.shortcode))
            }
        } else {
            content
        }
    }
}

private struct TraceRail: View {
    enum Marker { case filled, hollow, dash }

    let marker: Marker
    let incoming: RecordTraceStep.Connector
    let outgoing: RecordTraceStep.Connector
    let width: CGFloat

    var body: some View {
        VStack(spacing: 0) {
            connectorView(incoming)
                .frame(height: 10)
            markerView
                .frame(width: width, height: 10)
            connectorView(outgoing)
                .frame(maxHeight: .infinity)
        }
        .frame(width: width)
        .frame(maxHeight: .infinity, alignment: .top)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var markerView: some View {
        switch marker {
        case .filled:
            Circle()
                .fill(CubbyTokens.foreground)
                .frame(width: 8, height: 8)
        case .hollow:
            Circle()
                .fill(CubbyTokens.surface)
                .overlay {
                    Circle().strokeBorder(CubbyTokens.hairlineStrong, lineWidth: 1.5)
                }
                .frame(width: 8, height: 8)
        case .dash:
            Capsule()
                .fill(CubbyTokens.hairlineStrong)
                .frame(width: 8, height: 1.5)
        }
    }

    @ViewBuilder
    private func connectorView(_ connector: RecordTraceStep.Connector) -> some View {
        switch connector {
        case .none:
            Color.clear.frame(width: 1)
        case .solid:
            VerticalRailLine()
                .stroke(CubbyTokens.hairline, lineWidth: 1)
                .frame(width: 1)
        case .dashed:
            VerticalRailLine()
                .stroke(
                    CubbyTokens.hairlineStrong,
                    style: StrokeStyle(lineWidth: 1, dash: [3, 3])
                )
                .frame(width: 1)
        }
    }
}

private nonisolated struct VerticalRailLine: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.midX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
        return path
    }
}
