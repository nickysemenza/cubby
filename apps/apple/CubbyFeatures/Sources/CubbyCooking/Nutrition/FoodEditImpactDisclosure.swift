import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordWorkflows
import SwiftUI

struct FoodEditImpactDisclosure: View {
    let subject: DiaryHistorySubjectInput
    var heightLimit: CGFloat?

    @Environment(AppModel.self) private var appModel
    @State private var expanded = false
    @State private var impact: DiaryFoodEditImpactOut?
    @State private var errorMessage: String?
    @State private var revision = 0

    var body: some View {
        DisclosureGroup("Food history impact", isExpanded: $expanded) {
            if let heightLimit {
                ViewThatFits(in: .vertical) {
                    content
                    ScrollView { content }
                }
                .frame(maxHeight: heightLimit)
            } else {
                content
            }
        }
        .task(id: expanded ? Request(subject: subject, revision: revision) : nil) {
            guard expanded else { return }
            impact = nil
            await load()
        }
    }

    @ViewBuilder private var content: some View {
        if let impact {
            VStack(alignment: .leading, spacing: 6) {
                LabeledContent("Direct servings", value: impact.totalDirectServings.formatted())
                ForEach(impact.affectedMembers, id: \.eater.id) { member in
                    LabeledContent(member.eater.name, value: member.servings.formatted())
                }
                if let span = impact.dateSpan {
                    Text(
                        FoodIdentityPresentation.dateSpan(
                            first: span.firstDate.rawValue, last: span.lastDate.rawValue))
                }
                if impact.usedInRecipeCount > 0 {
                    LabeledContent("Used in recipes", value: impact.usedInRecipeCount.formatted())
                    ForEach(impact.usedInRecipes, id: \.recipeId) { recipe in
                        Text(recipe.name)
                    }
                }
                if impact.coachingTargetsPreserved {
                    Text("Accepted coaching targets stay unchanged.")
                        .foregroundStyle(.secondary)
                }
            }
            .font(.footnote)
        } else if let errorMessage {
            Text(errorMessage).font(.footnote).foregroundStyle(.secondary)
            Button("Try again") { revision += 1 }
        } else {
            ProgressView("Checking food history")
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
            FoodEditImpactDisclosure(subject: subject, heightLimit: 170)
                .padding(CubbyTokens.Space.md)
                .background(.regularMaterial)
        }
    }
}
