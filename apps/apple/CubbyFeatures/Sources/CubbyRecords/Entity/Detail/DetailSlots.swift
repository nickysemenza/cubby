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

    /// The implemented slots (`packages/schemas/src/native-coverage.ts`) that draw their own view;
    /// every other one is the server-composed report of the same id, drawn by `reportSlot`. A slot
    /// may still return nil for a row it does not apply to (the section is then skipped).
    @MainActor
    private static func build(_ slot: ImplementedDetailSlotID, _ row: EntityRow) -> AnyView? {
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
                    ProductNutritionDetailSlot(row: row)
                    RelatedRecipes(row: row).id(row.id)
                })
        case .productUnitMappings:
            guard hasFoodDetails(row) || row.raw.recordValue("unitMappings")?.arrayValue?.isEmpty == false
            else { return nil }
            return AnyView(ProductUnitMappingsDetailSlot(row: row))
        case .productOwnership:
            guard let detail = try? row.decode(ProductDetail.self) else { return nil }
            return AnyView(ProductJourneySummaryView(product: detail))
        case .productProductGroup:
            return AnyView(ProductGroupDetailSlot(row: row))
        case .mealNutrition:
            return AnyView(MealNutritionSlot(mealID: row.id))
        case .recipeWorkflow:
            return AnyView(RecipeWorkflowDetailSlot(row: row))
        case .ingredientNutritionProduct:
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    FoodHistoryButton(subject: .ingredient(.init(ingredientId: row.id)))
                    IngredientNutritionProductSlot(row: row)
                    RelatedRecipes(row: row).id(row.id)
                })
        case .cookbookToc:
            return AnyView(
                CookbookContentsSlot(
                    cookbookID: row.id,
                    extraction: FieldEnvelope.of(row.raw, key: "needsReextract")))
        case .cookbookImportProgress:
            return AnyView(CookbookImportProgressSlot(row: row))
        case .shipmentTracking:
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    ShipmentReceiveSlot(shipmentID: row.id)
                    reportSlot(.shipmentTracking, row)
                })
        case .purchaseReceiving:
            return AnyView(PurchaseReceivingSlot(purchaseID: row.id))
        case .productCategoryCatalog:
            return AnyView(ProductCategoryCatalogDetailSlot(row: row))
        // Native has no control command (resume and stop are web's), so a paused import says so
        // and hands off to web; other states have nothing to show.
        case .runImportControls:
            guard SharedConstants.importReportRunPurposes.contains(row.raw["purpose"]?.stringValue ?? ""),
                RunPausedHandoff.pausedStatuses.contains(row.raw["status"]?.stringValue ?? "")
            else { return nil }
            return AnyView(RunPausedHandoff(runID: row.id))
        default:
            return reportSlot(ReportSlot(rawValue: slot.rawValue), row)
        }
    }

    /// The Run report slots every Run takes. The rest are import slots, shown only for the purposes
    /// that follow shared import report presentation, independently of execution capability.
    private static let everyRunReports: Set<ReportSlot> = [
        .runSteps, .runResults, .runLiveProgress, .runAiUsage, .runDiagnostics, .runChanges,
    ]

    /// Progress variants that split on whether the run is still moving; true marks the live one.
    private static let runReportLiveness: [ReportSlot: Bool] = [
        .runImportProgressLive: true, .runImportProgressStopped: false,
    ]

    /// The server-composed report (`entityReport.get`) one generic view draws; the row id is the
    /// record's code. A Run's slot is nil (the section is skipped) when the run does not take it;
    /// the server enforces the same rules.
    @MainActor
    private static func reportSlot(_ slot: ReportSlot, _ row: EntityRow) -> AnyView? {
        // The slot id's first segment is the record's entity (`product.labels`).
        guard ReportSlot.allCases.contains(slot),
            let entity = slot.rawValue.split(separator: ".").first.flatMap({
                EntityKey(rawValue: String($0))
            })
        else {
            assertionFailure("\(slot.rawValue) is implemented but has neither a view nor a report")
            return nil
        }
        guard entity == .run else {
            return AnyView(
                ReportDetailSlot(slot: slot, id: row.id, host: ReportHost(entity: entity, row: row)))
        }
        let status = row.raw["status"]?.stringValue
        if !everyRunReports.contains(slot),
            !SharedConstants.importReportRunPurposes.contains(row.raw["purpose"]?.stringValue ?? "")
        {
            return nil
        }
        if let live = runReportLiveness[slot],
            live != SharedConstants.activeRunStatuses.contains(status ?? "")
        {
            return nil
        }
        return AnyView(ReportDetailSlot(slot: slot, id: row.id, shownStatus: status))
    }

    /// Section content for `slot` on a detail screen; nil renders nothing (the section is skipped).
    @MainActor
    static func view(slot: String, row: EntityRow) -> AnyView? {
        if slot == "product.labels", row.raw.recordValue("labelImages")?.arrayValue?.isEmpty == true {
            return nil
        }
        if slot == "product.cookbooks", row.raw.recordValue("cookbooks")?.arrayValue?.isEmpty == true {
            return nil
        }
        if let implemented = ImplementedDetailSlotID(rawValue: slot) { return build(implemented, row) }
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
                .contentShape(Rectangle())
            }
            .accessibilityIdentifier("detail.handoff.\(id)"))
    }

    /// The web handoff a `handoff` slot draws for `row`; nil when the slot is native or, like web's
    /// slot predicate, does not apply to the row.
    static func handoff(slot: String, row: EntityRow) -> NativeWebHandoff? {
        guard let handoff = NativePresentationCoverage.detailSlot(slot).handoff else { return nil }
        switch slot {
        // Import runs only; live and stopped split on whether the run is still moving, as the
        // import progress slots do.
        case "run.import-agent-live", "run.import-agent-stopped":
            guard SharedConstants.importReportRunPurposes.contains(row.raw["purpose"]?.stringValue ?? "")
            else { return nil }
            let live = SharedConstants.activeRunStatuses.contains(row.raw["status"]?.stringValue ?? "")
            return live == (slot == "run.import-agent-live") ? handoff : nil
        // Photo Runs only; the Run console keeps their processing and recovery native.
        case "run.photo-batch":
            return row.raw["purpose"]?.stringValue == "photo_inventory" ? handoff : nil
        case "run.browser-repair":
            return row.raw["purpose"]?.stringValue == "purchase_repair" ? handoff : nil
        // Only Runs that own AI evaluations, and only step Runs publish decisions.
        case "run.evaluations":
            return SharedConstants.ownedAiWorkRunPurposes.contains(row.raw["purpose"]?.stringValue ?? "")
                ? handoff : nil
        case "run.decisions":
            return SharedConstants.stepRunPurposes.contains(row.raw["purpose"]?.stringValue ?? "")
                ? handoff : nil
        default:
            return handoff
        }
    }
}

