import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordWorkflows
import SwiftUI

struct FoodEditImpactDisclosure: View {
    let subject: DiaryHistorySubjectInput
    var editorInsetHeight: CGFloat?

    @Environment(AppModel.self) private var appModel
    @State private var expanded = false
    @State private var impact: DiaryFoodEditImpactOut?
    @State private var errorMessage: String?
    @State private var revision = 0

    var body: some View {
        VStack(spacing: 0) {
            if let impact {
                if impact.totalDirectServings > 0 || impact.usedInRecipeCount > 0 {
                    styled(summary(impact))
                }
            } else if let errorMessage {
                styled(InlineLoadFailure(message: errorMessage) { revision += 1 })
            } else {
                styled(ProgressView("Checking food history"))
            }
        }
        .task(id: Request(subject: subject, revision: revision)) {
            impact = nil
            await load()
        }
    }

    @ViewBuilder private func styled<Content: View>(_ content: Content) -> some View {
        if let editorInsetHeight {
            ViewThatFits(in: .vertical) {
                content.fixedSize(horizontal: false, vertical: true)
                ScrollView { content }
            }
            .frame(maxHeight: editorInsetHeight - 2 * CubbyTokens.Space.md)
            .padding(CubbyTokens.Space.md)
            .background(.regularMaterial)
        } else {
            content
        }
    }

    private func summary(_ impact: DiaryFoodEditImpactOut) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(SharedCopy.Nutrition.editImpact).font(.subheadline.weight(.medium))
            LabeledContent("Direct servings", value: impact.totalDirectServings.formatted())
            if impact.usedInRecipeCount > 0 {
                DisclosureGroup(isExpanded: $expanded) {
                    recipes(impact)
                } label: {
                    LabeledContent("Used in recipes", value: impact.usedInRecipeCount.formatted())
                }
            }
            ForEach(impact.affectedMembers, id: \.eater.id) { member in
                LabeledContent(member.eater.name, value: member.servings.formatted())
            }
            if let span = impact.dateSpan {
                Text(
                    FoodIdentityPresentation.dateSpan(
                        first: span.firstDate.rawValue, last: span.lastDate.rawValue))
            }
            Text("Accepted coaching targets stay unchanged.")
                .foregroundStyle(.secondary)
        }
        .font(.footnote)
    }

    private func recipes(_ impact: DiaryFoodEditImpactOut) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ForEach(impact.usedInRecipes.indices, id: \.self) { index in
                Text(impact.usedInRecipes[index].name)
            }
        }
    }

    private struct Request: Equatable {
        let subject: DiaryHistorySubjectInput
        let revision: Int
    }

    private func load() async {
        errorMessage = nil
        do {
            let result = try await appModel.client.diaryFoodEditImpact(.init(subject: subject))
            guard !Task.isCancelled else { return }
            impact = result
        } catch  where !Task.isCancelled {
            errorMessage = error.userMessage
        } catch { return }
    }
}

/// Hosts the existing catalog editor with the history preview available before saving.
struct FoodIdentityEditorSheet: View {
    let reference: RecordSelection
    let subject: DiaryHistorySubjectInput
    let initialField: String
    let onSave: () -> Void

    var body: some View {
        EntityEditorSheet(key: reference.key, mode: .update(id: reference.id), initialField: initialField) {
            _ in
            onSave()
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                FoodEditUndoSection(subject: subject, onChanged: onSave)
                FoodEditImpactDisclosure(subject: subject, editorInsetHeight: 170)
            }
        }
    }
}
