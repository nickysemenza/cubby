import CubbyAPI
import CubbyAPISupport
import CubbyKitCore
import Foundation

/// One calendar record as a card, matching web's `calendar-kind-registry.tsx`: line 1 is the
/// record's image (or kind mark) and title; line 2 is context beside the money; line 3 is any
/// record gap, then detail, then the record's people. Empty lines are dropped.
public struct CalendarCard: Hashable, Sendable {
    public enum Tone: Hashable, Sendable { case standard, muted, warning, destructive, positive }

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

    /// How tentative a prospective delivery reads.
    public enum Tentative: Hashable, Sendable { case future, today, late }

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
    public var tentative: Tentative?
    public var detail: String?
    public var gap: String?
    public var people: [Person] = []

    public init() {}

    /// Line 2 and line 3 as one string, for places that show a single line.
    public var metadata: String? { Self.join([context, detail]) }
}

// MARK: - Building a card from the wire

extension CalendarCard {
    /// The card for one wire item on `today`; mirrors each kind's `card` in the web registry.
    // swiftlint:disable:next cyclomatic_complexity function_body_length
    static func make(_ item: CalendarRangeOutItemsItem, today: EpochDay) -> CalendarCard {
        var card = CalendarCard()
        switch item {
        case .meal(let meal):
            let fields = meal.source.fields
            let type = FieldEnvelope(fields.mealType)?.effectiveValue
            let kind = FieldEnvelope(fields.mealKind)?.effectiveValue
            card.imageURL = displayImageURL(fields.displayImages)
            card.money = knownBounds(meal.mealTotals.cost).map {
                Money(
                    text:
                        "\(ValueFormat.currencyRange(lower: $0.lower, upper: $0.upper))\($0.partial ? "+" : "")",
                    tone: .muted, symbol: nil)
            }
            card.context = join([
                type.flatMap { optionLabel(.meal, "mealType", $0) },
                kind.flatMap { $0.stringValue == "cooked" ? nil : optionLabel(.meal, "mealKind", $0) },
                knownBounds(meal.mealTotals.kcal).map { _ in
                    "\(ValueFormat.compactEstimate(meal.mealTotals.kcal, unit: .kcal)) kcal"
                },
            ])
            let title = normalized(meal.title)
            let recipes = (FieldEnvelope(fields.recipeNames)?.effectiveValue?.arrayValue ?? [])
                .compactMap(\.stringValue).filter { normalized($0) != title }
            card.detail = recipes.isEmpty ? nil : recipes.joined(separator: ", ")
            let gaps = FieldEnvelope(fields.dataQuality)?.effectiveValue?["gaps"]?.arrayValue?.count ?? 0
            card.gap = gaps == 0 ? nil : (gaps == 1 ? "1 gap" : "\(gaps) gaps")

        case .task(let task):
            card.statusSymbol = statusSymbol(task.status.rawValue)
            card.statusLabel = optionLabel(.task, "status", .string(task.status.rawValue))
            card.context = join([
                task.assignedProjectName.valueIfPresent ?? nil,
                FieldEnvelope(task.source.fields.trade)?.effectiveValue.flatMap {
                    optionLabel(.task, "trade", $0)
                },
            ])
            let span = spanLabel(start: task.startDate, end: task.endDateExclusive)
            card.detail = join([
                span ?? (task.status == .done ? nil : dueText(task.startDate, today: today)),
                task.subjectProductName,
            ])

        case .expense(let expense):
            let planned: Bool = expense.future
            let overdue = planned && day(expense.startDate) < today
            card.imageURL = displayImageURL(expense.source.fields.displayImages)
            card.money = spendingMoney(
                expense.cost, tone: overdue ? .destructive : planned ? .warning : .standard)
            card.context = join([planned ? "Planned" : nil, spendingContextText(expense.spendingContext)])
            if planned {
                card.detail = dueText(expense.startDate, today: today)
            } else {
                let vendor = FieldEnvelope(expense.source.fields.vendor)?.effectiveValue?.stringValue
                card.detail = join([
                    vendorContext(title: expense.title, vendor: vendor),
                    expense.productName,
                    FieldEnvelope(expense.source.fields.trade)?.effectiveValue.flatMap {
                        optionLabel(.task, "trade", $0)
                    },
                ])
            }
            card.people = people(purchaser: nil, context: expense.spendingContext)

        case .purchase(let purchase):
            card.imageURL = displayImageURL(purchase.source.fields.displayImages)
            card.money = spendingMoney(purchase.cost, tone: .standard)
            card.context = join([
                purchase.occurrence == .refund ? "Refund" : nil,
                spendingContextText(purchase.spendingContext),
            ])
            card.detail = purchaseDetail(purchase)
            card.people = people(purchaser: purchase.purchaser, context: purchase.spendingContext)

        case .project(let project):
            let kind = FieldEnvelope(project.source.fields.kind)?.effectiveValue
            card.statusSymbol = statusSymbol(project.status.rawValue)
            card.statusLabel = optionLabel(.project, "status", .string(project.status.rawValue))
            card.context = join([
                card.statusLabel,
                kind.flatMap { optionLabel(.project, "kind", $0) },
            ])
            card.detail = spanLabel(start: project.startDate, end: project.endDateExclusive)

        case .planting(let planting):
            card.imageURL = displayImageURL(planting.source.fields.displayImages)
            card.context = join([planting.milestone.rawValue.capitalized, planting.locationName])
            card.detail = planting.plannedWindow.map { "Window \($0)" }

        case .shipment(let shipment):
            let isETA = shipment.stage == .eta
            let start = day(shipment.startDate)
            card.imageURL = displayImageURL(shipment.source.fields.displayImages)
            if !isETA {
                card.money = Money(text: "Delivered", tone: .positive, symbol: .check)
            } else if start < today {
                card.money = Money(text: "Late", tone: .warning, symbol: .warning)
                card.tentative = .late
            } else if start == today {
                let status = shipment.statusLabel.flatMap { $0 == "Delivered" ? nil : $0 }
                card.money = Money(text: status ?? "Arriving today", tone: .standard, symbol: nil)
                card.tentative = .today
            } else {
                card.money = Money(text: "Expected", tone: .muted, symbol: nil)
                card.tentative = .future
            }
            card.context = compactTrackingNumber(shipment.trackingNumber)
            card.contextMono = card.context != nil
            card.contextFull = shipment.trackingNumber
            if let carrierName = shipment.carrierName, shipment.carrierId != nil {
                card.contextMark = ContextMark(
                    name: carrierName, imageURL: shipment.carrierImage?.preferredURL)
            }
            card.detail = isETA ? shipment.etaWindow : nil
            card.people = people(purchaser: shipment.purchaser, context: nil)

        case .outing(let outing):
            card.context = join([
                optionLabel(.outing, "kind", .string(outing.outingKind.rawValue)),
                outing.placeName,
            ])
            if outing.setCount > 0 {
                let unit = outing.setCount == 1 ? "set" : "sets"
                card.detail = "\(outing.setCount) \(unit)"
            }

        case .event(let event):
            return Self.event(
                allDay: event.allDay, recurring: event.recurring, startAt: event.startAt, endAt: event.endAt,
                location: event.location, calendars: event.calendars.map(\.name))
        case .unrecognized:
            break
        }
        return card
    }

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