private struct ProductCategoryCatalogDetailSlot: View {
    let row: EntityRow
    @Environment(\.detailRefreshToken) private var detailRefreshToken

    private var groupOnly: Bool {
        row.raw.recordValue("groupOnly")?.boolValue ?? false
    }

    private var subtreeProductCount: Int? {
        row.raw.recordValue("productCount")?.doubleValue.map(Int.init)
    }

    var body: some View {
        Section {
            CategoryCatalogView(
                categoryId: row.id,
                groupOnly: groupOnly,
                subtreeProductCount: subtreeProductCount,
                refreshToken: detailRefreshToken
            )
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        } header: {
            Text("Catalog").detailContentsHeader()
        }
    }
}

private struct ProductJourneySummaryView: View {
    let product: ProductDetail

    private var ownPhotos: Int { product.attachments.filter { $0.source == .own }.count }
    private var isService: Bool {
        ["services", "software"].contains(categoryFeature ?? "")
    }

    private var categoryFeature: String? {
        (try? JSONValue(encoding: product.fields.categoryFeature)).flatMap(FieldEnvelope.init)?
            .effectiveValue?.stringValue
    }

    private var quantityEnvelope: FieldEnvelope? {
        (try? JSONValue(encoding: product.fields.onHandUnits)).flatMap(FieldEnvelope.init)
    }

