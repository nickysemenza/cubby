import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// `recipe.workflow`: scale a recipe and cook it step by step. Scaling is Rust through CubbyKit's
/// `RecipeScaling` (the same code web runs as WASM); the scale and the cook-mode position are
/// local view state, never written back, as on web where they live only in the URL. What the
/// pantry covers, why the totals are incomplete, the unscaled weight a weight target measures
/// against, and the AI walkthrough are the server's reports (`recipe.availability`,
/// `recipe.costing-coverage`, `recipe.walkthrough`): this loads and draws them.
package struct RecipeWorkflowDetailSlot: View {
    let row: EntityRow

    package init(row: EntityRow) {
        self.row = row
    }

    package var body: some View {
        if let plan = RecipeCookPlan(recipe: row.raw), !plan.sections.isEmpty {
            RecipeWorkflowView(plan: plan, recipeID: row.id)
            RecipeIdentitySection(row: row)
        } else {
            RecipeIdentitySection(row: row)
            Text("This recipe has no ingredients or method yet.").foregroundStyle(.secondary)
        }
    }
}

struct RecipeWorkflowView: View {
    let plan: RecipeCookPlan
    /// The recipe's code, for the server's reports; nil in a preview.
    var recipeID: String?
    @State private var factor = 1.0
    @State private var customText = ""
    @State private var weightText = ""
    @State private var weightOpen = false
    @State private var customOpen = false
    @Environment(AppModel.self) private var appModel
    /// The unscaled total weight in grams, from the server's costing report; nil until it loads
    /// or when no ingredient line reaches grams.
    @State private var baseWeight: Double?
    @State private var coverageLoaded = false

    private static let presets: [(label: String, factor: Double)] = [
        ("½×", 0.5), ("1×", 1), ("2×", 2), ("3×", 3),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if let recipeID {
                ReportDetailSlot(slot: .recipeAvailability, id: recipeID)
                    .transformPreference(DetailSectionEmpty.self) { $0 = false }
            }
            // The resulting yield leads; the multiplier is how to change it.
            if let makes = plan.yieldLabel(factor: factor) {
                Text("Makes \(makes)").font(.headline)
                    .accessibilityIdentifier("recipe.workflow.yield")
            }
            scaleControls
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
                Label("Start cooking", icon: .cook)
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
            }
            .buttonStyle(.borderedProminent)
            .disabled(plan.steps.isEmpty)
            .accessibilityIdentifier("recipe.workflow.cook")
            if plan.steps.isEmpty {
                Text("This recipe has no method steps to cook through.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let recipeID {
                RecipeCoverageSection(
                    recipeID: recipeID, baseWeight: $baseWeight,
                    loaded: $coverageLoaded)
                OpenDetailGroup(title: "AI walkthrough") {
                    ReportDetailSlot(slot: .recipeWalkthrough, id: recipeID)
                        .transformPreference(DetailSectionEmpty.self) { $0 = false }
                }
                .accessibilityIdentifier("recipe.walkthrough")
            }
        }
    }

    private var scaleControls: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            // Plain buttons on Mac: a segmented NSSegmentedControl inside this List row froze
            // AttributeGraph in a permanent layout loop.
            ChoiceStrip("Scale", selection: presetSelection, options: scaleOptions)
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
                        .disabled(Double(customText) == nil)
                    Button("Cancel") {
                        customOpen = false
                        customText = ""
                    }
                }
            }
            // The other two ways to scale stay one tap away instead of permanently open.
            HStack(spacing: CubbyTokens.Space.md) {
                if !customOpen {
                    Button("Custom scale…") { customOpen = true }
                        .accessibilityIdentifier("recipe.workflow.customOpen")
                }
                if recipeID != nil, !weightOpen {
                    Button("Scale to a total weight…") { weightOpen = true }
                        .accessibilityIdentifier("recipe.workflow.weightOpen")
                }
            }
            .buttonStyle(.borderless)
            .font(.subheadline)
            if recipeID != nil, weightOpen { weightAnchor }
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
                    .disabled(Double(weightText) == nil)
            }
        } else if coverageLoaded {
            Text("No weight conversion yet — add a unit mapping to scale by weight.")
                .font(.caption).foregroundStyle(.secondary)
        } else {
            LoadingIndicator(label: "Loading weights")
        }
    }

    private func applyWeight() {
        guard let target = Double(weightText), let baseWeight else { return }
        factor = RecipeScaling.factor(
            forTotalWeight: target, scaledWeight: baseWeight * factor, currentFactor: factor)
        weightText = ""
    }

    private var scaleOptions: [(value: Double?, label: String)] {
        var options: [(value: Double?, label: String)] = Self.presets.map { (Optional($0.factor), $0.label) }
        if !Self.presets.contains(where: { $0.factor == factor }) {
            options.append((Optional(factor), ValueFormat.number(factor) + "×"))
        }
        return options
    }

    private var presetSelection: Binding<Double?> {
        Binding(
            get: { factor },
            set: { if let value = $0 { factor = value } })
    }

    private func applyCustom() {
        guard let value = Double(customText) else { return }
        // The clamp (finite, positive, floored) is Rust's, not a Swift rule.
        factor = RecipeScaling.clamp(value)
        customText = ""
        customOpen = false
    }
}

/// Why a recipe's totals are incomplete, from the server's `recipe.costing-coverage` report. It
/// stays open in the continuous detail and hands the unscaled weight to the scale control.
private struct RecipeCoverageSection: View {
    let recipeID: String
    @Binding var baseWeight: Double?
    @Binding var loaded: Bool
    @Environment(AppModel.self) private var appModel
    @State private var model: ReportSlotModel?

    var body: some View {
        OpenDetailGroup(title: "Totals coverage") {
            if let presentation = model?.presentation {
                ReportBlocksView(report: presentation, host: nil, model: model)
                    .transformPreference(DetailSectionEmpty.self) { $0 = false }
            } else if let failure = model?.failure {
                Text(failure).foregroundStyle(.secondary)
            } else {
                LoadingIndicator(label: "Loading")
            }
        }
        .accessibilityIdentifier("recipe.costingCoverage")
        .task(id: recipeID) {
            let next =
                model
                ?? ReportSlotModel(slot: .recipeCostingCoverage, id: recipeID, service: appModel.client)
            model = next
            await next.refresh()
            baseWeight = next.presentation?.figureValue("weightGrams")
            loaded = true
        }
    }
}

/// One method step per page, with its section's scaled quantities visible without disclosure.
struct RecipeCookModeView: View {
    @Bindable var session: RecipeCookingState.Session
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    #if os(iOS)
        @State private var previousIdleTimerDisabled: Bool?
    #endif

    private var position: RecipeCookHandoff? {
        session.recipeID.map { RecipeCookHandoff(recipeID: $0, step: session.index) }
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
