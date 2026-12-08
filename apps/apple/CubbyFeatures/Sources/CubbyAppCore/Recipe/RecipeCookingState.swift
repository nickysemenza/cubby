import CubbyKit
import Foundation
import Observation

/// Process-local cooking position. Closing a cover or leaving a recipe must not restart its method.
@Observable
package final class RecipeCookingState {
    package struct Request: Equatable {
        package let id = UUID()
        package let recipeID: String
        package var step: Int?

        package init(recipeID: String, step: Int? = nil) {
            self.recipeID = recipeID
            self.step = step
        }
    }

    @Observable
    package final class Session: Identifiable {
        package let id = UUID()
        package let recipeID: String?
        package let plan: RecipeCookPlan
        package let factor: Double
        package var index: Int

        package init(recipeID: String?, plan: RecipeCookPlan, factor: Double, index: Int = 0) {
            self.recipeID = recipeID
            self.plan = plan
            self.factor = factor
            self.index = min(max(index, 0), max(plan.steps.count - 1, 0))
        }
    }

    package var pending: Request?
    package private(set) var session: Session?
    private var positions: [String: Int] = [:]

    package func open(recipeID: String?, plan: RecipeCookPlan, factor: Double, step: Int? = nil) {
        close()
        pending = nil
        session = Session(
            recipeID: recipeID, plan: plan, factor: factor,
            index: step ?? recipeID.flatMap { positions[$0] } ?? 0)
    }

    package func close() {
        if let session, let recipeID = session.recipeID { positions[recipeID] = session.index }
        session = nil
    }

    package func reset() {
        pending = nil
        session = nil
        positions = [:]
    }
}

/// Transfers recipe identity and its zero-based pager index.
package struct RecipeCookHandoff: Equatable {
    package static let activityType = "com.nickysemenza.cubby.cook"
    package let recipeID: String
    package let step: Int

    package init(recipeID: String, step: Int) {
        self.recipeID = recipeID
        self.step = step
    }

    package init?(activity: NSUserActivity) {
        guard activity.activityType == Self.activityType,
            let recipeID = activity.userInfo?["recipeID"] as? String,
            EntityCatalog.descriptor(forShortcode: recipeID)?.key == .recipe,
            let step = activity.userInfo?["step"] as? Int, step >= 0
        else { return nil }
        self.init(recipeID: recipeID, step: step)
    }

    package func update(_ activity: NSUserActivity, title: String) {
        activity.title = title
        activity.isEligibleForHandoff = true
        activity.isEligibleForSearch = false
        activity.isEligibleForPublicIndexing = false
        activity.userInfo = ["recipeID": recipeID, "step": step]
        activity.requiredUserInfoKeys = ["recipeID", "step"]
    }
}
