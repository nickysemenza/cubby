import CubbyAPI
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// `recipe.workflow`: ONE switcher (`Standard | Formula | Cook | Prep | Matrix`, defaulting to
/// `Standard`) over ONE shared scale and ONE shared set of sub-recipe decisions. Scaling is Rust
/// through CubbyKit's `RecipeScaling`; changing scale or Make / Already made updates the page's
/// shared report batch via `onSettingChange` so `Availability`, `Totals coverage`, cost, and
/// weight follow the picked scale. Cook mode stays mounted across view switches so ticked steps survive.
package struct RecipeWorkflowDetailSlot: View {
    let row: EntityRow
    var reportBatch: ReportBatchModel? = nil
    var onSettingChange: ((ReportSetting?) -> Void)? = nil

    package init(
        row: EntityRow,
        reportBatch: ReportBatchModel? = nil,
        onSettingChange: ((ReportSetting?) -> Void)? = nil
    ) {
        self.row = row
        self.reportBatch = reportBatch
        self.onSettingChange = onSettingChange
    }

    package var body: some View {
        if let plan = RecipeCookPlan(recipe: row.raw), !plan.sections.isEmpty {
            RecipeWorkflowView(
                plan: plan,
                raw: row.raw,
                recipeID: row.id,
                reportBatch: reportBatch,
                onSettingChange: onSettingChange
            )
            RecipeIdentitySection(row: row)
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                RecipeIdentitySection(row: row)
                Text("This recipe has no ingredients or method yet.").foregroundStyle(.secondary)
            }
        }
    }
}

struct RecipeWorkflowView: View {
    enum Mode: String, CaseIterable, Hashable {
        case standard, formula, cook, prep, matrix

        var title: String {
            switch self {
            case .standard: "Standard"
            case .formula: "Formula"
            case .cook: "Cook"
            case .prep: "Prep"
            case .matrix: "Matrix"
            }
        }
    }

    let plan: RecipeCookPlan
    let raw: JSONValue
    let recipeID: String
    let reportBatch: ReportBatchModel?
    let onSettingChange: ((ReportSetting?) -> Void)?

    @State private var mode: Mode = .standard
    @State private var factor = 1.0
    @State private var alreadyMade: Set<Int> = []
    @State private var customText = ""
    @State private var weightText = ""
    @State private var weightOpen = false
    @State private var customOpen = false
    @State private var latestCook: RecipePreviousCooksOutItemsItem?
    @Environment(AppModel.self) private var appModel
    /// Unscaled weight in grams captured from `recipe.costing-coverage` when no shared batch exists.
    @State private var fallbackBaseWeight: Double?
    @State private var fallbackCoverageLoaded = false

    private static let presets: [(label: String, factor: Double)] = [
        ("½×", 0.5), ("1×", 1), ("2×", 2), ("3×", 3),
    ]

    private var summaryModel: RecipeSummaryModel {
        RecipeSummaryModel(plan: plan, raw: raw)
    }

    /// Unscaled total weight in grams: the server multiplies `weightGrams` by the scale the
    /// presentation was actually read with, so dividing by `presentationSetting(for:)` yields the
    /// true 1× weight even while a newer scale change is still in flight or failed.
    private var baseWeight: Double? {
        Self.unscaledWeight(from: reportBatch, fallback: fallbackBaseWeight)
    }

    static func unscaledWeight(from reportBatch: ReportBatchModel?, fallback: Double?) -> Double? {
        if let presentation = reportBatch?.presentation(for: .recipeCostingCoverage),
            let reported = presentation.figureValue("weightGrams")
        {
            let batchScale =
                reportBatch?.presentationSetting(for: .recipeCostingCoverage)?.scale ?? 1.0
            return batchScale > 0 ? reported / batchScale : reported
        }
        return fallback
    }

    private var coverageLoaded: Bool {
        if let reportBatch { return reportBatch.isLoaded }
        return fallbackCoverageLoaded
    }

