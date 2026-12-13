import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// A working task form and list using local sample data.
struct KitchenSinkTaskPreview: View {
    private struct Task: Identifiable {
        let id = UUID()
        let title: String
        var isDone = false
    }

    let config: KitchenSinkConfig

    @Environment(\.kitchenSinkStyle) private var style
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @FocusState private var titleIsFocused: Bool
    @State private var title = "Order seed trays"
    @State private var tasks = [
        Task(title: "Sketch the planting beds", isDone: true),
        Task(title: "Check the drip lines"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: KitchenSinkStyle.cardGap) {
            Text("Task preview")
                .font(.cubbyLabel)
                .foregroundStyle(style.secondaryInk)
            Text(config.pick("Garden refresh", "Garden refresh and seasonal planting schedule"))
                .font(.cubbyTitle)
                .foregroundStyle(style.ink)
                .accessibilityAddTraits(.isHeader)
            taskForm
            VStack(alignment: .leading, spacing: 0) {
                ForEach($tasks) { $task in
                    taskRow(task) { task.isDone.toggle() }
                        .overlay(alignment: .top) {
                            if task.id != tasks.first?.id {
                                Rectangle()
                                    .fill(style.hairline)
                                    .frame(height: CubbyTokens.hairlineWidth)
                                    .allowsHitTesting(false)
                                    .accessibilityHidden(true)
                            }
                        }
                }
            }
            .background(style.canvas, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control))
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .kitchenSinkSheet(style)
    }

    private var taskForm: some View {
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: KitchenSinkStyle.cardGap))
            : AnyLayout(HStackLayout(alignment: .bottom, spacing: KitchenSinkStyle.cardGap))

        return layout {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Task name")
                    .font(.cubbyLabel)
                    .foregroundStyle(style.secondaryInk)
                    .accessibilityHidden(true)
                TextField("Task name", text: $title)
                    .textFieldStyle(.plain)
                    .font(.subheadline)
                    .foregroundStyle(style.ink)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .frame(minHeight: style.controlHeight)
                    .contentShape(Rectangle())
                    .background(style.sheet, in: fieldShape)
                    .overlay {
                        fieldShape.strokeBorder(
                            titleIsFocused ? style.accent : style.inputBorder,
                            lineWidth: titleIsFocused ? 2 : CubbyTokens.hairlineWidth
                        )
                        .allowsHitTesting(false)
                    }
                    .focused($titleIsFocused)
                    .onSubmit(addTask)
            }
            Button(action: addTask) {
                Text("Add task")
            }
            .buttonStyle(TaskAddButtonStyle())
            .disabled(trimmedTitle.isEmpty)
        }
    }

    private var fieldShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: CubbyTokens.Radius.control)
    }

    private var trimmedTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func addTask() {
        guard !trimmedTitle.isEmpty else { return }
        tasks.append(Task(title: trimmedTitle))
        title = ""
    }

    private func taskRow(_ task: Task, toggle: @escaping () -> Void) -> some View {
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
            : AnyLayout(HStackLayout(spacing: KitchenSinkStyle.cardGap))

        return Button(action: toggle) {
            layout {
                Label(task.title, icon: task.isDone ? .success : .incomplete)
                    .font(.subheadline)
                    .labelStyle(
                        TaskRowLabelStyle(
                            ink: style.ink, mark: task.isDone ? style.accent : style.secondaryInk
                        )
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(task.isDone ? "Done" : "To do")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(task.isDone ? style.accent : style.secondaryInk)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .background(task.isDone ? style.well : style.tray, in: Capsule())
            }
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(minHeight: style.taskRowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(task.title)
        .accessibilityValue(task.isDone ? "Done" : "To do")
        .accessibilityHint(task.isDone ? "Marks task as to do" : "Marks task as done")
    }
}

private struct TaskAddButtonStyle: ButtonStyle {
    @Environment(\.kitchenSinkStyle) private var style
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(style.onAccent)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(minWidth: CubbyTokens.hitTarget, minHeight: style.controlHeight)
            .background(
                style.accent,
                in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control)
            )
            .contentShape(Rectangle())
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.5)
    }
}

private struct TaskRowLabelStyle: LabelStyle {
    let ink: Color
    let mark: Color

    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            configuration.icon.foregroundStyle(mark)
            configuration.title.foregroundStyle(ink)
        }
    }
}
