import CubbyKit
import SwiftUI

enum DetailActivityDate {
    static func day(for date: Date, allDay: Bool) -> String {
        guard allDay else { return HouseholdDay.string(for: date) }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withFullDate]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter.string(from: date)
    }
}

extension DetailActivityEvent {
    /// Whether Cubby, not a member, made this change.
    ///
    /// TODO: the detail activity read carries no actor, so no change can be attributed to Cubby
    /// and nothing folds until `detailActivityEventSchema` reports one.
    var madeByCubby: Bool { false }
}

/// A record's activity as list rows: day headings over the day's events, newest first. A run of
/// consecutive changes Cubby made folds into one "Cubby made N changes" row that opens in place,
/// so a member's own edits and dated records are not buried under field writes.
struct DetailActivitySection: View {
    let events: [DetailActivityEvent]
    let isLoadingMore: Bool
    let hasMore: Bool
    let onLoadMore: () -> Void

    enum Entry: Identifiable {
        case event(DetailActivityEvent)
        case cubby([DetailActivityEvent])

        var id: String {
            switch self {
            case .event(let event): event.id
            case .cubby(let events): "cubby:\(events.first?.id ?? "")"
            }
        }
    }

    struct Day: Identifiable {
        let id: String
        var entries: [Entry]
    }

    /// Events grouped by day in the order given, with each run of Cubby's changes folded.
    static func days(
        _ events: [DetailActivityEvent],
        isCubby: (DetailActivityEvent) -> Bool = { $0.madeByCubby }
    ) -> [Day] {
        var days: [Day] = []
        for event in events {
            let day = DetailActivityDate.day(for: event.date, allDay: event.allDay)
            if days.last?.id != day { days.append(Day(id: day, entries: [])) }
            let last = days.count - 1
            if isCubby(event) {
                if case .cubby(let run) = days[last].entries.last {
                    days[last].entries[days[last].entries.count - 1] = .cubby(run + [event])
                } else {
                    days[last].entries.append(.cubby([event]))
                }
            } else {
                days[last].entries.append(.event(event))
            }
        }
        return days
    }

    var body: some View {
        if events.isEmpty {
            Text("No activity yet.").foregroundStyle(.secondary)
        } else {
            ForEach(Self.days(events)) { day in
                Text(DatePresentation.plainDate(day.id)?.absolute ?? day.id)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .accessibilityAddTraits(.isHeader)
                ForEach(day.entries) { entry in
                    switch entry {
                    case .event(let event): activityRow(event)
                    case .cubby(let run): CubbyChangesRow(events: run) { activityContent($0) }
                    }
                }
            }
        }
        if hasMore {
            Button(isLoadingMore ? "Loading…" : "Show older") { onLoadMore() }
                .disabled(isLoadingMore)
                .frame(minHeight: FieldGuideTokens.touchTarget, alignment: .leading)
        }
    }

    @ViewBuilder
    private func activityRow(_ event: DetailActivityEvent) -> some View {
        let isRecord = event.kind == .record
        if isRecord, let shortcode = event.shortcode {
            NavigationLink(value: Route.entityDetail(event.entity, id: shortcode)) { activityContent(event) }
                .buttonStyle(.plain)
        } else {
            activityContent(event)
        }
    }

    private func activityContent(_ event: DetailActivityEvent) -> some View {
        let isRecord = event.kind == .record
        let entity = EntityCatalog[event.entity]
        let title = isRecord ? event.title : changeVerb(event.title)
        let subtitle = isRecord ? event.subtitle : changedFieldLabels(event)
        return RecordListRow(
            title: title,
            imageURL: isRecord ? event.imageURL : nil,
            symbol: entity.sfSymbol,
            thumbnailSize: 22
        ) {
            if isRecord {
                Text([entity.singular, subtitle].compactMap { $0 }.joined(separator: " · "))
            } else {
                Text(subtitle ?? entity.singular)
            }
        } rail: {
            if let cents = event.amountCents {
                Text(ValueFormat.currency(Double(cents) / 100))
                    .font(.fieldGuideData)
            } else if !event.allDay {
                Text(DatePresentation.timestamp(event.date).absolute)
                    .monospacedDigit()
            }
        } supplement: {
            EmptyView()
        }
    }

    private func changeVerb(_ action: String) -> String {
        switch action {
        case "create": "Created"
        case "update": "Updated"
        case "delete": "Deleted"
        default: action.capitalized
        }
    }

    private func changedFieldLabels(_ event: DetailActivityEvent) -> String? {
        event.subtitle?.split(separator: ", ").map { key in
            EntityCatalog[event.entity].field(String(key))?.label ?? String(key)
        }.joined(separator: ", ")
    }
}

/// One folded run of Cubby's changes; opening it lists each change in place.
private struct CubbyChangesRow<Row: View>: View {
    let events: [DetailActivityEvent]
    @ViewBuilder let row: (DetailActivityEvent) -> Row
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            ForEach(events, id: \.id) { row($0) }
        } label: {
            Label(
                events.count == 1 ? "Cubby made 1 change" : "Cubby made \(events.count) changes",
                systemImage: "sparkles"
            )
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .frame(minHeight: FieldGuideTokens.touchTarget)
        }
        .accessibilityIdentifier("detail.activity.cubby")
    }
}

#Preview("Activity") {
    let events: [DetailActivityEvent] = PreviewFixtures.decode(
        #"""
        [{"id":"a1","kind":"change","entity":"product","title":"update","subtitle":"brand",
          "date":"2026-03-04T17:12:00.000Z","allDay":false},
         {"id":"a2","kind":"change","entity":"product","title":"update","subtitle":"gtin",
          "date":"2026-03-04T16:40:00.000Z","allDay":false},
         {"id":"a3","kind":"record","entity":"expense","shortcode":"EXP-2345","title":"Bread flour",
          "date":"2026-03-02T00:00:00.000Z","allDay":true,"amountCents":690}]
        """#)
    List {
        Section("Activity") {
            DetailActivitySection(events: events, isLoadingMore: false, hasMore: true, onLoadMore: {})
        }
    }
}