    var body: some View {
        let model = summaryModel
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ChoiceStrip("Recipe view", selection: $mode, options: Mode.allCases.map { ($0, $0.title) })
                .accessibilityIdentifier("recipe.workflow.mode")

            if let makes = plan.yieldLabel(factor: factor) {
                Text("Makes \(makes)").font(.headline)
                    .accessibilityIdentifier("recipe.workflow.yield")
            }

            scaleControls

            if let latest = latestCook {
                lastTimeCard(latest)
            }

            // Cook mode stays mounted while hidden so ticked steps survive
            // switching between Standard, Formula, Cook, Prep, and Matrix.
            RecipeWorkflowCookView(
                model: model,
                recipeID: recipeID,
                factor: factor,
                alreadyMade: $alreadyMade
            )
            .frame(height: mode == .cook ? nil : 0, alignment: .top)
            .clipped()
            .opacity(mode == .cook ? 1 : 0)
            .allowsHitTesting(mode == .cook)
            .disabled(mode != .cook)
            .accessibilityHidden(mode != .cook)

            switch mode {
            case .standard:
                standardBody
            case .formula:
                RecipeWorkflowFormulaView(model: model, factor: factor, alreadyMade: $alreadyMade)
            case .cook:
                EmptyView()
            case .prep:
                RecipeWorkflowPrepView(
                    model: model, recipeID: recipeID, factor: factor, alreadyMade: $alreadyMade)
            case .matrix:
                RecipeWorkflowMatrixView(model: model, factor: factor)
            }
        }
        .onChange(of: RecipeWorkflowSetting.make(factor: factor, alreadyMade: alreadyMade, model: model)) {
            _, next in
            onSettingChange?(next)
        }
        .task(id: recipeID) {
            await loadPreviousCooks()
        }
    }

    @ViewBuilder
    private var standardBody: some View {
        let formattedLines = plan.allLines(factor: factor)
        ForEach(plan.sections) { section in
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if let name = section.name {
                    Text(name).font(.headline)
                }
                ForEach(section.ingredients) { line in
                    Text(formattedLines[line.id] ?? plan.line(line, factor: factor))
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        Button {
            appModel.recipeCooking.open(recipeID: recipeID, plan: plan, factor: factor)
        } label: {
            Label(SharedCopy.Cooking.kitchenMode, icon: .cook)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
        }
        .buttonStyle(.borderedProminent)
        .disabled(plan.steps.isEmpty)
        .accessibilityIdentifier("recipe.workflow.cook")
        if plan.steps.isEmpty {
            Text("This recipe has no method steps to cook through.")
                .font(.caption).foregroundStyle(.secondary)
        }
        if reportBatch != nil {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Totals coverage", style: .group)
                ReportDetailSlot(slot: .recipeCostingCoverage, id: recipeID)
                    .transformPreference(DetailSectionEmpty.self) { $0 = false }
            }
            .accessibilityIdentifier("recipe.costingCoverage")
        } else {
            RecipeCoverageSection(
                recipeID: recipeID, baseWeight: $fallbackBaseWeight,
                loaded: $fallbackCoverageLoaded)
        }
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            CubbySectionHeader("AI walkthrough", style: .group)
            ReportDetailSlot(slot: .recipeWalkthrough, id: recipeID)
                .transformPreference(DetailSectionEmpty.self) { $0 = false }
        }
        .accessibilityIdentifier("recipe.walkthrough")
    }

    private func loadPreviousCooks() async {
        do {
            let result = try await appModel.client.recipePreviousCooks(
                RecipePreviousCooksInput(id: recipeID, limit: 1))
            try Task.checkCancellation()
            latestCook = result.items.first
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "recipe.previousCooks")
        }
    }

    private func lastTimeCard(_ latest: RecipePreviousCooksOutItemsItem) -> some View {
        let grams = latest.actualYieldGrams ?? latest.estimatedYieldGrams
        let containers = latest.yieldDetails?.containers.map(\.label).joined(separator: " + ")
        let summaryParts: [String] = [
            "\(ValueFormat.count(latest.scale, maxFractionDigits: 2))×",
            grams.map { "Made \($0) g" },
            containers,
        ].compactMap { $0 }
        let scaleDiffers = abs(latest.scale - factor) > 0.005

        return SheetCard {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(alignment: .firstTextBaseline) {
                    Text(
                        "Last time · \(DatePresentation.format(day: latest.date.rawValue, as: .weekdayMonthDay) ?? latest.date.rawValue)"
                    )
                    .cubbyEyebrow()
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Text(summaryParts.joined(separator: " · "))
                        .font(.cubbyData)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .lineLimit(1)
                }
                if let note = latest.cookNote, !note.isEmpty {
                    Text("“\(note)”")
                        .font(.cubbyEditorialBody)
                        .foregroundStyle(CubbyTokens.foreground)
                }
                if scaleDiffers {
                    let scaleText = ValueFormat.count(latest.scale, maxFractionDigits: 2)
                    Button("Use \(scaleText)× scale") {
                        factor = latest.scale
                    }
                    .buttonStyle(CubbyButtonStyle(role: .secondary))
                    .padding(.top, CubbyTokens.Space.xs)
                }
            }
        }
    }

    private var scaleControls: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            // Plain buttons on Mac: a segmented NSSegmentedControl inside this List row froze
            // AttributeGraph in a permanent layout loop.
            ChoiceStrip("Scale", selection: $factor, options: scaleOptions)
                .accessibilityIdentifier("recipe.workflow.scale")
            if customOpen {
                HStack {
                    TextField("Multiplier, such as 1.5", text: $customText)
                        #if os(iOS)
                            .keyboardType(.decimalPad)
                        #endif
                        .onSubmit(applyCustom)
                        .accessibilityIdentifier("recipe.workflow.custom")
                    Button("Apply", action: applyCustom)
                        .disabled(CoachingFormat.parseDecimal(customText) == nil)
                    Button("Cancel") {
                        customOpen = false
                        customText = ""
                    }
                }
            }
            // The other two ways to scale stay one tap away instead of permanently open.
            HStack(spacing: CubbyTokens.Space.md) {
                if !customOpen {
                    Button {
                        customOpen = true
                    } label: {
                        Text("Custom scale…")
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("recipe.workflow.customOpen")
                }
                if !weightOpen {
                    Button {
                        weightOpen = true
                    } label: {
                        Text("Scale to a total weight…")
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("recipe.workflow.weightOpen")
                }
            }
            .buttonStyle(.borderless)
            .font(.subheadline)
            if weightOpen { weightAnchor }
        }
    }

    /// "Make this much": the target weight is measured against the unscaled weight the server
    /// reported, by the same Rust rule web runs, so it never compounds on the current scale.
    @ViewBuilder private var weightAnchor: some View {
        if let baseWeight {
            HStack {
                TextField(
                    "Target total weight (g) — now \(ValueFormat.dualWeight(grams: baseWeight * factor))",
                    text: $weightText
                )
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
                .onSubmit(applyWeight)
                .accessibilityIdentifier("recipe.workflow.weight")
                Button("Apply", action: applyWeight)
                    .disabled(CoachingFormat.parseDecimal(weightText) == nil)
            }
        } else if coverageLoaded {
            Text("No weight conversion yet — add a unit mapping to scale by weight.")
                .font(.caption).foregroundStyle(.secondary)
        } else {
            LoadingIndicator(label: "Loading weights")
        }
    }

    private func applyWeight() {
        guard let target = CoachingFormat.parseDecimal(weightText), let baseWeight else { return }
        factor = RecipeScaling.factor(
            forTotalWeight: target, scaledWeight: baseWeight * factor, currentFactor: factor)
        weightText = ""
    }

    private var scaleOptions: [(value: Double, label: String)] {
        var options: [(value: Double, label: String)] = Self.presets.map { ($0.factor, $0.label) }
        if !Self.presets.contains(where: { $0.factor == factor }) {
            options.append((factor, ValueFormat.number(factor) + "×"))
        }
        return options
    }

    private func applyCustom() {
        guard let value = CoachingFormat.parseDecimal(customText) else { return }
        // The clamp (finite, positive, floored) is Rust's, not a Swift rule.
        factor = RecipeScaling.clamp(value)
        customText = ""
        customOpen = false
    }
}

