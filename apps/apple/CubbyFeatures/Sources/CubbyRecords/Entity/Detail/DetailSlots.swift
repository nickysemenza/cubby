import CubbyAppCore
import CubbyCooking
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// Which declared detail slots native fills. A `handoff` slot draws its `OpenOnWebButton` row in
/// the section. The slot ids are entity-qualified, so no `(entity, slot)` pairing is needed.
enum DetailSlotRegistry {
    private static func hasFoodDetails(_ row: EntityRow) -> Bool {
        row.raw.recordValue("categoryFeature")?.stringValue == "food"
            || ["ingredient", "food", "labelNutrition"].contains {
                row.raw.recordValue($0)?.objectValue != nil
            }
    }

    /// The implemented slots (`packages/schemas/src/native-coverage.ts`) that draw their own view.
    /// Every other custom slot renders directly in `RecordPageSectionViews.customSection` or falls
    /// through to its declared `report:` via `firstReportSlot`. A slot may still return nil for a
    /// row it does not apply to (the section is then skipped).
    @MainActor
    private static func build(
        _ slot: ImplementedDetailSlotID, _ row: EntityRow, onChanged: @escaping () -> Void
    ) -> AnyView? {
        switch slot {
        case .deviceInstalls:
            return AnyView(DeviceInstallsDetailSlot(row: row))
        case .productNutrition:
            guard hasFoodDetails(row) else { return nil }
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    if row.raw.recordValue("ingredient")?.objectValue != nil
                        || row.raw.recordValue("labelNutrition")?.objectValue != nil
                        || row.raw.recordValue("food")?.objectValue != nil
                    {
                        FoodHistoryButton(subject: .product(.init(productId: ProductCode(row.id))))
                    }
                    FoodEditUndoSection(
                        subject: .product(.init(productId: ProductCode(row.id))),
                        onChanged: onChanged)
                    ProductNutritionDetailSlot(row: row)
                    RelatedRecipes(row: row).id(row.id)
                })
        case .productUnitMappings:
            guard hasFoodDetails(row) || row.raw.recordValue("unitMappings")?.arrayValue?.isEmpty == false
            else { return nil }
            return AnyView(ProductUnitMappingsDetailSlot(row: row))
        case .mealNutrition:
            return AnyView(MealNutritionSlot(mealID: row.id))
        case .ingredientNutritionProduct:
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    FoodHistoryButton(subject: .ingredient(.init(ingredientId: row.id)))
                    FoodEditUndoSection(
                        subject: .ingredient(.init(ingredientId: row.id)),
                        onChanged: onChanged)
                    IngredientNutritionProductSlot(row: row)
                    RelatedRecipes(row: row).id(row.id)
                })
        case .ingredientRecipeUsages:
            return AnyView(
                ReportDetailSlot(
                    slot: .ingredientRecipeUsages, id: row.id,
                    host: ReportHost(entity: .ingredient, row: row, onChanged: onChanged)))
        case .cookbookImportProgress:
            return AnyView(CookbookImportProgressSlot(row: row))
        case .shipmentTracking:
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    ShipmentReceiveSlot(shipmentID: row.id)
                    ReportDetailSlot(
                        slot: .shipmentTracking, id: row.id,
                        host: ReportHost(entity: .shipment, row: row, onChanged: onChanged))
                })
        case .purchaseReceiving:
            return AnyView(PurchaseReceivingSlot(purchaseID: row.id))
        default:
            return nil
        }
    }

    /// Section content for `slot` on a detail screen; nil renders nothing (the section is skipped).
    @MainActor
    static func view(
        slot: String, row: EntityRow, onChanged: @escaping () -> Void = {}
    ) -> AnyView? {
        if let implemented = ImplementedDetailSlotID(rawValue: slot) {
            return build(implemented, row, onChanged: onChanged)
        }
        guard let handoff = handoff(slot: slot, row: row),
            let key = slot.split(separator: ".").first.flatMap({ EntityKey(rawValue: String($0)) })
        else { return nil }
        return handoffRow(handoff.label, target: handoff.target(key: key, id: row.id), id: slot)
    }

    /// The one row a web handoff draws where the native surface would have stood.
    @MainActor
    private static func handoffRow(_ label: String, target: WebHandoff.Target, id: String) -> AnyView {
        AnyView(
            OpenOnWebButton(target: target) {
                HStack {
                    Label(label, icon: .openInBrowser)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Image(.open).foregroundStyle(.secondary).accessibilityHidden(true)
                }
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
            }
            .accessibilityIdentifier("detail.handoff.\(id)"))
    }

    /// The web handoff a `handoff` slot draws for `row`; nil when the slot is native or, like web's
    /// slot predicate, does not apply to the row.
    static func handoff(slot: String, row: EntityRow) -> NativeWebHandoff? {
        guard let handoff = NativePresentationCoverage.detailSlot(slot).handoff else { return nil }
        switch slot {
        case "run.evidence":
            return row.raw["purpose"]?.stringValue == "purchase_repair" ? handoff : nil
        default:
            return handoff
        }
    }
}

extension NativePresentationCoverage {
    /// Every handoff a record's detail screen draws, in declaration order: detail fields, the
    /// slots that apply to this row, then hero actions. The More menu lists each once.
    package static func recordHandoffs(_ descriptor: EntityDescriptor, row: EntityRow) -> [NativeWebHandoff] {
        let fields = descriptor.fields.filter(\.showInDetail).compactMap(detailHandoff)
        let slots = descriptor.presentation.page.sections.compactMap {
            section -> NativeWebHandoff? in
            guard case .custom(let id, _, _) = section.body else { return nil }
            return DetailSlotRegistry.handoff(slot: id, row: row)
        }
        let controls = descriptor.fields.compactMap { controlHandoff($0, entity: descriptor.key) }
        let actions = descriptor.presentation.heroActions.compactMap(heroActionHandoff)
        var seen = Set<String>()
        return (fields + controls + slots + actions).filter { seen.insert($0.label).inserted }
    }
}