    // MARK: Kind helpers

    private static func purchaseDetail(_ purchase: CalendarPurchaseItem) -> String? {
        let principal = purchase.lines.filter { $0.lineKind == .principal || $0.lineKind == .unclassified }
        let adjustments = purchase.lines.filter {
            !($0.lineKind == .principal || $0.lineKind == .unclassified)
        }
        let cardOnly = purchase.basis == .settlement
        switch principal.count {
        case 0:
            if cardOnly { return "Card only" }
            if let first = adjustments.first {
                return join([adjustments.count == 1 ? "1 line" : "\(adjustments.count) lines", first.name])
            }
            return vendorContext(title: purchase.title, vendor: purchase.vendor)
        case 1:
            let label = principal[0].productName ?? principal[0].name
            if normalized(label) == normalized(purchase.title) { return cardOnly ? "Card only" : nil }
            return label
        default:
            let names = principal.prefix(2).map { $0.productName ?? $0.name }.joined(separator: ", ")
            let more = principal.count > 2 ? " +\(principal.count - 2)" : ""
            return join(["\(principal.count) items", names + more])
        }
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

    /// The largest spending-category share, then the Projects the spending names.
    static func spendingContextText(_ context: CalendarSpendingContext?) -> String? {
        guard let context else { return nil }
        var category: String?
        if let first = context.spendingCategories.first {
            let rest = context.spendingCategories.count - 1
            category = [
                first.emoji, first.name, first.suggested == true ? "(AI suggestion)" : nil,
                rest > 0 ? "+\(rest)" : nil,
            ]
            .compactMap { $0.flatMap { $0.isEmpty ? nil : $0 } }.joined(separator: " ")
        }
        return join([category] + context.projectNames)
    }

    /// A refund keeps a real minus as well as its colour.
    private static func spendingMoney(_ amount: Double?, tone: Tone) -> Money? {
        guard let amount else { return nil }
        if amount < 0 {
            return Money(text: "−" + ValueFormat.currency(abs(amount)), tone: .positive, symbol: nil)
        }
        return Money(text: ValueFormat.currency(amount), tone: tone, symbol: nil)
    }

    // MARK: Shared helpers

    static func join(_ parts: [String?]) -> String? {
        let text = parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        return text.isEmpty ? nil : text
    }

    private static func normalized(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func vendorContext(title: String, vendor: String?) -> String? {
        guard let vendor, normalized(vendor) != normalized(title) else { return nil }
        return vendor
    }

    private static func day(_ date: PlainDate) -> EpochDay { CalendarDays.epochDay(date) ?? 0 }

    /// How far off a dated commitment is, for the ones a member still acts on.
    private static func dueText(_ date: PlainDate, today: EpochDay) -> String? {
        let days = day(date) - today
        if days < 0 { return days == -1 ? "Overdue 1 day" : "Overdue \(-days) days" }
        if days == 0 { return "Due today" }
        if days == 1 { return "Due tomorrow" }
        return days <= 14 ? "Due in \(days) days" : nil
    }

    /// "Dec 3 – Dec 9" for a multi-day item; nil for a single day.
    private static func spanLabel(start: PlainDate, end: PlainDate) -> String? {
        let first = day(start)
        let last = day(end) - 1
        guard last > first else { return nil }
        let crossesYear = CalendarDays.civil(first).year != CalendarDays.civil(last).year
        let preset: DatePresentation.Preset = crossesYear ? .dateShort : .monthDay
        let startLabel = DatePresentation.format(CalendarDays.date(first), as: preset)
        let endLabel = DatePresentation.format(CalendarDays.date(last), as: preset)
        return "\(startLabel) – \(endLabel)"
    }

    /// The tail of a tracking number: people match on the final digits, not the carrier prefix.
    static func compactTrackingNumber(_ number: String?, tail: Int = 7) -> String? {
        guard let trimmed = number?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if trimmed.count <= tail + 2 { return trimmed }
        return "…" + trimmed.suffix(tail)
    }

    private static func knownBounds(_ estimate: MeasureEstimate)
        -> (lower: Double, upper: Double?, partial: Bool)?
    {
        switch estimate {
        case .complete(let value): (value.lower, value.upper, false)
        case .partial(let value): (value.lower, value.upper, true)
        default: nil
        }
    }

    private static let statusSymbols: [String: CubbyIcon] = [
        "not_started": .incomplete, "planning": .notStarted, "later": .notStarted,
        "in_progress": .inProgress, "blocked": .paused, "done": .success,
    ]

    private static func statusSymbol(_ status: String) -> CubbyIcon? { statusSymbols[status] }

    /// The manifest's label for an enum value, else the value spelled plainly.
    private static func optionLabel(_ entity: EntityKey, _ field: String, _ value: JSONValue) -> String? {
        guard let raw = value.stringValue, !raw.isEmpty else { return nil }
        return EntityCatalog[entity].field(field)?.optionLabel(for: value)
            ?? sentenceCase(raw.replacingOccurrences(of: "_", with: " "))
    }

    /// "in progress" → "In progress", the case web labels use.
    private static func sentenceCase(_ text: String) -> String {
        text.prefix(1).uppercased() + text.dropFirst().lowercased()
    }

    private static func displayImageURL(_ envelope: JSONValue) -> URL? {
        JSONValue.object(["fields": .object(["displayImages": envelope])]).displayCoverURL
    }
}