/// Why a recipe's totals are incomplete, from the server's `recipe.costing-coverage` report. It
/// stays open in the continuous detail and hands the unscaled weight to the scale control.
struct RecipeCoverageSection: View {
    let recipeID: String
    @Binding var baseWeight: Double?
    @Binding var loaded: Bool
    @Environment(AppModel.self) private var appModel
    @State private var model: ReportSlotModel?

    static func resolveModel(
        current: ReportSlotModel?, recipeID: String, service: any ReportServing
    ) -> ReportSlotModel {
        if let current, current.id == recipeID { return current }
        return ReportSlotModel(slot: .recipeCostingCoverage, id: recipeID, service: service)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            CubbySectionHeader("Totals coverage", style: .group)
            if let presentation = model?.presentation {
                ReportBlocksView(report: presentation, host: nil, model: model)
                    .transformPreference(DetailSectionEmpty.self) { $0 = false }
            } else if let failure = model?.failure {
                InlineLoadFailure(message: failure) {
                    await model?.refresh()
                }
            } else {
                LoadingIndicator(label: "Loading")
            }
        }
        .accessibilityIdentifier("recipe.costingCoverage")
        .task(id: recipeID) {
            let next = Self.resolveModel(current: model, recipeID: recipeID, service: appModel.client)
            if model !== next {
                model = next
                baseWeight = nil
                loaded = false
            }
            await next.refresh()
            guard !Task.isCancelled, next.id == recipeID else { return }
            baseWeight = next.presentation?.figureValue("weightGrams")
            loaded = true
        }
    }
}

