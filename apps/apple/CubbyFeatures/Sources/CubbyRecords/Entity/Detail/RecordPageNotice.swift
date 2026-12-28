import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// A notice a record-page section wants drawn where the member sees it first: directly under
/// the title on iPhone (before figures and facts), and above the main column on wide iPad and
/// Mac. Drafts and state stay with the section that publishes the notice.
struct RecordPageNoticeItem: Identifiable, Equatable {
    enum Tone: Equatable {
        case warning
        case destructive
        case info
    }

    struct Action: Identifiable, Equatable {
        enum Style: Equatable {
            case primary
            case secondary
            case destructive
        }

        let id: String
        let label: String
        let icon: CubbyIcon?
        let style: Style
        let isBusy: Bool
        let isDisabled: Bool
        /// Command revision carried by the action (such as `RunCommand.revision`), included in
        /// equality so a poll that refreshes only the revision updates the notice's button.
        let revision: String?
        let accessibilityIdentifier: String?
        let perform: @MainActor () -> Void

        init(
            id: String,
            label: String,
            icon: CubbyIcon?,
            style: Style,
            isBusy: Bool,
            isDisabled: Bool,
            revision: String? = nil,
            accessibilityIdentifier: String?,
            perform: @escaping @MainActor () -> Void
        ) {
            self.id = id
            self.label = label
            self.icon = icon
            self.style = style
            self.isBusy = isBusy
            self.isDisabled = isDisabled
            self.revision = revision
            self.accessibilityIdentifier = accessibilityIdentifier
            self.perform = perform
        }

        static func == (lhs: Action, rhs: Action) -> Bool {
            lhs.id == rhs.id
                && lhs.label == rhs.label
                && lhs.icon == rhs.icon
                && lhs.style == rhs.style
                && lhs.isBusy == rhs.isBusy
                && lhs.isDisabled == rhs.isDisabled
                && lhs.revision == rhs.revision
                && lhs.accessibilityIdentifier == rhs.accessibilityIdentifier
        }
    }

    struct Handoff: Equatable {
        let label: String
        let target: WebHandoff.Target
    }

    let id: String
    let tone: Tone
    let title: String
    let message: String?
    let footnote: String?
    /// Exact text the notice already presents that may match the header's state reason.
    let stateReasonText: String?
    let actions: [Action]
    let handoff: Handoff?
    let accessibilityIdentifier: String?

    init(
        id: String,
        tone: Tone,
        title: String,
        message: String? = nil,
        footnote: String? = nil,
        stateReasonText: String? = nil,
        actions: [Action] = [],
        handoff: Handoff? = nil,
        accessibilityIdentifier: String? = nil
    ) {
        self.id = id
        self.tone = tone
        self.title = title
        self.message = message
        self.footnote = footnote
        self.stateReasonText = stateReasonText
        self.actions = actions
        self.handoff = handoff
        self.accessibilityIdentifier = accessibilityIdentifier
    }
}

/// Pure helpers shared by every planner-driven record page for notices, zero figures, and gaps.
enum RecordPageNotice {
    /// Builds page-level notices directly from record and report-batch data so warnings and Run
    /// notices stay visible on every tab and before their owning section mounts.
    @MainActor
    static func pageLevelNotices(
        descriptor: EntityDescriptor,
        row: EntityRow,
        reportBatch: ReportBatchModel?,
        runCommands: [RunCommand] = [],
        busyRunCommandID: String? = nil,
        onRunCommand: ((RunCommand) -> Void)? = nil
    ) -> [RecordPageNoticeItem] {
        switch descriptor.key {
        case .purchase:
            var notices: [RecordPageNoticeItem] = []
            for slot in [ReportSlot.purchaseReconciliation, .purchaseFinancialSettlement] {
                if let presentation = reportBatch?.presentation(for: slot) {
                    notices.append(contentsOf: raisedReportWarnings(slot: slot, in: presentation).notices)
                }
            }
            return notices
        case .run:
            return RunWorkPresentation.pageNotices(
                runID: row.id,
                in: row.raw,
                commands: runCommands,
                busyCommandID: busyRunCommandID,
                onCommand: onRunCommand)
        default:
            return []
        }
    }

