import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// A recipe can use the same ingredient in multiple preparations. Keep those
/// lines together while ranking recipes by their latest confirmed cook.
private struct RelatedRecipe: Identifiable {
    let id: String
    let name: String
    let lastCook: String?
    let lines: [String]

    static func rows(_ uses: [JSONValue]) -> [Self] {
        Dictionary(grouping: uses, by: { $0["recipe"]?["id"]?.stringValue })
            .compactMap { (id, values) -> Self? in
                guard let id, let name = values.first?["recipe"]?["name"]?.stringValue else { return nil }
                return Self(
                    id: id, name: name, lastCook: values.compactMap { $0["lastCookedAt"]?.stringValue }.max(),
                    lines: values.compactMap { $0["rawLine"]?.stringValue })
            }.sorted { left, right in
                if left.lastCook != right.lastCook { return (left.lastCook ?? "") > (right.lastCook ?? "") }
                return left.name.localizedStandardCompare(right.name) == .orderedAscending
            }
    }
}

struct RelatedRecipes: View {
    let row: EntityRow
    @State private var query = ""
    @State private var expanded = false
    var body: some View {
        let recipes = RelatedRecipe.rows(row.raw.recordValue("recipeUsages")?.arrayValue ?? [])
        if !recipes.isEmpty {
            let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
            let matches =
                search.isEmpty
                ? recipes
                : recipes.filter { recipe in
                    recipe.name.localizedStandardContains(search)
                        || recipe.lines.contains { $0.localizedStandardContains(search) }
                }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Used in recipes · " + String(recipes.count)).cubbyEyebrow().accessibilityAddTraits(
                    .isHeader)
                if recipes.count > 3 || !query.isEmpty {
                    TextField("Find a recipe or ingredient line", text: $query).textFieldStyle(.roundedBorder)
                }
                if matches.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Text("No matches · Clear search")
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                }
                ForEach(matches.prefix(expanded || !search.isEmpty ? matches.count : 3)) { recipe in
                    Separator()
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        RecordReferenceLink(
                            ref: RecordReference(entity: .recipe, id: recipe.id, title: recipe.name),
                            hasMenu: false)
                        if let cooked = recipe.lastCook {
                            let formatted =
                                DatePresentation.format(day: cooked, as: .weekdayMonthDay)
                                ?? DatePresentation.value(cooked, compact: true)?.absolute
                                ?? cooked
                            Text("Cooked \(formatted)")
                                .font(.caption.monospacedDigit())
                        }
                        ForEach(recipe.lines.stableKeyed { $0 }) { entry in
                            Text(entry.value).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                if recipes.count > 3 && search.isEmpty {
                    Button {
                        expanded.toggle()
                    } label: {
                        Text(expanded ? "Show fewer recipes" : "All \(recipes.count) recipes")
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                }
            }
        }
    }
}
