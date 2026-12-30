import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

// MARK: - Formula

/// The formula table: Ingredient · Mass · Volume · Scaling %, banded by section with each
/// section's subtotal and share, a tappable % that re-anchors the 100% line, the sub-recipe
/// decision strip under its row, and a footer with weigh-out, cost and energy at this scale.
struct RecipeWorkflowFormulaView: View {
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
                                RecipeSubRecipeDecisionStrip(line: line, alreadyMade: $alreadyMade)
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
struct RecipeSubRecipeDecisionStrip: View {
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

// MARK: - Cook (Editorial Spread — kept mounted so timers and checkoffs survive view switches)

struct RecipeWorkflowCookView: View {
    let model: RecipeSummaryModel
    let recipeID: String?
    let factor: Double
    @Binding var alreadyMade: Set<Int>
    @Environment(AppModel.self) private var appModel
    @State private var staged: Set<Int> = []
    @State private var completed: Set<Int> = []

    var body: some View {
        let lines = model.plan.allLines(factor: factor)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            if let headnote = model.headnote {
                Text(headnote)
                    .font(.cubbyEditorialBody.italic())
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            mise(lines)
            method
            Button {
                appModel.recipeCooking.open(recipeID: recipeID, plan: model.plan, factor: factor)
            } label: {
                Label("Kitchen mode", icon: .cook)
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
            }
            .buttonStyle(CubbyButtonStyle(role: .primary, fullWidth: true))
            .disabled(model.plan.steps.isEmpty)
            .accessibilityIdentifier("recipe.workflow.kitchenMode")
        }
    }

    private func mise(_ lines: [Int: String]) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            CubbySectionHeader("Mise en place", style: .editorial) {
                Text("\(staged.count)/\(model.lines.count)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityLabel("\(staged.count) of \(model.lines.count) staged")
            }
            ForEach(model.sections) { section in
                if let name = section.name {
                    Text(name).cubbyEyebrow().padding(.top, CubbyTokens.Space.xs)
                }
                ForEach(section.lines) { line in
                    WorkflowMiseRow(
                        text: lines[line.id] ?? line.name,
                        staged: staged.contains(line.id)
                    ) { staged.formSymmetricDifference([line.id]) }
                    if line.subRecipeID != nil {
                        RecipeSubRecipeDecisionStrip(line: line, alreadyMade: $alreadyMade)
                    }
                }
            }
        }
    }

    private var method: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            CubbySectionHeader("Method", style: .editorial)
            if model.plan.steps.isEmpty {
                Text("This recipe has no method steps.").font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            ForEach(Array(model.plan.steps.enumerated()), id: \.element.id) { index, step in
                if step.numberInSection == 1, let name = step.sectionName {
                    Text(name).cubbyEyebrow()
                }
                WorkflowMethodStepRow(
                    number: index + 1, text: step.text, done: completed.contains(step.id)
                ) {
                    completed.formSymmetricDifference([step.id])
                }
            }
        }
    }

}

private struct WorkflowMiseRow: View {
    let text: String
    let staged: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Image(staged ? .checkboxChecked : .checkbox).symbolVariant(staged ? .fill : .none)
                    .foregroundStyle(staged ? CubbyTokens.positive : CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
                Text(text)
                    .font(.subheadline)
                    .strikethrough(staged, color: CubbyTokens.graphiteSecondary)
                    .foregroundStyle(staged ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(staged ? .isSelected : [])
        .accessibilityHint(staged ? "Staged" : "Tap to mark staged")
    }
}

private struct WorkflowMethodStepRow: View {
    let number: Int
    let text: String
    let done: Bool
    let action: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.md) {
            Text("\(number)")
                .font(.cubbyEditorialDisplay.italic())
                .foregroundStyle(done ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                .frame(minWidth: 28, alignment: .trailing)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Button(action: action) {
                    Text(text)
                        .font(.cubbyEditorialBody)
                        .strikethrough(done, color: CubbyTokens.graphiteSecondary)
                        .foregroundStyle(done ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Step \(number). \(text)")
                .accessibilityValue(done ? "Done" : "")
                .accessibilityHint(done ? "Marks the step as not done" : "Marks the step as done")
                let timers = RecipeStepTimers.timers(in: text)
                if !timers.isEmpty {
                    WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                        ForEach(timers) { WorkflowStepTimerChip(timer: $0) }
                    }
                }
            }
        }
    }
}