    /// Merges page-level notices with any section-published notices, keeping page-level items first
    /// and deduplicating by notice `id`.
    static func merged(
        pageLevel: [RecordPageNoticeItem],
        sectionPublished: [RecordPageNoticeItem]
    ) -> [RecordPageNoticeItem] {
        guard !sectionPublished.isEmpty else { return pageLevel }
        var seen = Set(pageLevel.map(\.id))
        var result = pageLevel
        for item in sectionPublished where seen.insert(item.id).inserted {
            result.append(item)
        }
        return result
    }

    /// True when any published notice already gives the header's state reason in full, so the
    /// header status pill drops its duplicate trailing copy.
    static func suppressesHeaderReason(
        notices: [RecordPageNoticeItem],
        state: RecordState?
    ) -> Bool {
        guard
            let reason = state?.trailing?.trimmingCharacters(in: .whitespacesAndNewlines),
            !reason.isEmpty
        else { return false }
        return notices.contains { notice in
            guard
                let text = notice.stateReasonText?.trimmingCharacters(in: .whitespacesAndNewlines),
                !text.isEmpty
            else { return false }
            return text == reason
        }
    }

    /// Extracts strong warning `note` blocks from purchase reconciliation and settlement reports
    /// into page notices (matching web's `raiseWarnings` in `report-slot.tsx`) and strips them
    /// from the returned presentation so they are never repeated inside the section.
    static func raisedReportWarnings(
        slot: ReportSlot,
        in presentation: ReportPresentation
    ) -> (notices: [RecordPageNoticeItem], filtered: ReportPresentation) {
        var notices: [RecordPageNoticeItem] = []
        var keptBlocks: [ReportPresentation.Block] = []
        for (index, block) in presentation.blocks.enumerated() {
            if case .note(let text, tone: .warning, strong: true) = block {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { continue }
                notices.append(
                    RecordPageNoticeItem(
                        id: "\(slot.rawValue).warning.\(index)",
                        tone: .warning,
                        title: trimmed,
                        stateReasonText: trimmed,
                        accessibilityIdentifier: "recordPage.notice.\(slot.rawValue).\(index)"
                    ))
            } else {
                keptBlocks.append(block)
            }
        }
        return (notices, presentation.replacingBlocks(keptBlocks))
    }
}

/// One-line summary for folded facts sections, matching `apps/web/src/entity/entity-detail/page/folded-summary.tsx`.
enum RecordPageFoldedSummary {
    private static let maxFacts = 3

    static func factsSummary(
        descriptor: EntityDescriptor,
        row: EntityRow,
        fields: [String]
    ) -> String {
        factsSummaryIfRecorded(descriptor: descriptor, row: row, fields: fields) ?? "Nothing recorded"
    }

