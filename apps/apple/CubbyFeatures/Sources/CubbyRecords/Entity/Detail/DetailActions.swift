import CubbyAPISupport
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

// MARK: - Action bar

/// Up to four tiles under the hero (`ActionPlacement.actionBar`): declared quick actions filled,
/// then routine verbs, flows and quick fields tonal. An unavailable tile stays dimmed and says why
/// when tapped. Destructive verbs never appear here. iPhone and iPad draw equal-width touch tiles;
/// Mac draws content-sized native buttons in one leading row, wrapping to a column only when the
/// labels do not fit, so a window-wide bar never outweighs the record's facts.
struct DetailActionBar: View {
    let entity: EntityKey
    let actions: [PlacedAction]
    var busy = false
    let perform: (PlacedAction) -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var unavailableReason: String?

    var body: some View {
        if !actions.isEmpty {
            tiles
                .alert(
                    unavailableReason ?? "",
                    isPresented: Binding(
                        get: { unavailableReason != nil }, set: { if !$0 { unavailableReason = nil } })
                ) { Button("OK") {} }
        }
    }

    @ViewBuilder
    private var tiles: some View {
        #if os(macOS)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    ForEach(actions) { action in tile(action) }
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    ForEach(actions) { action in tile(action) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        #else
            let layout =
                dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: CubbyTokens.Space.sm))
                : AnyLayout(HStackLayout(spacing: CubbyTokens.Space.sm))
            layout {
                ForEach(actions) { action in tile(action) }
            }
        #endif
    }

    @ViewBuilder
    private func tile(_ action: PlacedAction) -> some View {
        let button = Button {
            if action.enabled { perform(action) } else { unavailableReason = action.reason ?? "Unavailable" }
        } label: {
            #if os(macOS)
                // A filled action keeps the prominent style's own label colour: a hardcoded canvas
                // ink vanished on the grey bezel of an inactive window and in dark mode.
                if action.prominence == .filled {
                    Label(action.label, systemImage: action.symbol)
                } else {
                    Label(action.label, systemImage: action.symbol).foregroundStyle(.tint)
                }
            #else
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Image(systemName: action.symbol)
                        Text(action.label)
                    }
                    .fixedSize()
                    if actions.count <= 2 || dynamicTypeSize.isAccessibilitySize {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            Image(systemName: action.symbol)
                            Text(action.label).multilineTextAlignment(.center)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    } else {
                        VStack(spacing: 2) {
                            Image(systemName: action.symbol)
                            Text(action.label).multilineTextAlignment(.center)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 24)
            #endif
        }
        .opacity(action.enabled ? 1 : 0.45)
        .disabled(busy && action.enabled)
        .accessibilityHint(action.enabled ? "" : (action.reason ?? "Unavailable"))
        .accessibilityValue(action.enabled ? "" : "Unavailable")
        .accessibilityIdentifier("detail.\(entity.rawValue).bar.\(action.id)")
        #if os(macOS)
            .help(action.reason ?? action.label)
        #endif
        #if os(macOS)
            if action.prominence == .filled {
                // The filled verb is the CTA, as on iOS: forest in Light, Warm Bone in Warm Dark,
                // with `onAccent` ink so the label keeps contrast on the light dark-mode fill.
                button.buttonStyle(.borderedProminent).tint(CubbyTokens.cta)
                    .foregroundStyle(CubbyTokens.onAccent)
            } else {
                button.buttonStyle(.bordered)
            }
        #else
            button.buttonStyle(DetailActionTileStyle(filled: action.prominence == .filled))
        #endif
    }
}

#if os(iOS)
    /// A Sunroom action tile: the filled verb is the forest (Warm Dark Warm Bone) call to action with
    /// `onAccent` ink; tonal verbs are sheets with a hairline and link-blue glyphs. Both keep the
    /// 44pt target on the control radius, so the bar reads as part of the record, not a banner.
    private struct DetailActionTileStyle: ButtonStyle {
        let filled: Bool

        func makeBody(configuration: Configuration) -> some View {
            let shape = RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
            configuration.label
                .font(.footnote.weight(.semibold))
                .foregroundStyle(filled ? CubbyTokens.onAccent : CubbyTokens.interaction)
                .padding(.horizontal, CubbyTokens.Space.xs)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background(filled ? CubbyTokens.cta : CubbyTokens.surface, in: shape)
                .overlay(
                    shape.strokeBorder(
                        filled ? Color.clear : CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                )
                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
                .opacity(configuration.isPressed ? 0.75 : 1)
                .animation(.snappy(duration: 0.12), value: configuration.isPressed)
        }
    }
#endif

// MARK: - Menu items

/// One placed action as a menu item: dimmed with the server's reason as its subtitle when
/// unavailable, destructive role for destructive verbs.
struct PlacedActionMenuItem: View {
    let entity: EntityKey
    let action: PlacedAction
    let perform: (PlacedAction) -> Void

    var body: some View {
        Button(role: action.isDestructive ? .destructive : nil) {
            perform(action)
        } label: {
            Label {
                Text(action.label)
                if !action.enabled, let reason = action.reason { Text(reason) }
            } icon: {
                Image(systemName: action.symbol)
            }
        }
        .disabled(!action.enabled)
        .accessibilityIdentifier("detail.\(entity.rawValue).more.\(action.id)")
    }
}

// MARK: - Row command on nested relation rows

/// A related record's `list.rowCommand` beside its relation row, outside the row's link (a
/// subtask's Done). Kept, dimmed, while unavailable so rows stay aligned.
struct RelationRowCommand: View {
    let entity: EntityKey
    let row: EntityRow
    let onChanged: () -> Void

    @Environment(AppModel.self) private var appModel
    @State private var presenter: RecordActionPresenter?

    var body: some View {
        if let command = ActionPlacement(entity: EntityCatalog[entity], row: row).rowCommand,
            case .plan(let plan) = command.kind
        {
            Button {
                presenter?.start(plan, row: row, appModel: appModel) { _, _ in onChanged() }
            } label: {
                RowCommandGlyph(action: command)
            }
            .buttonStyle(.borderless)
            .disabled(!command.enabled || presenter?.isBusy == true)
            .accessibilityLabel(command.label)
            .accessibilityValue(command.isApplied ? "Done" : "")
            .accessibilityHint(RowCommandGlyph.hint(command))
            .accessibilityIdentifier("relation.command.\(entity.rawValue).\(row.id)")
            .recordActionPresentation(
                presenter, onFinished: { _, _ in onChanged() }, onEditorSaved: onChanged
            )
            .onAppear {
                if presenter == nil { presenter = RecordActionPresenter(entity: entity, showsNotice: false) }
            }
        }
    }
}

// MARK: - Mac menu commands

/// The focused record's commands for the menu bar: Edit (⌘E), Delete (⌘⌫, confirmed) and the
/// Actions menu of its placed verbs with availability.
package struct RecordCommandActions {
    package let title: String
    package let edit: (() -> Void)?
    package let delete: PlacedAction?
    package let actions: [PlacedAction]
    package let perform: (PlacedAction) -> Void
    /// Switches the record between Summary and Full Record (View menu, ⇧⌘L).
    package var toggleLens: (() -> Void)? = nil
    /// The menu item's title for the lens the record is not showing.
    package var lensToggleTitle: String? = nil
}

package extension FocusedValues {
    @Entry var recordCommands: RecordCommandActions?
}
