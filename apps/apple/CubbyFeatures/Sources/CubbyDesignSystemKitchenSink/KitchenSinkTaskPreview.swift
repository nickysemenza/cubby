import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// A working task form and list using local sample data, built only from shared surfaces: a
/// `sunroomSurface(.sheet)` card, a `cubbyField` input, a `.cubbyPrimary` button, and
/// `CubbyTokens.rowHeight` checklist rows with `StatusPill` states on a well.
struct KitchenSinkTaskPreview: View {
    private struct Task: Identifiable {
        let id = UUID()
        let title: String
        var isDone = false
    }

    let config: KitchenSinkConfig

    @Environment(\.cubbyOrchardStyle) private var style
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @FocusState private var titleIsFocused: Bool
    @State private var title = "Order seed trays"
    @State private var tasks = [
        Task(title: "Sketch the planting beds", isDone: true),
        Task(title: "Check the drip lines"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyOrchardStyle.cardGap) {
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
                    if task.id != tasks.first?.id {
                        SheetCardDivider(inset: 0)
                    }
                    taskRow(task) { task.isDone.toggle() }
                }
            }
            .sunroomSurface(.well)
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .sunroomSurface(.sheet)
    }

    private var taskForm: some View {
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyOrchardStyle.cardGap))
            : AnyLayout(HStackLayout(alignment: .bottom, spacing: CubbyOrchardStyle.cardGap))

        return layout {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Task name")
                    .font(.cubbyLabel)
                    .foregroundStyle(style.secondaryInk)
                    .accessibilityHidden(true)
                TextField("Task name", text: $title)
                    .focused($titleIsFocused)
                    .onSubmit(addTask)
                    .cubbyField(isFocused: titleIsFocused)
            }
            Button("Add task", action: addTask)
                .buttonStyle(.cubbyPrimary)
                .disabled(trimmedTitle.isEmpty)
        }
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
            : AnyLayout(HStackLayout(spacing: CubbyOrchardStyle.cardGap))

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
                StatusPill(text: task.isDone ? "Done" : "To do", tone: task.isDone ? .positive : .neutral)
            }
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(minHeight: style.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(task.title)
        .accessibilityValue(task.isDone ? "Done" : "To do")
        .accessibilityHint(task.isDone ? "Marks task as to do" : "Marks task as done")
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
