import CubbyKitCore
import SwiftUI

/// The one compact status primitive. It always spells its meaning in words as well as colour, in
/// three voices:
///
/// - **condition** (`text:tone:`): a semantic hairline over a quiet tint, led by its glyph.
///   Category options keep foreground ink with a matching tint. Domain identity is a separate mark.
/// - **state** (`state:`): one record state, drawn the same on a list row, a batch row and the
///   detail header. Needs You is a citron pill with dark ink; stalled and failed are tinted pills;
///   running, queued, paused, done and ended are a mark and a label.
/// - **kind** (`kind:`): what kind of record this is, as a quiet well-filled tag with its glyph.
package struct StatusPill: View {
    package enum Tone {
        case neutral
        case positive
        case warning
        case destructive
        case signal
        case urgency
        case proposal

        package var color: Color {
            switch self {
            case .neutral: CubbyTokens.graphiteSecondary
            case .positive: CubbyTokens.positive
            case .warning: CubbyTokens.warning
            case .destructive: CubbyTokens.destructive
            case .signal: CubbyTokens.signal
            case .urgency: CubbyTokens.urgency
            case .proposal: CubbyTokens.proposalBorder
            }
        }
    }

    package enum Size { case row, header }

    private enum Voice {
        case condition(text: String, tone: Tone, color: Color?, symbol: CubbyIcon?, category: Bool)
        case state(RecordState, size: Size, trailing: String??)
        case kind(LabeledOption)
    }

    private let voice: Voice

    /// A condition in words and colour.
    package init(
        text: String, tone: Tone = .neutral, color: Color? = nil, symbol: CubbyIcon? = nil,
        category: Bool = false
    ) {
        voice = .condition(text: text, tone: tone, color: color, symbol: symbol, category: category)
    }

    /// A declared option's pill, or nil when its colour has no adaptive asset.
    package init?(text: String, option: LabeledOption) {
        guard let color = CubbyTokens.optionColor(option.color) else { return nil }
        self.init(
            text: text, color: color, symbol: option.glyph,
            category: option.role == "category")
    }

    /// One record state. `trailing` replaces the state's own reason or wait; `.some(nil)` hides it.
    package init(state: RecordState, size: Size = .row, trailing: String?? = nil) {
        voice = .state(state, size: size, trailing: trailing)
    }

    /// What kind of record this is (`presentation.kind`). It names the kind; colour is not used.
    package init(kind: LabeledOption) {
        voice = .kind(kind)
    }

    package var body: some View {
        switch voice {
        case .condition(let text, let tone, let color, let symbol, let category):
            ConditionPill(
                text: text, tone: tone, ink: color ?? tone.color, symbol: symbol, category: category,
                isNeutral: category || (color == nil && tone == .neutral))
        case .state(let state, let size, let trailing):
            StatePill(state: state, size: size, trailing: trailing)
        case .kind(let option):
            KindPill(option: option)
        }
    }
}

private struct ConditionPill: View {
    let text: String
    let tone: StatusPill.Tone
    let ink: Color
    let symbol: CubbyIcon?
    let category: Bool
    let isNeutral: Bool

    private var isSolidSignal: Bool { tone == .signal && !category }

    private var foreground: Color {
        if isSolidSignal { return CubbyTokens.signalInk }
        if tone == .proposal && !category { return CubbyTokens.foreground }
        if isNeutral { return CubbyTokens.foreground }
        return ink.mix(with: CubbyTokens.foreground, by: 0.35, in: .device)
    }

    private var fill: Color {
        if isSolidSignal { return CubbyTokens.signal }
        if tone == .urgency && !category { return CubbyTokens.urgencySurface }
        if tone == .proposal && !category { return CubbyTokens.proposalSurface }
        return ink.opacity(category ? 0.12 : (isNeutral ? 0.06 : 0.1))
    }

