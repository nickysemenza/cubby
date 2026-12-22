import CubbyAPI
import CubbyAPISupport
import CubbyKitCore
import Foundation

/// One calendar record as a card: line 1 is the record's image (or kind mark) and title; line 2 is
/// context beside the money; line 3 is any record gap, then detail, then the record's people. Empty
/// lines are dropped. The server words it (`calendar-card.ts`); this maps its tone and icon ids and
/// adds the images, marks and people.
public struct CalendarCard: Hashable, Sendable {
    public enum Tone: Hashable, Sendable { case standard, muted, accent, warning, destructive, positive }

    public struct Money: Hashable, Sendable {
        public let text: String
        public let tone: Tone
        /// An SF Symbol leading the figure (a delivered check, a late warning).
        public let symbol: CubbyIcon?
    }

    /// A small brand mark beside the context: a shipment's carrier logo.
    public struct ContextMark: Hashable, Sendable {
        public let name: String
        public let imageURL: URL?
    }

    public struct Person: Hashable, Sendable, Identifiable {
        public enum Role: Hashable, Sendable { case purchaser, beneficiary }
        public let id: String
        public let name: String
        public let role: Role
        public let inherited: Bool

        /// "Bought by Rebecca", "For Nicky".
        public var label: String { role == .purchaser ? "Bought by \(name)" : "For \(name)" }
    }

    /// The record's display image, when its kind shows one.
    public var imageURL: URL?
    /// A status glyph replacing the kind mark (a Task's or Project's status).
    public var statusSymbol: CubbyIcon?
    public var statusLabel: String?
    public var context: String?
    /// Tracking numbers read in tabular mono.
    public var contextMono = false
    /// The untruncated context, for accessibility.
    public var contextFull: String?
    public var contextMark: ContextMark?
    public var money: Money?
    public var detail: String?
    public var gap: String?
    public var people: [Person] = []

    public init() {}
}

// MARK: - Building a card from the wire

extension CalendarCard {
    /// The server's words for one wire item, beside what this client draws. A server that sends no
    /// card leaves the words out.
    static func make(_ item: CalendarRangeOutItemsItem) -> CalendarCard {
        var card = CalendarCard()
        switch item {
        case .meal(let meal):
            card.read(meal.card)
            card.imageURL = displayImageURL(meal.source.fields.displayImages)
        case .task(let task):
            card.read(task.card)
            card.statusSymbol = statusSymbols[task.status.rawValue]
        case .expense(let expense):
            card.read(expense.card)
            card.imageURL = displayImageURL(expense.source.fields.displayImages)
            card.people = people(purchaser: nil, context: expense.spendingContext)
        case .purchase(let purchase):
            card.read(purchase.card)
            card.imageURL = displayImageURL(purchase.source.fields.displayImages)
            card.people = people(purchaser: purchase.purchaser, context: purchase.spendingContext)
        case .project(let project):
            card.read(project.card)
            card.statusSymbol = statusSymbols[project.status.rawValue]
        case .planting(let planting):
            card.read(planting.card)
            card.imageURL = displayImageURL(planting.source.fields.displayImages)
        case .shipment(let shipment):
            card.read(shipment.card)
            card.imageURL = displayImageURL(shipment.source.fields.displayImages)
            card.contextMono = card.context != nil
            if let carrierName = shipment.carrierName, shipment.carrierId != nil {
                card.contextMark = ContextMark(
                    name: carrierName, imageURL: shipment.carrierImage?.preferredURL)
            }
            card.people = people(purchaser: shipment.purchaser, context: nil)
        case .outing(let outing):
            card.read(outing.card)
        case .event(let event):
            card.read(event.card)
        case .unrecognized:
            break
        }
        return card
    }

    private mutating func read(_ text: CalendarCardText?) {
        guard let text else { return }
        statusLabel = text.statusLabel
        context = text.context
        contextFull = text.contextFull
        detail = text.detail
        gap = text.gap
        money = text.money.map {
            Money(text: $0.text, tone: Tone($0.tone), symbol: $0.icon.flatMap(Self.symbol))
        }
    }

    private static func symbol(_ icon: CalendarCardIcon) -> CubbyIcon? {
        switch icon {
        case .delivered: .check
        case .warning: .warning
        case .unrecognized: nil
        }
    }

    /// A synthetic event, which no server worded.
    static func event(
        allDay: Bool, recurring: Bool, startAt: Date?, endAt: Date?, location: String?, calendars: [String]
    ) -> CalendarCard {
        var card = CalendarCard()
        card.context = join([eventTime(allDay: allDay, startAt: startAt, endAt: endAt), location])
        card.detail = join(calendars.map(Optional.some))
        card.statusLabel = recurring ? "Recurring" : nil
        if recurring { card.detail = join([card.detail, "Recurring"]) }
        return card
    }

    public static func eventTime(allDay: Bool, startAt: Date?, endAt: Date?) -> String? {
        if allDay { return "All day" }
        guard let startAt else { return nil }
        let formatter = DateIntervalFormatter()
        formatter.timeZone = HouseholdDay.timeZone
        formatter.dateStyle =
            endAt.map { HouseholdDay.string(for: $0) != HouseholdDay.string(for: startAt) } == true
            ? .medium : .none
        formatter.timeStyle = .short
        return formatter.string(from: startAt, to: endAt ?? startAt)
    }

    /// The effective purchaser, then every explicit beneficiary who differs (inherited ones stay in
    /// the inspector, as on web).
    private static func people(purchaser: CalendarParty?, context: CalendarSpendingContext?) -> [Person] {
        var marks: [Person] = []
        var seen = Set<String>()
        if let purchaser {
            marks.append(
                Person(
                    id: purchaser.id, name: purchaser.name, role: .purchaser, inherited: purchaser.inherited))
            seen.insert(purchaser.id)
        }
        for party in context?.parties ?? [] where !party.inherited && !seen.contains(party.id) {
            marks.append(Person(id: party.id, name: party.name, role: .beneficiary, inherited: false))
            seen.insert(party.id)
        }
        return marks
    }

    static func join(_ parts: [String?]) -> String? {
        let text = parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        return text.isEmpty ? nil : text
    }

    private static let statusSymbols: [String: CubbyIcon] = [
        "not_started": .incomplete, "planning": .notStarted, "later": .notStarted,
        "in_progress": .inProgress, "blocked": .paused, "done": .success,
    ]

    private static func displayImageURL(_ envelope: JSONValue) -> URL? {
        JSONValue.object(["fields": .object(["displayImages": envelope])]).displayCoverURL
    }
}

extension CalendarCard.Tone {
    init(_ wire: CalendarCardTone) {
        self =
            switch wire {
            case .default, .unrecognized: .standard
            case .muted: .muted
            case .accent: .accent
            case .warning: .warning
            case .destructive: .destructive
            case .positive: .positive
            }
    }
}
