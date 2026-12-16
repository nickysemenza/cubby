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
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
    }

    // MARK: Filter

    private var runFlow: PhotoImportRunFlow? {
        guard model.mode.isLibrary else { return nil }
        return appModel.photoImportFlows.first {
            $0.hasPendingWork || $0.needsAttention || $0.session.phase == .complete
        }
    }

    private var filterBar: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if let runFlow {
                Button {
                    onOpenRun(runFlow)
                } label: {
                    Label(runFlow.needsAttention ? "Run needs you" : "Photo run", icon: .run)
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .frame(minHeight: CubbyTokens.touchTarget)
                }
                .buttonStyle(.plain)
                .foregroundStyle(runFlow.needsAttention ? CubbyTokens.warning : CubbyTokens.interaction)
                .glassEffect(.regular.interactive(), in: .capsule)
                .accessibilityIdentifier("photos.dock.run")
            }
            PhotoScopeControl(model: model)
        }
    }

    // MARK: Selection

    private func selectionBar(count: Int) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Button {
                model.cancelPreparation()
                model.clearSelection()
            } label: {
                Image(.close)
                    .font(.body.weight(.semibold))
                    .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Clear selection")
            .accessibilityIdentifier("photos.dock.clear")
            VStack(alignment: .leading, spacing: 0) {
                Text("\(count) selected")
                    .font(.subheadline.weight(.semibold))
                    .monospacedDigit()
                if let hint {
                    Text(hint)
                        .font(.caption)
                        .foregroundStyle(model.message == nil ? .secondary : CubbyTokens.destructive)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if model.isPreparing {
                ProgressView(value: appModel.photoLibrary.selectionProgress)
                    .progressViewStyle(.circular)
                    .controlSize(.small)
                    .accessibilityLabel("Downloading selected photos")
            }
            Button(actionTitle(count: count), action: onAct)
                .buttonStyle(.cubbyPrimary)
                .disabled(!canAct || model.isPreparing)
                .accessibilityIdentifier(actionIdentifier)
        }
        .padding(.leading, CubbyTokens.Space.xs)
        .padding(.trailing, CubbyTokens.Space.sm)
        .padding(.vertical, CubbyTokens.Space.xs)
        .glassEffect(.regular, in: .capsule)
    }

    private var hint: String? {
        if let message = model.message { return message }
        if model.isPreparing { return "Getting full-size photos…" }
        if model.selection.count >= model.mode.limit, model.mode.limit > 1 {
            return "Limit \(model.mode.limit)"
        }
        return nil
    }

    private func actionTitle(count: Int) -> String {
        switch model.mode {
        case .library: "Assign"
        case .attach(_, let title, _, _, _): "Add \(count == 1 ? "photo" : "\(count) photos") to \(title)"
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

/// The grid's match filter: a glass segmented control, or a menu at accessibility text sizes
/// where four segments can't fit.
private struct PhotoScopeControl: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let model: PhotoPickerModel

    var body: some View {
        let binding = Binding(get: { model.grid.scope }, set: { model.setScope($0) })
        let picker = Picker("Show", selection: binding) {
            ForEach(PhotoPickerScope.allCases) { scope in
                Text(model.mode.attachTarget != nil && scope == .inCubby ? "Likely Matches" : scope.title)
                    .tag(scope)
            }
        }
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                picker
                    .pickerStyle(.menu)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .glassEffect(.regular.interactive(), in: .capsule)
            } else {
                picker
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .padding(CubbyTokens.Space.xs)
                    .glassEffect(.regular, in: .capsule)
            }
        }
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