/// A countdown for one duration a step names: tap to start, pause or resume; it turns terracotta
/// at zero. Wall-clock based, so it stays right while the view is hidden or scrolled away.
private struct WorkflowStepTimerChip: View {
    let timer: RecipeStepTimers.Timer
    @State private var endsAt: Date?
    @State private var pausedRemaining: Int?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let remaining = remaining(at: context.date)
            Button(action: toggle) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Image(icon(remaining)).symbolVariant(remaining == 0 || endsAt != nil ? .fill : .none)
                        .accessibilityHidden(true)
                    Text(endsAt == nil && pausedRemaining == nil ? timer.label : Self.clock(remaining))
                        .monospacedDigit()
                }
                .font(.cubbyLabel)
                .foregroundStyle(remaining == 0 ? CubbyTokens.urgency : CubbyTokens.interaction)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .frame(minHeight: CubbyTokens.hitTarget)
                .background(
                    remaining == 0 ? CubbyTokens.urgencySurface : CubbyTokens.linkSurface,
                    in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Timer \(timer.label)")
            .accessibilityValue(remaining == 0 ? "Done" : Self.clock(remaining))
        }
    }

    private func remaining(at date: Date) -> Int {
        if let pausedRemaining { return pausedRemaining }
        guard let endsAt else { return timer.seconds }
        let remaining = endsAt.timeIntervalSince(date).rounded(.up)
        guard remaining > 0 else { return 0 }
        return min(Int(exactly: remaining) ?? timer.seconds, timer.seconds)
    }

    private func icon(_ remaining: Int) -> CubbyIcon {
        if remaining == 0 { return .notification }
        return endsAt == nil ? .time : .pause
    }

    private func toggle() {
        let now = Date.now
        if endsAt != nil {
            let left = remaining(at: now)
            endsAt = nil
            pausedRemaining = left == 0 ? nil : left
        } else {
            endsAt = now.addingTimeInterval(TimeInterval(pausedRemaining ?? timer.seconds))
            pausedRemaining = nil
        }
    }

    static func clock(_ seconds: Int) -> String {
        let hours = seconds / 3600
        let minutes = (seconds % 3600) / 60
        let secs = seconds % 60
        return hours > 0
            ? "\(hours):" + String(format: "%02d:%02d", minutes, secs)
            : String(format: "%d:%02d", minutes, secs)
    }
}

// MARK: - Prep

/// Prep: sub-recipes to make ahead (with Make | Already made), station mass/step summary, and
/// why any totals are incomplete (`recipe.costing-coverage`). Pantry availability lives in the
/// recipe page's dedicated `Availability` section so it is never drawn twice.
struct RecipeWorkflowPrepView: View {
    let model: RecipeSummaryModel
    let recipeID: String?
    let factor: Double
    @Binding var alreadyMade: Set<Int>

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
            if !model.subRecipes.isEmpty {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    CubbySectionHeader("Make ahead", style: .editorial) {
                        Text("\(model.subRecipes.count - alreadyMade.count) to make")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    ForEach(model.subRecipes) { line in
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(line.name).font(.subheadline.weight(.medium))
                            RecipeSubRecipeDecisionStrip(line: line, alreadyMade: $alreadyMade)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Stations", style: .editorial)
                SheetCard(padding: CubbyTokens.Space.md, spacing: 0) {
                    ForEach(Array(model.sections.enumerated()), id: \.element.id) { index, section in
                        if index > 0 { SheetCardDivider(inset: 0) }
                        let stepCount = model.plan.steps.filter { $0.sectionIndex == section.id }.count
                        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                Text(section.name ?? "Ingredients")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(CubbyTokens.foreground)
                                Text("\(section.lines.count) lines · \(stepCount) steps")
                                    .font(.caption)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                            Spacer(minLength: CubbyTokens.Space.sm)
                            HStack(spacing: CubbyTokens.Space.xs) {
                                Text(
                                    section.grams.upper > 0
                                        ? RecipeSummaryModel.massLabel(section.grams, factor: factor) : "—"
                                )
                                .font(.cubbyData)
                                if section.isPartial {
                                    SummaryFloorMarker(reason: "A line in this section states no mass")
                                }
                            }
                        }
                        .padding(.vertical, CubbyTokens.Space.xs)
                    }
                }
            }

            if let recipeID {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    CubbySectionHeader("Totals coverage", style: .editorial)
                    ReportDetailSlot(slot: .recipeCostingCoverage, id: recipeID)
                        .transformPreference(DetailSectionEmpty.self) { $0 = false }
                }
            }
        }
    }
}

