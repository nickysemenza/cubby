import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Foundation
import Observation
import SwiftUI

/// The load/phase seam every specialist layout (calendar, board, gallery) shares:
/// the manifest names the layout id, the layout supplies only its fetch and its rows.
@MainActor @Observable
private final class SpecialistLoader<Value> {
    enum Phase {
        case loading
        case ready(Value)
        case failed(String)
    }

    private(set) var phase: Phase = .loading
    private var filters = EntityFilterState()
    private var fetch: (@MainActor (EntityFilterState) async throws -> Value)?

    func load(
        filters: EntityFilterState, fetch: @escaping @MainActor (EntityFilterState) async throws -> Value
    ) async {
        self.filters = filters
        self.fetch = fetch
        phase = .loading
        do {
            phase = .ready(try await fetch(filters))
        } catch {
            Diagnostics.report(error, context: "Load specialist view")
            phase = .failed(error.userMessage)
        }
    }

    func reload() async {
        guard let fetch else { return }
        await load(filters: filters, fetch: fetch)
    }

    /// Re-fetches behind what is shown: a ready screen stays up until the new value lands.
    func refreshInPlace() async {
        guard let fetch else { return }
        guard case .ready = phase else { return await reload() }
        do {
            phase = .ready(try await fetch(filters))
        } catch  where error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "Refresh specialist view")
            phase = .failed(error.userMessage)
        }
    }

    var isReady: Bool {
        if case .ready = phase { return true }
        return false
    }

    /// Runs a mutation, then re-fetches; a failure replaces the screen with the raw error.
    func perform(_ action: @MainActor () async throws -> Void) async {
        do {
            try await action()
            await reload()
        } catch {
            Diagnostics.report(error, context: "Update specialist view")
            phase = .failed(error.userMessage)
        }
    }
}

/// The declared list slots native draws: one case per slot `packages/schemas/src/native-coverage.ts`
/// marks `implemented`, so the compiler holds the two together.
enum ListSlotRegistry {
    @MainActor
    static func view(
        _ slot: ImplementedListSlotID, client: CubbyClient, filters: EntityFilterState
    ) -> AnyView {
        switch slot {
        case .mealCalendar: AnyView(MealCalendarListView(client: client, filters: filters))
        case .locationGallery: AnyView(LocationGalleryListView(client: client, filters: filters))
        }
    }
}

/// Loads once per host, filters and `reloadKey`, and keeps the value across a push and pop:
/// returning from a record re-fetches only when a mutation since touched `refreshKeys`.
private struct SpecialistLoadView<Value, Content: View>: View {
    private struct ReloadKey: Hashable {
        let host: String
        let filters: EntityFilterState
        let extra: AnyHashable
    }

    let loadingLabel: String
    let filters: EntityFilterState
    var reloadKey: AnyHashable = 0
    /// The entities whose mutation makes the shown value stale.
    var refreshKeys: Set<EntityKey> = []
    let fetch: @MainActor (EntityFilterState) async throws -> Value
    @ViewBuilder let content: (Value, SpecialistLoader<Value>) -> Content
    @Environment(AppModel.self) private var appModel
    @State private var loader = SpecialistLoader<Value>()
    @State private var loadedKey: ReloadKey?
    @State private var seenRevision = 0

    private var key: ReloadKey {
        ReloadKey(host: appModel.host, filters: filters, extra: reloadKey)
    }

    var body: some View {
        Group {
            switch loader.phase {
            case .loading:
                LoadingIndicator.screen(label: loadingLabel)
            case .failed(let message):
                LoadFailureView(title: "Couldn't load view", message: message) { await loader.reload() }
            case .ready(let value):
                content(value, loader)
            }
        }
        .task(id: key) {
            if loadedKey == key, loader.isReady { return }
            loadedKey = key
            seenRevision = appModel.entityMutationRevision
            await loader.load(filters: filters, fetch: fetch)
        }
        .task(id: appModel.entityMutationRevision) {
            let revision = appModel.entityMutationRevision
            guard revision > seenRevision else { return }
            seenRevision = revision
            guard loadedKey == key, !refreshKeys.isDisjoint(with: appModel.entityMutationKeys) else { return }
            await loader.refreshInPlace()
        }
        .refreshControl { await loader.reload() }
    }
}

private func wire(_ value: some Encodable) -> JSONValue {
    (try? JSONValue(encoding: value)) ?? .null
}

