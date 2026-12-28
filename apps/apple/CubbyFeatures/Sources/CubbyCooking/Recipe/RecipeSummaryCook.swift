import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

// MARK: - Cook (Editorial Spread)

/// The Editorial Spread: a serif headnote, mise en place by section with tap-to-stage checkoffs
/// and a counter, then the method with large italic numerals, tap-to-complete steps and countdown
/// chips for the durations each step names. Kitchen mode is the existing full-screen cook pager.
struct RecipeCookSpreadView: View {
    let model: RecipeSummaryModel
    let recipeID: String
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
            .accessibilityIdentifier("recipe.summary.kitchenMode")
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
                    MiseRow(
                        text: lines[line.id] ?? line.name,
                        staged: staged.contains(line.id)
                    ) { toggle(&staged, line.id) }
                    if line.subRecipeID != nil {
                        SubRecipeDecisionStrip(line: line, alreadyMade: $alreadyMade)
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
                MethodStepRow(number: index + 1, text: step.text, done: completed.contains(step.id)) {
                    toggle(&completed, step.id)
                }
            }
        }
    }

    private func toggle(_ set: inout Set<Int>, _ id: Int) {
        if set.contains(id) { set.remove(id) } else { set.insert(id) }
    }
}

private struct MiseRow: View {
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

private struct MethodStepRow: View {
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
                .accessibilityHint("Tap to mark done")
                let timers = RecipeStepTimers.timers(in: text)
                if !timers.isEmpty {
                    WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                        ForEach(timers) { StepTimerChip(timer: $0) }
                    }
                }
            }
        }
    }
}

/// A countdown for one duration a step names: tap to start, pause or resume; it turns terracotta
/// at zero. Wall-clock based, so it stays right while the view is redrawn or scrolled away.
private struct StepTimerChip: View {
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
        return max(Int(endsAt.timeIntervalSince(date).rounded(.up)), 0)
    }

    private func icon(_ remaining: Int) -> CubbyIcon {
        if remaining == 0 { return .notification }
        return endsAt == nil ? .time : .pause
    }

    private func toggle() {
        let now = Date.now
        if let endsAt {
            let left = max(Int(endsAt.timeIntervalSince(now).rounded(.up)), 0)
            self.endsAt = nil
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
            ? String(format: "%d:%02d:%02d", hours, minutes, secs) : String(format: "%d:%02d", minutes, secs)
    }
}

// MARK: - Prep

/// Prep: what the pantry covers and what to buy (`recipe.availability`), the sub-recipes to make
/// ahead with their Make | Already made choice, and why any totals are incomplete
/// (`recipe.costing-coverage`). Every figure is the server's report.
struct RecipePrepView: View {
    let model: RecipeSummaryModel
    let recipeID: String
    let factor: Double
    @Binding var alreadyMade: Set<Int>

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Shopping and pantry", style: .editorial)
                ReportDetailSlot(slot: .recipeAvailability, id: recipeID)
                    .transformPreference(DetailSectionEmpty.self) { $0 = false }
            }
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
                            SubRecipeDecisionStrip(line: line, alreadyMade: $alreadyMade)
                        }
                    }
                }
            }
            ReceiptLedgerView(
                title: "Stations",
                lines: model.sections.map { section in
                    ReceiptLine(
                        id: "\(section.id)", label: section.name ?? "Ingredients",
                        detail:
                            "\(section.lines.count) lines · \(model.plan.steps.filter { $0.sectionIndex == section.id }.count) steps",
                        amount: section.grams.upper > 0
                            ? RecipeSummaryModel.massLabel(section.grams, factor: factor) : "—",
                        isFloor: section.isPartial, icon: .ingredient)
                })
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Totals coverage", style: .editorial)
                ReportDetailSlot(slot: .recipeCostingCoverage, id: recipeID)
                    .transformPreference(DetailSectionEmpty.self) { $0 = false }
            }
        }
    }
}

// MARK: - Matrix

/// Ingredient × component: one row per distinct ingredient, one column per section, each cell
/// the scaled mass (or the written amount when a line states no mass), then a total. `×2` flags
/// an ingredient used in two components; its total is the shopping figure.
struct RecipeMatrixView: View {
    let model: RecipeSummaryModel
    let factor: Double

    private struct MatrixRow: Identifiable {
        let id: String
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
        var order: [String] = []
        var byName: [String: MatrixRow] = [:]
        for line in model.lines {
            let key = line.name.lowercased()
            if byName[key] == nil {
                order.append(key)
                byName[key] = MatrixRow(id: key, name: line.name, cells: [:])
            }
            byName[key]?.cells[line.sectionID, default: []].append(line)
        }
        return order.compactMap { byName[$0] }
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