    /// Returns up to three recorded facts joined by ` · `, or nil when none of `fields` is
    /// recorded (matching web's `FoldedFactsSummary` with `none={null}` on `loadOnOpen` folds).
    static func factsSummaryIfRecorded(
        descriptor: EntityDescriptor,
        row: EntityRow,
        fields: [String]
    ) -> String? {
        var parts: [String] = []
        for key in fields {
            guard let field = descriptor.field(key),
                let text = factText(field: field, row: row)
            else { continue }
            parts.append("\(field.label) \(text)")
            if parts.count == maxFacts { break }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func factText(field: FieldDescriptor, row: EntityRow) -> String? {
        if field.displayApplicabilityRefusal(in: row.raw) != nil { return nil }
        if field.itemsPath != nil {
            let count = field.detailItems(in: row.raw).count
            return count > 0 ? ValueFormat.count(count) : nil
        }
        if field.reference?.multiple == true {
            let items = field.surfaceValue(in: row.raw, surface: "detail")?.arrayValue ?? []
            guard let first = items.first else { return nil }
            let firstName =
                first["name"]?.stringValue
                ?? first["label"]?.stringValue
                ?? first["id"]?.stringValue
                ?? first.stringValue
            guard let firstName, !firstName.isEmpty else { return nil }
            let rest = items.count - 1
            return rest > 0 ? "\(firstName) +\(ValueFormat.count(rest))" : firstName
        }
        if let reference = EntityFieldValue.reference(in: row.raw, field: field) {
            return RecordReference(reference).label
        }
        if let text = EntityFieldValue.text(in: row.raw, field: field, surface: "detail") {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty
                || trimmed.localizedCaseInsensitiveCompare("Not recorded") == .orderedSame
            {
                return nil
            }
            return trimmed
        }
        if let raw = field.surfaceValue(in: row.raw, surface: "detail"),
            let array = raw.arrayValue, !array.isEmpty
        {
            return ValueFormat.count(array.count)
        }
        return nil
    }
}

/// Web handoff for Vendor and VendorAccount "Mail coverage" in the header menu.
enum VendorMailCoverageHandoff {
    static func target(for key: EntityKey, rowID: String) -> WebHandoff.Target? {
        switch key {
        case .vendor:
            .route(path: "/system/sources", query: ["vendor": rowID])
        case .vendorAccount:
            .route(path: "/system/sources", query: ["account": rowID])
        default:
            nil
        }
    }
}

/// Shared figure context formatting for every record page.
enum RecordPageFigureFormatting {
    /// A context line made only of zeros ("Created 0 · Edited 0") says nothing a 0 figure did not.
    static func repeatsZero(value: String?, context: String) -> Bool {
        guard value?.trimmingCharacters(in: .whitespacesAndNewlines) == "0" else { return false }
        let hasZero = context.contains("0")
        let hasNonZeroDigit = context.contains { $0 >= "1" && $0 <= "9" }
        return hasZero && !hasNonZeroDigit
    }

    static func visibleContext(value: String?, context: String?) -> String? {
        guard let context, !context.isEmpty else { return nil }
        return repeatsZero(value: value, context: context) ? nil : context
    }
}

/// Shared quality-gap filtering for every record page.
enum RecordPageGaps {
    /// Checks not already drawn beside their evidence on screen. A section that sits folded,
    /// hidden in another tab, or absent from the plan does not count as in view.
    static func unshownChecks(
        failing: [DetailQualityModel.Check],
        page: RecordPageSpec,
        plan: DetailPagePlanner.Plan,
        activeTab: String,
        expandedFolds: Set<String>
    ) -> [DetailQualityModel.Check] {
        let drawnMain = RecordPageTabs.drawn(plan, page: page, tab: activeTab)
        var inView = Set<String>()
        for item in drawnMain {
            guard !item.hidden else { continue }
            if item.section.folded && !item.full && !expandedFolds.contains(item.section.id) {
                continue
            }
            inView.insert(item.section.id)
        }
        for section in plan.side {
            if section.folded && !expandedFolds.contains(section.id) {
                continue
            }
            inView.insert(section.id)
        }
        return failing.filter { check in
            guard let target = page.quality[check.id] else { return true }
            return !inView.contains(target.section)
        }
    }
}

// MARK: - SwiftUI Transport & Rendering

struct RecordPageNoticePreferenceKey: PreferenceKey {
    static let defaultValue: [RecordPageNoticeItem] = []

    static func reduce(value: inout [RecordPageNoticeItem], nextValue: () -> [RecordPageNoticeItem]) {
        value.append(contentsOf: nextValue())
    }
}

extension EnvironmentValues {
    /// True inside `RecordPageContent`, where section notices publish to the page's notice host
    /// rather than drawing inline inside the section.
    @Entry var hasRecordPageNoticeHost = false
}

extension View {
    /// Publishes notices to the record page's top notice slot (directly under the title on iPhone,
    /// above the main column on wide iPad and Mac). Outside a record page, draws them in place.
    func recordPageNotices(_ items: [RecordPageNoticeItem]) -> some View {
        modifier(RecordPageNoticesModifier(items: items))
    }
}

private struct RecordPageNoticesModifier: ViewModifier {
    let items: [RecordPageNoticeItem]
    @Environment(\.hasRecordPageNoticeHost) private var hasHost

    func body(content: Content) -> some View {
        if hasHost {
            content.preference(key: RecordPageNoticePreferenceKey.self, value: items)
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                if !items.isEmpty {
                    RecordPageNoticeStack(notices: items)
                }
                content
            }
        }
    }
}

/// Renders one or more published record-page notices with their inline actions.
struct RecordPageNoticeStack: View {
    let notices: [RecordPageNoticeItem]