/// One method step per page, with its section's scaled quantities visible without disclosure.
struct RecipeCookModeView: View {
    @Bindable var session: RecipeCookingState.Session
    @Environment(\.dismiss) private var dismiss
    #if os(iOS)
        @Environment(\.dynamicTypeSize) private var dynamicTypeSize
        @State private var previousIdleTimerDisabled: Bool?
    #endif

    private var position: RecipeCookHandoff? {
        session.recipeID.map {
            RecipeCookHandoff(recipeID: $0, step: session.index, factor: session.factor)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: CubbyTokens.Space.md) {
                if session.plan.steps.isEmpty {
                    Text("This recipe has no method steps.").foregroundStyle(.secondary)
                } else {
                    Text("Step \(session.index + 1) of \(session.plan.steps.count)")
                        .font(.headline)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("recipe.cook.progress")
                    pager
                    controls
                }
            }
            .padding(CubbyTokens.Space.md)
            .navigationTitle(session.plan.title)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("recipe.cook.done")
                }
            }
        }
        .interactiveDismissDisabled()
        .userActivity(RecipeCookHandoff.activityType, element: position) { position, activity in
            position.update(activity, title: session.plan.title)
        }
        #if os(iOS)
            .onAppear {
                guard previousIdleTimerDisabled == nil else { return }
                previousIdleTimerDisabled = UIApplication.shared.isIdleTimerDisabled
                UIApplication.shared.isIdleTimerDisabled = true
            }
            .onDisappear {
                if let previousIdleTimerDisabled {
                    UIApplication.shared.isIdleTimerDisabled = previousIdleTimerDisabled
                }
                previousIdleTimerDisabled = nil
                AppHooks.cookActivity?.end()
            }
            // The Lock Screen shows the step on screen; a recipe without an id (previews) has none.
            .onChange(of: session.index, initial: true) { _, index in
                guard let recipeID = session.recipeID, session.plan.steps.indices.contains(index) else {
                    return
                }
                AppHooks.cookActivity?.show(
                    recipeID: recipeID, title: session.plan.title, step: index,
                    stepCount: session.plan.steps.count, stepText: session.plan.steps[index].text)
            }
        #endif
    }

    @ViewBuilder private var pager: some View {
        #if os(iOS)
            TabView(selection: $session.index) {
                ForEach(session.plan.steps) { step in
                    page(step).tag(step.id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
        #else
            page(session.plan.steps[session.index])
        #endif
    }

    private func page(_ step: RecipeCookPlan.Step) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if let name = step.sectionName {
                    Text("\(name) · step \(step.numberInSection)")
                        .font(.headline).foregroundStyle(.secondary)
                }
                Text(.init(step.text))
                    .font(.title)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("recipe.cook.step.\(step.id)")
                let section = session.plan.sections[step.sectionIndex]
                if !section.ingredients.isEmpty {
                    let formattedLines = session.plan.lines(for: section, factor: session.factor)
                    Text("Ingredients for this part").font(.headline)
                    ForEach(Array(zip(section.ingredients, formattedLines)), id: \.0.id) { _, text in
                        Text(text)
                            .font(.body)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            .frame(maxWidth: 720, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.vertical, CubbyTokens.Space.sm)
        }
    }

    /// Phone and iPad stack the controls at accessibility text sizes. macOS has no Dynamic Type,
    /// so the Mac stacks only when the sheet is too narrow for both side by side.
    @ViewBuilder private var controls: some View {
        #if os(macOS)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CubbyTokens.Space.md) { controlButtons }
                VStack(spacing: CubbyTokens.Space.sm) { controlButtons }
            }
            .font(.headline)
        #else
            let layout =
                dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: CubbyTokens.Space.sm))
                : AnyLayout(HStackLayout(spacing: CubbyTokens.Space.md))
            layout { controlButtons }
                .font(.headline)
                .fixedSize(horizontal: false, vertical: true)
        #endif
    }

    /// Arrow keys step through the method from a hardware keyboard on every platform.
    @ViewBuilder private var controlButtons: some View {
        Button {
            session.index -= 1
        } label: {
            Text("Previous")
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
        }
        .buttonStyle(.bordered)
        .disabled(session.index == 0)
        .keyboardShortcut(.leftArrow, modifiers: [])
        .accessibilityIdentifier("recipe.cook.previous")
        if session.index == session.plan.steps.count - 1 {
            Button {
                dismiss()
            } label: {
                Text("Done")
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
            }
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("recipe.cook.finish")
        } else {
            Button {
                session.index += 1
            } label: {
                Text("Next")
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
            }
            .buttonStyle(.borderedProminent)
            .keyboardShortcut(.rightArrow, modifiers: [])
            .accessibilityIdentifier("recipe.cook.next")
        }
    }
}
