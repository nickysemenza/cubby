import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// The Recipe Summary: Formula | Cook | Prep | Matrix over one shared scale. Cook leads on iPhone
/// (the kitchen device); Formula leads on iPad and Mac (planning and costing). The scale, the
/// anchor, the checkoffs and the Make | Already made choices are local view state, never written
/// back, as the scale is in `RecipeWorkflowView`; scaling itself is Rust's (`RecipeScaling`).
package struct RecipeSummaryView: View {
    let row: EntityRow
    @Environment(AppModel.self) private var appModel
    @State private var mode: Mode
    @State private var factor = 1.0
    /// Sub-recipe lines the cook already has made (weigh from the jar instead of making a batch).
    @State private var alreadyMade: Set<Int> = []
    @State private var previousCooks: [RecipePreviousCooksOutItemsItem] = []

    enum Mode: String, CaseIterable, Hashable {
        case formula, cook, prep, matrix

        var title: String {
            switch self {
            case .formula: "Formula"
            case .cook: "Cook"
            case .prep: "Prep"
            case .matrix: "Matrix"
            }
        }
    }

    package init(row: EntityRow) {
        self.row = row
        _mode = State(initialValue: Self.defaultMode)  // state-init-ok: per-device default view
    }

    private static var defaultMode: Mode {
        #if os(iOS)
            UIDevice.current.userInterfaceIdiom == .phone ? .cook : .formula
        #else
            .formula
        #endif
    }

    private static let presets: [(value: Double, label: String)] = [
        (0.5, "½×"), (1, "1×"), (2, "2×"), (3, "3×"),
    ]

    package var body: some View {
        if let plan = RecipeCookPlan(recipe: row.raw), !plan.sections.isEmpty {
            let model = RecipeSummaryModel(plan: plan, raw: row.raw)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
                ChoiceStrip("Recipe view", selection: $mode, options: Mode.allCases.map { ($0, $0.title) })
                    .accessibilityIdentifier("recipe.summary.mode")
                scaleStrip(plan)
                RecipeIdentitySection(row: row)
                if let latest = previousCooks.first {
                    lastTimeCard(latest)
                }
                switch mode {
                case .formula:
                    RecipeFormulaView(model: model, factor: factor, alreadyMade: $alreadyMade)
                case .cook:
                    RecipeCookSpreadView(
                        model: model, recipeID: row.id, factor: factor, alreadyMade: $alreadyMade)
                case .prep:
                    RecipePrepView(model: model, recipeID: row.id, factor: factor, alreadyMade: $alreadyMade)
                case .matrix:
                    RecipeMatrixView(model: model, factor: factor)
                }
                RecipeNutritionFacts(raw: row.raw, factor: factor)
            }
            .task(id: row.id) {
                await loadPreviousCooks()
            }
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                RecipeIdentitySection(row: row)
                Text("This recipe has no ingredients or method yet.")
                    .font(.cubbyEditorialBody)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
        }
    }

    private func scaleStrip(_ plan: RecipeCookPlan) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.md) {
            ChoiceStrip("Scale", selection: $factor, options: Self.presets.map { ($0.value, $0.label) })
                .fixedSize()
                .accessibilityIdentifier("recipe.summary.scale")
            if let makes = plan.yieldLabel(factor: factor) {
                Text("Makes \(makes)")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .lineLimit(1)
            }
        }
    }

    private func loadPreviousCooks() async {
        if let result = try? await appModel.client.recipePreviousCooks(
            RecipePreviousCooksInput(id: row.id, limit: 5)
        ) {
            previousCooks = result.items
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
                    Text("Last time · \(latest.date.rawValue)")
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
}

// MARK: - Formula

/// The formula table: Ingredient · Mass · Volume · Scaling %, banded by section with each
/// section's subtotal and share, a tappable % that re-anchors the 100% line, the sub-recipe
/// decision strip under its row, and a footer with weigh-out, cost and energy at this scale.
private struct RecipeFormulaView: View {
    let model: RecipeSummaryModel
    let factor: Double
    @Binding var alreadyMade: Set<Int>
    @State private var anchorOverride: Int?
    @Environment(\.horizontalSizeClass) private var sizeClass

    private var anchorID: Int? { anchorOverride ?? model.defaultAnchorID }
    private var showsVolume: Bool { sizeClass != .compact }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            anchorNote
            Grid(
                alignment: .leading, horizontalSpacing: CubbyTokens.Space.md,
                verticalSpacing: CubbyTokens.Space.xs
            ) {
                header
                ForEach(model.sections) { section in
                    sectionBand(section)
                    ForEach(section.lines) { line in
                        lineRow(line)
                        if line.subRecipeID != nil {
                            GridRow {
                                SubRecipeDecisionStrip(line: line, alreadyMade: $alreadyMade)
                                    .gridCellColumns(showsVolume ? 4 : 3)
                            }
                        }
                    }
                }
            }
            SummaryRule(strong: true)
            footer
            Text("◐ marks a missing input: that total is a floor.")
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    @ViewBuilder private var anchorNote: some View {
        if let anchorID, let anchor = model.lines.first(where: { $0.id == anchorID }) {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(.focus).font(.caption).accessibilityHidden(true)
                Text("100% = \(anchor.name)").font(.caption)
                if anchorOverride != nil {
                    Button("Reset") { anchorOverride = nil }
                        .buttonStyle(.borderless)
                        .font(.caption)
                }
            }
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private var header: some View {
        GridRow {
            Text("Ingredient")
            Text("Mass").gridColumnAlignment(.trailing)
            if showsVolume { Text("Volume") }
            Text("Scaling").gridColumnAlignment(.trailing)
        }
        .font(.cubbyLabel)
        .foregroundStyle(CubbyTokens.graphiteSecondary)
        .accessibilityAddTraits(.isHeader)
    }

    private func sectionBand(_ section: RecipeSummaryModel.Section) -> some View {
        GridRow {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(section.name ?? "Ingredients").font(.cubbyTitle)
                if section.grams.upper > 0 {
                    // A share is stated only when both masses are single figures.
                    let share =
                        section.grams.isPoint && model.totalGrams.isPoint
                        ? " · \(ValueFormat.count(section.grams.lower / model.totalGrams.lower * 100, maxFractionDigits: 1))%"
                        : ""
                    Text("\(RecipeSummaryModel.massLabel(section.grams, factor: factor))\(share)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if section.isPartial { SummaryFloorMarker(reason: "A line in this section states no mass") }
            }
            .gridCellColumns(showsVolume ? 4 : 3)
            .padding(.top, CubbyTokens.Space.sm)
        }
    }

    private func lineRow(_ line: RecipeSummaryModel.Line) -> some View {
        GridRow(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(line.name).font(.subheadline).foregroundStyle(CubbyTokens.foreground)
                if let modifier = line.modifier {
                    Text(modifier).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            massCell(line).gridColumnAlignment(.trailing)
            if showsVolume {
                Text(line.volume.map { RecipeScaling.scaleAndFormat([$0], by: factor).first ?? "" } ?? "")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            percentCell(line).gridColumnAlignment(.trailing)
        }
        .opacity(line.subRecipeID != nil && alreadyMade.contains(line.id) ? 0.7 : 1)
    }

    @ViewBuilder private func massCell(_ line: RecipeSummaryModel.Line) -> some View {
        if let grams = line.grams {
            Text(RecipeSummaryModel.massLabel(grams, factor: factor)).font(.cubbyData)
        } else {
            SummaryFloorMarker(reason: "This line states no mass")
        }
    }

    @ViewBuilder private func percentCell(_ line: RecipeSummaryModel.Line) -> some View {
        if let percent = model.scalingPercent(line, anchorID: anchorID) {
            let isAnchor = line.id == anchorID
            Button {
                anchorOverride = line.id
            } label: {
                Text(percentText(percent, isAnchor: isAnchor))
                    .font(.caption.monospacedDigit().weight(isAnchor ? .semibold : .regular))
                    .foregroundStyle(CubbyTokens.interaction)
                    .padding(.horizontal, isAnchor ? CubbyTokens.Space.xs : 0)
                    .background {
                        if isAnchor { Capsule().fill(CubbyTokens.linkSurface) }
                    }
                    .frame(minHeight: CubbyTokens.hitTarget)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
                isAnchor ? "Anchor, 100 percent" : "\(line.name), make this the 100 percent anchor")
        } else {
            Text("—").font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private func percentText(_ share: MeasuredBounds, isAnchor: Bool) -> String {
        func percent(_ value: Double) -> String {
            ValueFormat.count(value * 100, maxFractionDigits: isAnchor ? 0 : 1)
        }
        let (lower, upper) = (percent(share.lower), percent(share.upper))
        return lower == upper ? "\(lower)%" : "\(lower)–\(upper)%"
    }

    private var footer: some View {
        HeroFigureStripView(
            hero: SummaryFigure(
                "Weigh-out", value: RecipeSummaryModel.massLabel(model.totalGrams, factor: factor),
                isFloor: model.massIsPartial, icon: .weight),
            secondary: [
                SummaryFigure("Cost", amount: model.cost.scaled(by: factor), style: .currency, icon: .money),
                SummaryFigure(
                    "Energy", amount: model.calories.scaled(by: factor), style: .calories, icon: .calories),
            ].compactMap { $0 }
        )
    }
}

/// Make | Already made for one sub-recipe line, with the consequence in one plain line.
struct SubRecipeDecisionStrip: View {
    let line: RecipeSummaryModel.Line
    @Binding var alreadyMade: Set<Int>

    private var selection: Binding<Bool> {
        Binding(
            get: { alreadyMade.contains(line.id) },
            set: { made in
                if made { alreadyMade.insert(line.id) } else { alreadyMade.remove(line.id) }
            })
    }

    var body: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            ChoiceStrip(
                "\(line.name) source", selection: selection,
                options: [(false, "Make"), (true, "Already made")]
            )
            .fixedSize()
            Text(
                selection.wrappedValue
                    ? "Weigh it from the jar; no batch to make."
                    : "Make a batch first; its parts join the prep."
            )
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .lineLimit(2)
            if let id = line.subRecipeID {
                Spacer(minLength: 0)
                NavigationLink(value: Route.entityDetail(.recipe, id: id)) {
                    Image(.externalLink)
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                }
                .buttonStyle(.plain)
                .foregroundStyle(CubbyTokens.interaction)
                .accessibilityLabel("Open \(line.name)")
            }
        }
        .padding(.leading, CubbyTokens.Space.md)
    }
}