    var body: some View {
        if !notices.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                ForEach(notices) { notice in
                    RecordPageNoticeCard(notice: notice)
                }
            }
            .accessibilityIdentifier("recordPage.notices")
        }
    }
}

private struct RecordPageNoticeCard: View {
    let notice: RecordPageNoticeItem

    private var accentColor: Color {
        switch notice.tone {
        case .destructive: CubbyTokens.destructive
        case .warning: CubbyTokens.warningInk
        case .info: CubbyTokens.info
        }
    }

    private var surfaceColor: Color {
        switch notice.tone {
        case .destructive: CubbyTokens.destructiveSurface
        case .warning: CubbyTokens.warningSurface
        case .info: CubbyTokens.surface
        }
    }

    private var icon: CubbyIcon {
        switch notice.tone {
        case .destructive, .warning: .warning
        case .info: .info
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Label(notice.title, icon: icon)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(accentColor)
                .fixedSize(horizontal: false, vertical: true)
            if let message = notice.message, !message.isEmpty {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foreground)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            if !notice.actions.isEmpty {
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    ForEach(notice.actions) { action in
                        actionButton(action)
                    }
                }
                .padding(.top, CubbyTokens.Space.xs)
            }
            if let handoff = notice.handoff {
                OpenOnWebButton(target: handoff.target, label: handoff.label)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(CubbyTokens.interaction)
                    .padding(.top, CubbyTokens.Space.xs)
            }
            if let footnote = notice.footnote, !footnote.isEmpty {
                Text(footnote)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .fill(surfaceColor)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .strokeBorder(accentColor.opacity(0.28), lineWidth: CubbyTokens.hairlineWidth)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(notice.accessibilityIdentifier ?? "recordPage.notice.\(notice.id)")
    }

    @ViewBuilder
    private func actionButton(_ action: RecordPageNoticeItem.Action) -> some View {
        Button {
            action.perform()
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                if let icon = action.icon {
                    Image(icon)
                        .imageScale(.small)
                        .accessibilityHidden(true)
                }
                Text(action.label)
                    .font(.footnote.weight(.semibold))
                    .lineLimit(1)
                if action.isBusy {
                    LoadingIndicator(label: action.label)
                }
            }
            .frame(minHeight: 28)
        }
        .buttonStyle(.borderedProminent)
        .tint(tint(for: action.style))
        .foregroundStyle(foreground(for: action.style))
        .disabled(action.isDisabled)
        .accessibilityIdentifier(action.accessibilityIdentifier ?? "recordPage.notice.action.\(action.id)")
    }

    private func tint(for style: RecordPageNoticeItem.Action.Style) -> Color {
        switch style {
        case .primary: CubbyTokens.cta
        case .secondary: CubbyTokens.surface
        case .destructive: CubbyTokens.destructive
        }
    }

    private func foreground(for style: RecordPageNoticeItem.Action.Style) -> Color {
        switch style {
        case .primary, .destructive: CubbyTokens.onAccent
        case .secondary: CubbyTokens.interaction
        }
    }
}