private extension Array where Element: Hashable {
    func uniqued() -> [Element] {
        Array(Set(self)).sorted { String(describing: $0) < String(describing: $1) }
    }
}

// MARK: - meal.calendar

/// A month of meals. `dayItemIDs` is the server's `days[day].itemIds` (which items cover each
/// day), narrowed to the filtered set — the client never compares spans itself.
private struct MealCalendarData {
    let items: [JSONValue]
    let dayItemIDs: [String: [String]]

    func meals(on day: String) -> [JSONValue] {
        let ids = Set(dayItemIDs[day] ?? [])
        return items.filter { $0["id"]?.stringValue.map(ids.contains) ?? false }
    }
}

/// A month of meals on the household's calendar, opening on today's month with today selected.
struct MealCalendarListView: View {
    let client: CubbyClient
    let filters: EntityFilterState
    @State private var month = Self.monthStart(of: .now)
    @State private var selectedDay = Self.calendar.component(.day, from: .now)

    /// The household's calendar: a device in another zone still opens on the household's today,
    /// and every day key matches the server's household days.
    private static var calendar: Calendar {
        var calendar = Calendar.current
        calendar.timeZone = HouseholdDay.timeZone
        return calendar
    }

    private static func monthStart(of date: Date) -> Date {
        calendar.date(from: calendar.dateComponents([.year, .month], from: date)) ?? date
    }

