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
        let accessibilityIdentifier: String?
        let perform: @MainActor () -> Void

        static func == (lhs: Action, rhs: Action) -> Bool {
            lhs.id == rhs.id
                && lhs.label == rhs.label
                && lhs.icon == rhs.icon
                && lhs.style == rhs.style
                && lhs.isBusy == rhs.isBusy
                && lhs.isDisabled == rhs.isDisabled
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
    /// Where the page's notice host sits for the current geometry.
    enum SlotPlacement: Equatable {
        /// Phone / narrow layout: directly under the title, before figures and facts.
        case underTitleBeforeFacts
        /// Wide iPad (trailing facts column) or Mac (`.inspector`): above the main column.
        case aboveMainColumn
    }

    static func slotPlacement(usesSideColumn: Bool, usesMacInspector: Bool) -> SlotPlacement {
        (usesSideColumn || usesMacInspector) ? .aboveMainColumn : .underTitleBeforeFacts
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
