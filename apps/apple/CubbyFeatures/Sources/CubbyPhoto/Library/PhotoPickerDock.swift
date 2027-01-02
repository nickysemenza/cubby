import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// The picker's one floating bar. With nothing selected it filters the grid (New · Suggested ·
/// In Cubby · All), led by a chip for a photo run in progress. With a selection it becomes the
/// action bar: clear, count, any wait or reason inline, and the mode's one action. A refused tap
/// past the limit pulses it.
struct PhotoPickerDock: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let model: PhotoPickerModel
    let canAct: Bool
    let onAct: () -> Void
    let onOpenRun: (PhotoImportRunFlow) -> Void

    var body: some View {
        let selection = model.selection
        let reduceMotion = reduceMotion
        Group {
            if selection.isEmpty || model.mode.commitsOnTap {
                filterBar
            } else {
                selectionBar(count: selection.count)
            }
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.bottom, CubbyTokens.Space.sm)
        .keyframeAnimator(initialValue: 1.0, trigger: model.limitPulse) { content, scale in
            content.scaleEffect(reduceMotion ? 1 : scale)
        } keyframes: { _ in
            SpringKeyframe(1.04, duration: 0.12)
            SpringKeyframe(1.0, duration: 0.25)
        }
        .sensoryFeedback(.warning, trigger: model.limitPulse)
        .onChange(of: model.limitPulse) { old, new in
            guard new > old else { return }
            AccessibilityNotification.Announcement("Selection limit of \(model.mode.limit) reached.").post()
        }
    }

    // MARK: Filter

    private var runFlow: PhotoImportRunFlow? {
        guard model.mode.isLibrary else { return nil }
        return appModel.photoImportFlows.first {
            $0.hasPendingWork || $0.needsAttention || $0.session.phase == .complete
        }
    }

    @ViewBuilder private var filterBar: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(spacing: CubbyTokens.Space.xs) {
                if let runFlow { runChip(runFlow) }
                PhotoScopeControl(model: model)
            }
        } else {
            HStack(spacing: CubbyTokens.Space.sm) {
                if let runFlow { runChip(runFlow) }
                PhotoScopeControl(model: model)
            }
        }
    }

    private func runChip(_ runFlow: PhotoImportRunFlow) -> some View {
        Button {
            onOpenRun(runFlow)
        } label: {
            Label(runFlow.needsAttention ? "Run needs you" : "Photo run", icon: .run)
                .font(.subheadline.weight(.medium))
                .padding(.horizontal, CubbyTokens.Space.sm)
                .frame(minHeight: CubbyTokens.touchTarget)
        }
        .buttonStyle(.plain)
        .foregroundStyle(runFlow.needsAttention ? CubbyTokens.warningInk : CubbyTokens.interaction)
        .glassEffect(.regular.interactive(), in: .capsule)
        .accessibilityIdentifier("photos.dock.run")
    }

    // MARK: Selection

    @ViewBuilder private func selectionBar(count: Int) -> some View {
        let clearButton = Button {
            model.cancelPreparation()
            model.clearSelection()
        } label: {
            Image(.close)
                .font(.body.weight(.semibold))
                .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear selection")
        .accessibilityIdentifier("photos.dock.clear")

        let summary = VStack(alignment: .leading, spacing: 0) {
            Text("\(count) selected")
                .font(.subheadline.weight(.semibold))
                .monospacedDigit()
            if let hint {
                Text(hint)
                    .font(.caption)
                    .foregroundStyle(model.message == nil ? .secondary : CubbyTokens.destructive)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)

        let primaryButton = Button(actionTitle(count: count), action: onAct)
            .buttonStyle(.cubby(.primary, fullWidth: dynamicTypeSize.isAccessibilitySize))
            .disabled(!canAct || model.isPreparing)
            .accessibilityIdentifier(actionIdentifier)

        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    clearButton
                    summary
                    if model.isPreparing { LoadingIndicator.spinner(label: "Opening photos") }
                }
                primaryButton
            }
            .padding(CubbyTokens.Space.sm)
            .glassEffect(.regular, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
        } else {
            HStack(spacing: CubbyTokens.Space.sm) {
                clearButton
                summary
                if model.isPreparing { LoadingIndicator.spinner(label: "Opening photos") }
                primaryButton
            }
            .padding(.leading, CubbyTokens.Space.xs)
            .padding(.trailing, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .glassEffect(.regular, in: .capsule)
        }
    }

    private var hint: String? {
        if let message = model.message { return message }
        if model.isPreparing { return "Opening photos…" }
        if model.selection.count >= model.mode.limit, model.mode.limit > 1 {
            return "Limit \(model.mode.limit)"
        }
        return nil
    }

    private func actionTitle(count: Int) -> String {
        switch model.mode {
        case .library: "Assign"
        case .attach: count == 1 ? "Add photo" : "Add \(count) photos"
        case .selectOnly: count == 1 ? "Choose photo" : "Choose \(count) photos"
        }
    }

    private var actionIdentifier: String {
        switch model.mode {
        case .library: "photos.addTo"
        case .attach: "photos.attach"
        case .selectOnly: "photos.choose"
        }
    }
}

/// The grid's match filter: a glass segmented control.
private struct PhotoScopeControl: View {
    let model: PhotoPickerModel

    var body: some View {
        let binding = Binding(get: { model.grid.scope }, set: { model.grid.setScope($0) })
        Picker("Show", selection: binding) {
            ForEach(PhotoPickerScope.allCases) { scope in
                Text(model.mode.attachTarget != nil && scope == .inCubby ? "Matches" : scope.title)
                    .tag(scope)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .padding(CubbyTokens.Space.xs)
        .glassEffect(.regular, in: .capsule)
        .frame(maxWidth: 420)
        .accessibilityIdentifier("photos.filter")
    }
}

extension PhotoPickerScope {
    var title: String {
        switch self {
        case .new: "New"
        case .suggested: "Suggested"
        case .inCubby: "In Cubby"
        case .all: "All"
        }
    }
}