    private var stroke: Color {
        if isSolidSignal { return .clear }
        if tone == .proposal && !category { return CubbyTokens.proposalBorder }
        return ink.opacity(isNeutral ? 0.3 : 0.45)
    }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            if let symbol {
                Image(symbol)
                    .imageScale(.small)
                    .foregroundStyle(isSolidSignal ? CubbyTokens.signalInk : ink)
                    .accessibilityHidden(true)
            }
            Text(text)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(foreground)
        .padding(.horizontal, CubbyTokens.Space.sm)
        .padding(.vertical, CubbyTokens.Space.xs)
        .background(Capsule().fill(fill))
        .overlay(
            Capsule().strokeBorder(stroke, lineWidth: CubbyTokens.hairlineWidth)
        )
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct StatePill: View {
    let state: RecordState
    let size: StatusPill.Size
    let trailing: String??

    private var trailingText: String? { trailing ?? state.trailing }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(spacing: CubbyTokens.Space.sm) {
                main
                if let trailingText {
                    Text(trailingText)
                        .font(size == .header ? .subheadline : .caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(size == .header ? nil : 1)
                        .fixedSize(horizontal: false, vertical: size == .header)
                        .truncationMode(.tail)
                }
            }
            if size == .header, let jobs = state.jobs {
                Text("Live jobs: \(jobs)").font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var main: some View {
        let font = size == .header ? Font.subheadline.weight(.semibold) : Font.caption.weight(.semibold)
        switch state.role {
        case .needs:
            pill(fill: CubbyTokens.Work.needs, ink: CubbyTokens.Work.needsInk, font: font) {
                // A square, so it never differs from the round marks by colour alone.
                // token-ok: micro-geometry corner radius smaller than chip token
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(CubbyTokens.Work.needsInk).frame(width: 7, height: 7)
            }
        case .stalled:
            pill(
                fill: CubbyTokens.warningSurface, ink: CubbyTokens.warningInk, font: font
            ) {
                Image(.warning).symbolVariant(.fill).imageScale(.small)
            }
        case .failed:
            pill(fill: CubbyTokens.destructiveSurface, ink: CubbyTokens.Work.failed, font: font) {
                Image(.close).imageScale(.small).fontWeight(.bold)
            }
        case .running, .queued, .paused, .done, .ended:
            HStack(spacing: CubbyTokens.Space.xs) {
                mark
                Text(state.label).foregroundStyle(labelColor)
            }
            .font(size == .header ? .subheadline.weight(.medium) : .caption.weight(.medium))
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var mark: some View {
        switch state.role {
        case .paused:
            Image(.pause).symbolVariant(.fill).imageScale(.small).foregroundStyle(CubbyTokens.Work.paused)
        case .queued:
            Circle().strokeBorder(CubbyTokens.Work.queued, lineWidth: 1.5).frame(width: 8, height: 8)
        default:
            Circle().fill(labelColor).frame(width: 8, height: 8)
        }
    }

    private var labelColor: Color {
        switch state.role {
        case .running: CubbyTokens.Work.running
        case .done: CubbyTokens.Work.done
        default: CubbyTokens.graphiteSecondary
        }
    }

    private func pill<Mark: View>(
        fill: Color, ink: Color, font: Font, @ViewBuilder mark: () -> Mark
    ) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            mark()
            Text(state.label)
        }
        .font(font)
        .foregroundStyle(ink)
        .padding(.horizontal, size == .header ? 9 : 7)
        .padding(.vertical, size == .header ? 3 : 2)
        .background(Capsule().fill(fill))
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct KindPill: View {
    let option: LabeledOption

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            if let symbol = option.glyph {
                Image(symbol).imageScale(.small).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            Text(option.label)
        }
        .font(.caption.weight(.medium))
        .padding(.horizontal, CubbyTokens.Space.sm)
        .padding(.vertical, CubbyTokens.Space.xs)
        .background(Capsule().fill(CubbyTokens.well))
        .overlay(Capsule().strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// The kind option's declared explanation, folded behind one line: what it targets and leaves
/// out, its effects, dependencies, cost and recovery.
package struct KindExplanation: View {
    package let option: LabeledOption
    package let explanation: OptionExplanation

    package init(option: LabeledOption, explanation: OptionExplanation) {
        self.option = option
        self.explanation = explanation
    }

    package var body: some View {
        DisclosureGroup("About \(option.label)") {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                fact("Works on", explanation.targets)
                fact("Leaves out", explanation.exclusions)
                fact("Effects", explanation.effects)
                fact("Needs", explanation.dependencies)
                fact("Cost", explanation.cost)
                fact("Recovery", explanation.recovery)
            }
            .padding(.top, CubbyTokens.Space.xs)
        }
        .font(.subheadline)
    }

    private func fact(_ label: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label).font(.cubbyLabel).foregroundStyle(.secondary)
            Text(text).font(.subheadline).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}

package extension View {
    /// A quiet sentence-case label above a region. Pair with 8pt of spacing below it; that gap is
    /// the caller's, so the label sits in a stack, a list header, or a tray without fighting insets.
    func cubbyEyebrow() -> some View {
        self
            .font(.cubbyLabel)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .textCase(nil)
    }
}