    var body: some View {
        let month = month
        SpecialistLoadView(
            loadingLabel: "Loading calendar", filters: filters, reloadKey: month, refreshKeys: [.meal],
            fetch: { filters in try await Self.meals(client: client, month: month, filters: filters) }
        ) { data, _ in
            ScrollView {
                VStack(alignment: .leading, spacing: FieldGuideTokens.Space.md) {
                    monthGrid(data)
                    Panel {
                        Text("\(selectedDay) \(month.formatted(Self.monthName))")
                            .font(.fieldGuideTitle)
                        let meals = data.meals(on: dayKey(selectedDay))
                        if meals.isEmpty {
                            Text("No meals planned").foregroundStyle(.secondary)
                        }
                        ForEach(meals.indices, id: \.self) { index in
                            let item = meals[index]
                            if let id = item["id"]?.stringValue {
                                NavigationLink(value: Route.entityDetail(.meal, id: id)) {
                                    RecordListRow(
                                        title: item["title"]?.stringValue ?? "Meal",
                                        symbol: EntityCatalog[.meal].sfSymbol
                                    ) {
                                        EntityQualityFact(key: .meal, id: id, raw: item)
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
                .padding(FieldGuideTokens.Space.md)
            }
        }
        // Today when the shown month holds it, else the first.
        .onChange(of: month) { _, shown in
            let calendar = Self.calendar
            selectedDay =
                calendar.isDate(shown, equalTo: .now, toGranularity: .month)
                ? calendar.component(.day, from: .now) : 1
        }
    }

    private static func meals(
        client: CubbyClient, month: Date, filters: EntityFilterState
    ) async throws -> MealCalendarData {
        let end = calendar.date(byAdding: .month, value: 1, to: month) ?? month
        let range = (from: HouseholdDay.string(for: month), to: HouseholdDay.string(for: end))
        let response = wire(try await client.mealCalendar(from: range.from, to: range.to))
        let items = response["items"]?.arrayValue ?? []
        let days = (response["days"]?.objectValue ?? [:]).mapValues {
            $0["itemIds"]?.arrayValue?.compactMap(\.stringValue) ?? []
        }
        if filters.isEmpty { return MealCalendarData(items: items, dayItemIDs: days) }
        let matched = try await client.listAllIDs(EntityCatalog[.meal], filters: filters)
        return MealCalendarData(
            items: items.filter { $0["id"]?.stringValue.map(matched.contains) ?? false },
            dayItemIDs: days.mapValues { $0.filter(matched.contains) })
    }

    private func dayKey(_ day: Int) -> String {
        HouseholdDay.string(for: Self.calendar.date(byAdding: .day, value: day - 1, to: month) ?? month)
    }

    private func monthGrid(_ data: MealCalendarData) -> some View {
        let calendar = Self.calendar
        let count = calendar.range(of: .day, in: .month, for: month)?.count ?? 30
        let leading = (calendar.component(.weekday, from: month) - calendar.firstWeekday + 7) % 7
        let columns = Array(repeating: GridItem(.flexible()), count: 7)
        return Panel {
            HStack {
                Button("Previous month", systemImage: "chevron.left") { shift(-1) }
                    .labelStyle(.iconOnly)
                Spacer()
                Text(month.formatted(Self.monthName.year())).font(.fieldGuideTitle)
                Spacer()
                Button("Next month", systemImage: "chevron.right") { shift(1) }
                    .labelStyle(.iconOnly)
            }
            LazyVGrid(columns: columns, spacing: FieldGuideTokens.Space.sm) {
                ForEach(0..<7, id: \.self) { offset in
                    Text(calendar.shortStandaloneWeekdaySymbols[(calendar.firstWeekday - 1 + offset) % 7])
                        .font(.caption2).foregroundStyle(.secondary)
                }
                ForEach(0..<(leading + count), id: \.self) { slot in
                    if slot < leading {
                        Color.clear.frame(height: 44)
                    } else {
                        let day = slot - leading + 1
                        let number = data.meals(on: dayKey(day)).count
                        Button {
                            selectedDay = day
                        } label: {
                            VStack(spacing: 2) {
                                Text("\(day)")
                                Text(number > 0 ? "\(number)" : " ")
                                    .font(.caption2).foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(
                                day == selectedDay ? FieldGuideTokens.interaction.opacity(0.15) : .clear
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(day), \(number) meals")
                    }
                }
            }
        }
    }

    private static var monthName: Date.FormatStyle {
        var style = Date.FormatStyle.dateTime.month(.wide)
        style.timeZone = HouseholdDay.timeZone
        return style
    }

    private func shift(_ months: Int) {
        month = Self.calendar.date(byAdding: .month, value: months, to: month) ?? month
    }
}

// MARK: - location.gallery

/// Every location in tree order, each indented under its parent, so the hierarchy reads the
/// same in a Mac browser column as on iPhone. A type or filter narrows to matches, drawn flat
/// because their parents may not be listed.
struct LocationGalleryListView: View {
    let client: CubbyClient
    let filters: EntityFilterState
    @State private var type = "all"
    @ScaledMetric(relativeTo: .subheadline) private var indent: CGFloat = 16

    private struct Line {
        let node: LocationTreeNode
        let depth: Int
    }

    private func locationType(_ node: LocationTreeNode) -> String? {
        FieldEnvelope(wire(node.fields.type))?.effectiveValue?.stringValue
    }

    var body: some View {
        SpecialistLoadView(
            loadingLabel: "Loading locations", filters: filters, refreshKeys: [.location],
            fetch: { filters in
                let tree = try await client.locationTree()
                var lines: [Line] = []
                func visit(_ node: LocationTreeNode, depth: Int) {
                    lines.append(Line(node: node, depth: depth))
                    for child in node.childNodes { visit(child, depth: depth + 1) }
                }
                for root in tree.roots { visit(root, depth: 0) }
                if filters.isEmpty { return lines }
                let matched = try await client.listAllIDs(EntityCatalog[.location], filters: filters)
                return lines.filter { matched.contains($0.node.id.rawValue) }
            }
        ) { lines, _ in
            List {
                Picker("Type", selection: $type) {
                    Text("All").tag("all")
                    ForEach(Array(Set(lines.compactMap { locationType($0.node) })).sorted(), id: \.self) {
                        Text($0.capitalized).tag($0)
                    }
                }
                ForEach(
                    lines.filter { type == "all" || locationType($0.node) == type }, id: \.node.id
                ) { line in
                    let node = line.node
                    NavigationLink(value: Route.entityDetail(.location, id: node.id.rawValue)) {
                        RecordListRow(
                            title: node.name,
                            imageURL: node.coverImageURL,
                            symbol: EntityCatalog[.location].sfSymbol
                        ) {
                            HStack(spacing: FieldGuideTokens.Space.xs) {
                                // The fact reads only `dataQuality`; encoding the whole node would re-encode its
                                // subtree and inventory once per row.
                                EntityQualityFact(
                                    key: .location, id: node.id.rawValue,
                                    raw: .object([
                                        "fields": .object(["dataQuality": wire(node.fields.dataQuality)])
                                    ]))
                                Text("\(node.totalItems) items · \(node.childNodes.count) sublocations")
                            }
                        }
                        .padding(
                            .leading, type == "all" && filters.isEmpty ? CGFloat(line.depth) * indent : 0)
                    }
                    .navigationLinkIndicatorVisibility(.hidden)
                    .recordListRowInsets()
                }
            }
            .recordListStyle()
        }
    }
}