// MARK: - Matrix

/// Ingredient × component: one row per distinct ingredient, one column per section, each cell
/// the scaled mass (or the written amount when a line states no mass), then a total. `×2` flags
/// an ingredient used in two components; its total is the shopping figure.
struct RecipeWorkflowMatrixView: View {
    let model: RecipeSummaryModel
    let factor: Double

    private struct MatrixRow: Identifiable {
        let id: RecipeSummaryModel.Line.TargetKey
        let name: String
        var cells: [Int: [RecipeSummaryModel.Line]]
        var uses: Int { cells.count }
        var grams: MeasuredBounds? {
            let all = cells.values.flatMap { $0 }
            guard all.allSatisfy({ $0.grams != nil }) else { return nil }
            return RecipeSummaryModel.sum(all.map(\.grams))
        }
    }

    private var rows: [MatrixRow] {
        var order: [RecipeSummaryModel.Line.TargetKey] = []
        var byTarget: [RecipeSummaryModel.Line.TargetKey: MatrixRow] = [:]
        for line in model.lines {
            let key = line.targetKey
            if byTarget[key] == nil {
                order.append(key)
                byTarget[key] = MatrixRow(id: key, name: line.name, cells: [:])
            }
            byTarget[key]?.cells[line.sectionID, default: []].append(line)
        }
        return order.compactMap { byTarget[$0] }
    }

    var body: some View {
        let rows = rows
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            CubbySectionHeader("Ingredient × component", style: .editorial)
            ScrollView(.horizontal) {
                Grid(
                    alignment: .leading, horizontalSpacing: CubbyTokens.Space.md,
                    verticalSpacing: CubbyTokens.Space.xs
                ) {
                    GridRow {
                        Text("Ingredient")
                        ForEach(model.sections) { Text($0.name ?? "Main").gridColumnAlignment(.trailing) }
                        Text("Total").gridColumnAlignment(.trailing)
                    }
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    ForEach(rows) { row in
                        Divider().gridCellUnsizedAxes(.horizontal)
                        GridRow(alignment: .firstTextBaseline) {
                            HStack(spacing: CubbyTokens.Space.xs) {
                                Text(row.name).font(.subheadline).lineLimit(1)
                                if row.uses > 1 {
                                    Text("×\(row.uses)").font(.caption2.monospacedDigit())
                                        .foregroundStyle(CubbyTokens.warningInk)
                                        .accessibilityLabel("used in \(row.uses) components")
                                }
                            }
                            ForEach(model.sections) { section in
                                cell(row.cells[section.id] ?? [])
                            }
                            total(row)
                        }
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
            }
            Text("◐ a line without a stated mass; its total is a floor.")
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    @ViewBuilder private func cell(_ lines: [RecipeSummaryModel.Line]) -> some View {
        if lines.isEmpty {
            Text("·").foregroundStyle(CubbyTokens.hairlineStrong).accessibilityLabel("Not used")
        } else if lines.allSatisfy({ $0.grams != nil }) {
            Text(RecipeSummaryModel.massLabel(RecipeSummaryModel.sum(lines.map(\.grams)), factor: factor))
                .font(.caption.monospacedDigit())
        } else {
            Text(
                lines.flatMap { RecipeScaling.scaleAndFormat(Array($0.amounts.prefix(1)), by: factor) }
                    .joined(separator: " + ")
            )
            .font(.caption.monospacedDigit())
            .foregroundStyle(CubbyTokens.foregroundSecondary)
            .lineLimit(1)
        }
    }

    @ViewBuilder private func total(_ row: MatrixRow) -> some View {
        if let grams = row.grams {
            Text(RecipeSummaryModel.massLabel(grams, factor: factor))
                .font(.caption.monospacedDigit().weight(.semibold))
        } else {
            HStack(spacing: CubbyTokens.Space.xs) {
                let known = RecipeSummaryModel.sum(row.cells.values.flatMap { $0 }.map(\.grams))
                if known.upper > 0 {
                    Text(RecipeSummaryModel.massLabel(known, factor: factor))
                        .font(.caption.monospacedDigit().weight(.semibold))
                }
                SummaryFloorMarker(reason: "A line states no mass")
            }
        }
    }
}
