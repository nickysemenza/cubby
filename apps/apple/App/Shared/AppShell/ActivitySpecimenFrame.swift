import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import SwiftUI

/// The system owns the mask and sensor spacing. Each region uses the widget's content.
struct ActivitySpecimenFrame<Lock: View, Expanded: View, Mark: View, Trailing: View>: View {
    @ViewBuilder let lock: () -> Lock
    @ViewBuilder let expanded: () -> Expanded
    @ViewBuilder let mark: () -> Mark
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            lock().padding(.horizontal, CubbyTokens.Space.md).padding(.vertical, CubbyTokens.Space.sm)
                .frame(maxWidth: .infinity, alignment: .leading)
                // token-ok: matches system Live Activity container corner radius
                .background(.black, in: RoundedRectangle(cornerRadius: 24))
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Lock Screen")
            expanded().padding(CubbyTokens.Space.md).frame(maxWidth: .infinity, alignment: .leading)
                // token-ok: matches system Live Activity container corner radius
                .background(.black, in: RoundedRectangle(cornerRadius: 24))
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Expanded Dynamic Island")
            HStack {
                HStack {
                    mark()
                    Spacer().frame(width: 78)
                    trailing()
                }.padding(CubbyTokens.Space.sm).background(.black, in: Capsule())
                mark().frame(width: 36, height: 36).background(.black, in: Circle())
            }
        }
        .frame(maxWidth: 360, alignment: .leading)
        .previewAppearance(.dark)
        .allowsHitTesting(false)
    }
}

enum DeviceWorkSpecimens {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "photoActivity", layer: .widgets, title: "Photo import Live Activity",
            files: ["App/LiveActivity/Shared/PhotoRunActivityAttributes.swift"],
            summary: "Lock Screen and Dynamic Island during import, review, and recovery."
        ) { _ in
            let run = PhotoRunActivityAttributes(runId: "example")
            VStack(spacing: CubbyTokens.Space.lg) {
                frame(
                    run.presentation(
                        for: .init(
                            phase: "uploading", title: "Photo import", detail: "Uploading", completed: 0,
                            total: 0, needsAttention: false)))
                frame(
                    run.presentation(
                        for: .init(
                            phase: "describing", title: "Photo import", detail: "Describing photos",
                            completed: 4, total: 8, needsAttention: false)))
                frame(
                    run.presentation(
                        for: .init(
                            phase: "needs_attention", title: "Photo import", detail: "2 descriptions failed",
                            completed: 6, total: 8, needsAttention: true)))
                frame(
                    run.presentation(
                        for: .init(
                            phase: "ready_for_review", title: "Photo import", detail: "Ready for review",
                            completed: 8, total: 8, needsAttention: false)))
            }
        },
        .rendered(
            "cookActivity", layer: .widgets, title: "Cooking Live Activity",
            files: ["App/LiveActivity/Shared/SessionActivityAttributes.swift"],
            summary: "Recipe step and elapsed timer on the Lock Screen and Dynamic Island."
        ) { config in
            let cook = CookActivityAttributes(
                recipeID: "example", recipeTitle: "Tomato soup", startedAt: .now.addingTimeInterval(-315),
                destination: "")
            frame(
                cook.presentation(
                    for: .init(
                        step: 2, stepCount: 5,
                        stepText: config.worstCase
                            ? "Add the tomatoes and simmer uncovered until the liquid is reduced by half."
                            : "Add the tomatoes.")))
        },
        .rendered(
            "countActivity", layer: .widgets, title: "Inventory count Live Activity",
            files: ["App/LiveActivity/Shared/SessionActivityAttributes.swift"],
            summary: "Active and completed Camera Count on the Lock Screen and Dynamic Island."
        ) { _ in
            let count = CountActivityAttributes(scopeName: "Pantry", destination: "")
            VStack(spacing: CubbyTokens.Space.lg) {
                frame(
                    count.presentation(for: .init(counted: 2, total: 5, binName: "Spices", isComplete: false))
                )
                frame(count.presentation(for: .init(counted: 5, total: 5, binName: "", isComplete: true)))
            }
        },
    ]

    @MainActor private static func frame(_ state: DeviceWorkPresentation) -> some View {
        ActivitySpecimenFrame {
            state.lockScreen
        } expanded: {
            VStack(alignment: .leading) {
                HStack {
                    state.heading; Spacer(); state.trailing
                }
                state.details
            }
        } mark: {
            state.mark
        } trailing: {
            state.compact
        }
    }
}