    private var onHandUnits: Double? { quantityEnvelope?.effectiveValue?.doubleValue }

    private var quantityEmptyLabel: String {
        guard let field = EntityCatalog[.product].field("onHandUnits") else {
            return FieldEnvelopePresentation.unavailableLabel
        }
        return FieldEnvelopePresentation.emptyLabel(quantityEnvelope, field: field)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(
                isService
                    ? "Actual Expenses record charge history; bill amounts may vary."
                    : product.ownershipEvidence.state == .exited
                        ? "Recorded ownership ended\(product.ownershipEvidence.exitedAt.map { " on \($0.rawValue)" } ?? "")."
                        : product.ownershipEvidence.state == .owned
                            ? "Recorded movements establish ownership."
                            : "Ownership is uncertain: recorded movements do not establish the current quantity."
            )
            .font(.subheadline)
            if !isService { ReceiptPriceHistory(productID: product.id).id(product.id) }
            if !isService && product.ownershipEvidence.state != .exited {
                Label(
                    ownPhotos == 0 ? "Add an item photo" : "\(ownPhotos) own photos",
                    icon: ownPhotos == 0 ? .notStarted : .success
                )
                if let onHandUnits {
                    Label(
                        onHandUnits <= 0
                            ? product.ownershipEvidence.state == .uncertain
                                ? "Confirm whether you still own it before recording stock"
                                : "Record where it lives"
                            : "Inventory recorded",
                        icon: onHandUnits <= 0 ? .notStarted : .success
                    )
                } else {
                    Text("Inventory quantity: \(quantityEmptyLabel)")
                        .foregroundStyle(.secondary)
                }
            }
            if isService || product.ownershipEvidence.state != .exited {
                OpenOnWebButton(
                    target: .record(key: .product, id: product.id.rawValue),
                    label: "Review purchase and statement on web")
            }
        }
        .font(.caption)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, CubbyTokens.Space.xs)
    }
}

/// `run.import-controls` for a paused import: the Run is paused, and web holds the controls that
/// resume or stop it.
private struct RunPausedHandoff: View {
    static let pausedStatuses: Set<String> = ["paused", "paused_auth", "paused_offline"]

    let runID: String

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Label("Run paused", icon: .paused)
                .font(.subheadline.weight(.medium))
            OpenOnWebButton(
                target: .record(id: runID, section: RecordSectionKey.Run.importControls),
                label: "Open run controls on web")
        }
    }
}

extension NativePresentationCoverage {
    /// Every handoff a record's detail screen draws, in declaration order: detail fields, the
    /// slots that apply to this row, then hero actions. The More menu lists each once.
    package static func recordHandoffs(_ descriptor: EntityDescriptor, row: EntityRow) -> [NativeWebHandoff] {
        let fields = descriptor.fields.filter(\.showInDetail).compactMap(detailHandoff)
        let slots = descriptor.presentation.detailSections.compactMap { section -> NativeWebHandoff? in
            guard case .slot = section.kind else { return nil }
            return DetailSlotRegistry.handoff(slot: section.id, row: row)
        }
        let controls = descriptor.fields.compactMap { controlHandoff($0, entity: descriptor.key) }
        let actions = descriptor.presentation.heroActions.compactMap(heroActionHandoff)
        var seen = Set<String>()
        return (fields + controls + slots + actions).filter { seen.insert($0.label).inserted }
    }
}
