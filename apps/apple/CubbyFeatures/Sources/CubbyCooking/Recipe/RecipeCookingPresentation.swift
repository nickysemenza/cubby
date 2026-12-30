import CubbyAppCore
import CubbyKit
import SwiftUI

/// One presenter for the workflow button, Shortcuts and Handoff, independent of detail-slot loading.
package struct RecipeCookingPresentation: ViewModifier {
    @Environment(AppModel.self) private var model

    package init() {}

    private var presented: Binding<RecipeCookingState.Session?> {
        Binding(get: { model.recipeCooking.session }, set: { if $0 == nil { model.recipeCooking.close() } })
    }

    package func body(content: Content) -> some View {
        content
            #if os(iOS)
                .fullScreenCover(item: presented) { session in
                    RecipeCookModeView(session: session)
                }
            #else
                .sheet(item: presented) { session in
                    RecipeCookModeView(session: session)
                    .frame(minWidth: 500, minHeight: 600)
                }
            #endif
            .onContinueUserActivity(RecipeCookHandoff.activityType) { activity in
                guard let position = RecipeCookHandoff(activity: activity) else { return }
                model.recipeCooking.pending = .init(
                    recipeID: position.recipeID, step: position.step, factor: position.factor)
            }
            .task(id: model.phase == .signedIn ? model.recipeCooking.pending : nil) {
                guard model.phase == .signedIn, let request = model.recipeCooking.pending else { return }
                let client = model.client
                do {
                    guard let row = try await client.row(EntityCatalog[.recipe], id: request.recipeID),
                        let plan = RecipeCookPlan(recipe: row.raw), !plan.steps.isEmpty
                    else { throw IntentContext.Failure.notFound("recipe with method steps") }
                    guard !Task.isCancelled, model.client === client,
                        model.recipeCooking.pending == request
                    else { return }
                    model.recipeCooking.open(
                        recipeID: row.id, plan: plan, factor: request.factor, step: request.step)
                } catch {
                    guard !Task.isCancelled, model.client === client,
                        model.recipeCooking.pending == request
                    else { return }
                    model.recipeCooking.pending = nil
                    model.handle(error, context: "recipe.cookHandoff")
                }
            }
            .onChange(of: ObjectIdentifier(model.client)) { _, _ in model.recipeCooking.reset() }
            .onChange(of: model.phase) { _, phase in
                if phase == .signedOut { model.recipeCooking.reset() }
            }
    }
}
