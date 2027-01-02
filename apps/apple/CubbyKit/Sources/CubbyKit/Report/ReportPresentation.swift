import CubbyAPI
import CubbyAPISupport
import Foundation

/// The server-composed `entityReport.get` blocks as plain values the one generic report view
/// draws. The server owns every figure and series; this only formats numbers and answers
/// view questions such as a stack's scale.
public struct ReportPresentation: Hashable, Sendable {
    public enum Tone: String, Hashable, Sendable { case positive, warning, destructive, muted }
    public enum Mark: Hashable, Sendable { case bar, stack, line }

    /// A record a bar or row links to; `entity` is the server's entity key.
    public struct Ref: Hashable, Sendable {
        public let entity: String
        public let id: String
    }

    public struct Figure: Hashable, Sendable, Identifiable {
        public var id: String { label }
        /// A stable name for a figure a client acts on instead of printing (`weightGrams`).
        public let key: String?
        public let label: String
        public let icon: CubbyIcon
        public let text: String
        /// The number behind the text, for a figure a client acts on.
        public let value: Double?
        public let tone: Tone?
    }

    public struct Bar: Hashable, Sendable, Identifiable {
        public var id: String { label }
        public let label: String
        public var value: Double
        public let text: String
        public let tone: Tone?
        public let ref: Ref?
    }

    public struct Chart: Hashable, Sendable {
        public let title: String?
        public let mark: Mark
        public var bars: [Bar]
        public let marker: Double?
        public let caption: String?

        /// A stack is scaled to whichever is larger so its marker stays on the bar when spend
        /// overruns the estimate.
        public var scaleMax: Double {
            max(marker ?? 0, bars.reduce(0) { $0 + $1.value })
        }
    }

    public struct Table: Hashable, Sendable {
        public struct Row: Hashable, Sendable, Identifiable {
            public let id: String
            public let cells: [String]
            public let ref: Ref?
            /// What some cells are beyond their text, by column index.
            public var cellKinds: [Int: CellKind] = [:]
            /// The row where its columns do not fit; nil reads its cells in order.
            public var compact: Compact? = nil
            /// The civil day behind `cells[date.column]`, so clients add a relative age.
            public var date: RowDate? = nil
            /// A row its table's footer leaves out, drawn quieter.
            public var muted: Bool = false
            /// The saved Prices this row speaks for; each has its own row-menu actions.
            public var savedPrices: [SavedPrice] = []

            /// Every record the cells name besides the one the row opens, in column order.
            public var otherRecords: [NamedRecord] {
                cellKinds.sorted { $0.key < $1.key }.flatMap { _, kind in
                    if case .records(let records) = kind { records } else { [] as [NamedRecord] }
                }
                .filter { $0.ref != ref }
            }

            /// The quiet detail line for a compact row, replacing the entry that matches
            /// `cells[date.column]` with the typed civil day so clients draw a live relative age.
            public var compactDetailSegments: [CompactDetailSegment] {
                if let compact {
                    let dateText = date.flatMap { cells.indices.contains($0.column) ? cells[$0.column] : nil }
                    var replacedDate = false
                    return compact.detail.map { entry in
                        if !replacedDate, let date, let dateText, entry == dateText {
                            replacedDate = true
                            return .relativeDate(day: date.day)
                        }
                        return .text(entry)
                    }
                }
                guard cells.count > 2 else { return [] }
                return (1..<(cells.count - 1)).map { index in
                    if let date, date.column == index {
                        return .relativeDate(day: date.day)
                    }
                    return .text(cells[index])
                }
            }

            /// Whether `compactDetailSegments` carries a typed relative-date segment.
            public var hasRelativeCompactDate: Bool {
                compactDetailSegments.contains {
                    if case .relativeDate = $0 { true } else { false }
                }
            }

            /// Whether the cell at `column` renders interactive record links.
            public func hasRecordLinks(at column: Int) -> Bool {
                if case .records(let records) = cellKinds[column] { !records.isEmpty } else { false }
            }

            /// Single spoken summary for a wide grid row (seller, date, price, and "not averaged"
            /// when muted) so VoiceOver announces the row once on its leading cell while record
            /// links and menus remain reachable.
            public var accessibilitySummary: String {
                var parts: [String] = []
                var mentionsNotAveraged = false
                for raw in cells {
                    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { continue }
                    let pieces =
                        trimmed
                        .components(separatedBy: "\n")
                        .flatMap { $0.components(separatedBy: " · ") }
                        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { !$0.isEmpty }
                    for piece in pieces {
                        if piece.caseInsensitiveCompare("not averaged") == .orderedSame {
                            mentionsNotAveraged = true
                        }
                        parts.append(piece)
                    }
                }
                if muted, !mentionsNotAveraged {
                    parts.append("not averaged")
                }
                return parts.joined(separator: ", ")
            }
        }
        public struct RowDate: Hashable, Sendable {
            public let column: Int
            public let day: String

            public init(column: Int, day: String) {
                self.column = column
                self.day = day
            }
        }
        public struct SavedPrice: Hashable, Sendable, Identifiable {
            public let id: String
            public let label: String
            public let estimated: Bool

            public init(id: String, label: String, estimated: Bool) {
                self.id = id
                self.label = label
                self.estimated = estimated
            }
        }
        public enum CompactDetailSegment: Hashable, Sendable {
            case text(String)
            case relativeDate(day: String)
        }
        public enum CellKind: Hashable, Sendable {
            case figure
            /// The records the cell's text names; none says the cell names no record.
            case records([NamedRecord])
        }
        public struct NamedRecord: Hashable, Sendable {
            public let label: String
            public let ref: Ref
        }
        /// The first cell, `value` beside it, then `detail` on one quiet line.
        public struct Compact: Hashable, Sendable {
            public let value: String
            public let detail: [String]
        }
        /// One closing row: a label under the first column, its value under the last.
        public struct Footer: Hashable, Sendable {
            public let label: String
            public let value: String
        }
        public let title: String?
        public let columns: [String]
        public let rows: [Row]
        public var footer: Footer? = nil
        /// The table is its section's list: the heading counts its rows, an overview holds some
        /// back, and a narrow screen draws each row's compact form. Other tables stay whole.
        public var holdsRows = false
        public let empty: String?
        public let truncated: Bool
    }

    /// Precision-aware report time, retaining unrecognized wire values for diagnostics.
    public enum RecordTime: Hashable, Sendable {
        case instant(Date)
        case date(String)
        case local(String, timezone: String?)
        case unknown(receiptAt: Date?)
        case unsupported(JSONValue)
    }

    /// A server-composed record row and its navigation, evidence and commands.
    public struct RecordRow: Hashable, Sendable, Identifiable {
        public var id: Int
        public let entity: EntityKey?
        public let recordID: String?
        public var title: String
        public let trailing: String?
        public let imageURL: URL?
        public let at: Date?
        public var time: RecordTime? = nil
        public var paths: [[ConnectedPathNode]] = []
        /// The list of other records this row summarises, opened from the trailing figure.
        public let listLink: ListLink?
        /// Verbs offered on this row only; the server decides when one applies.
        public let actions: [CollectionActionID]
        /// What a checked row names when it is not the opened record (a statement charge).
        public let key: String?
        /// Why the row cannot be checked; nil when it can.
        public let disabledReason: String?
        /// A timeline row's state (`done`, `skipped`, `not_reached`, …), drawn as its rail dot.
        public let stateKind: String?
        /// The row's state, then its toned chips (a run's approvals, findings and operations).
        public let badges: [Status]
        /// The row's text: an untoned line is its result, `muted` lines are evidence.
        public var lines: [Line]
        /// Who told Cubby about this row, most direct first.
        public var sources: [EventSource] = []
        /// Raw material kept out of the way (an operation's arguments).
        public let detailLabel: String?
        public let detailText: String?
        public var externalLinkLabel: String? = nil
        public var externalLinkURL: URL? = nil
        /// Which account or mailbox the link opens.
        public var externalLinkHint: String? = nil
        /// Commands on this row; each runs an existing operation after its declared confirmation.
        public let commands: [ReportCommand]
        /// A decision the person makes on this row (see `Records.form`).
        public let choice: Choice?
    }

    /// A decision the server asks for. The server words every label, ranks the suggestions and
    /// says what is required; nothing is preselected, so an answer starts empty
    /// (`ReportChoiceAnswers`).
    public struct Choice: Hashable, Sendable, Identifiable {
        public struct Option: Hashable, Sendable, Identifiable {
            public struct Pick: Hashable, Sendable {
                /// The entity the person searches for, as the server's entity key.
                public let entity: String
                public let label: String
            }
            /// A record the new one must be shown to differ from.
            public struct Record: Hashable, Sendable, Identifiable {
                public let id: String
                public let name: String
            }
            public let id: String
            public let label: String
            /// Choosing this option also picks one record of an entity.
            public let pick: Pick?
            /// Choosing this option also needs a written reason; this is the field's label.
            public let text: String?
            /// Choosing this option also needs, per record, a Source (url and quote) showing the
            /// new record differs from it: a Distinct-from decision.
            public let distinctFrom: [Record]
            /// Said once the option is chosen.
            public let hint: String?
        }

        /// A ranked record the server proposes for an option's pick.
        public struct Suggestion: Hashable, Sendable, Identifiable {
            public var id: String { "\(optionID):\(recordID)" }
            public let optionID: String
            public let entity: String
            public let recordID: String
            public let name: String
            public let label: String
            public let subtitle: String?
            public let badges: [String]
        }

        public let id: String
        public let label: String
        public let required: Bool
        public let options: [Option]
        public let suggestions: [Suggestion]
    }

    /// The one command a block's choices unlock: approve a prepared import.
    public struct Form: Hashable, Sendable {
        public struct Line: Hashable, Sendable {
            public let choiceID: String
            public let stableOrderID: String
            public let stableLineID: String
        }

        public struct Command: Hashable, Sendable {
            public let id: String
            public let label: String
            public let prominent: Bool
            /// Shown before anything is sent.
            public let confirm: String?
            public let runID: String
            public let prepareOperationID: String
            /// The block choice that carries the default trade; nil when no line needs one.
            public let tradeChoiceID: String?
            public let lines: [Line]
        }

        /// Choices for the whole block (a trade), answered beside the command.
        public let choices: [Choice]
        public let note: String
        /// What a row choice asks for, singular ("Product decision").
        public let noun: String
        public let completeText: String
        /// Why the command cannot run; nil when it can.
        public let disabledReason: String?
        public let command: Command
    }

    public struct Status: Hashable, Sendable {
        public let label: String
        public let tone: Tone?
    }

    /// A row state's chip tone, keyed by the wire value; running reads untoned.
    static let stateTone: [String: Tone] = [
        "done": .positive, "warning": .warning, "failed": .destructive,
        "skipped": .muted, "not_reached": .muted,
    ]

    /// The row's state leads its chips; web draws it as the row's mark instead.
    static func stateChip(label: String?, kind: String?) -> [Status] {
        label.map { [Status(label: $0, tone: kind.flatMap { stateTone[$0] })] } ?? []
    }

    public struct Line: Hashable, Sendable {
        public var text: String
        public let tone: Tone?
        public var ref: Ref? = nil
        public var url: URL? = nil

        public init(text: String, tone: Tone? = nil, ref: Ref? = nil, url: URL? = nil) {
            self.text = text
            self.tone = tone
            self.ref = ref
            self.url = url
        }
    }

    public struct ListLink: Hashable, Sendable {
        public let entity: EntityKey
        public let filters: [String: String]

        /// The list's filter state: each declared URL key mapped to its wire parameter.
        public var filterState: EntityFilterState {
            EntityFilterState(entity: entity, urlFilters: filters)
        }
    }

    /// Rows that are records of their own, with the verbs the slot offers (`CollectionActionID`).
    public struct Records: Hashable, Sendable {
        public var filmstrip = false
        /// Ordered stages drawn on a rail with a state dot per row, nearest source first.
        public var timeline = false
        /// True when the wire block declared any unrecognized `presentation` variant.
        public var hasOtherPresentation = false
        public var disclosureLabel: String? = nil
        public let title: String?
        public var totalCount: Int? = nil
        public var listLink: ListLink? = nil
        public var connectionSource: EntityRef? = nil
        public var connectionViewKey: String? = nil
        public var rows: [RecordRow]
        public let empty: String
        public let actions: [CollectionActionID]
        /// Large for evidence photos that must stay legible (a package label).
        public let largeThumbnails: Bool
        /// One line under the rows, such as a total.
        public let footer: String?
        /// Finance verbs with the server's word on each (`SectionActionID`).
        public let verbs: [Verb]
        /// Commands on the whole block (generate a walkthrough), each after its confirmation.
        public let commands: [ReportCommand]
        /// Row choices and the one command they unlock (approve a prepared import).
        public let form: Form?

        /// The decisions the rows ask for, in row order.
        public var rowChoices: [Choice] { rows.compactMap(\.choice) }

        public struct Verb: Hashable, Sendable, Identifiable {
            public var id: String { verb.rawValue }
            public let verb: SectionActionID
            public let label: String
            public let disabledReason: String?
        }

        public func verb(_ verb: SectionActionID) -> Verb? {
            verbs.first { $0.verb == verb }
        }

        /// These rows with `more` stacked after them (a later page).
        public func adding(_ more: [RecordRow]) -> Records {
            var result = self
            result.rows += more.enumerated().map { offset, row in
                var next = row
                next.id = rows.count + offset
                return next
            }
            return result
        }
    }

    public struct Progress: Hashable, Sendable {
        public let label: String
        public let processed: Double
        public let total: Double?
        public var summary: String
        public var detail: String

        public init(
            label: String, processed: Double, total: Double?, summary: String, detail: String
        ) {
            self.label = label
            self.processed = processed
            self.total = total
            self.summary = summary
            self.detail = detail
        }
    }

    public struct Checklist: Hashable, Sendable {
        public struct Item: Hashable, Sendable, Identifiable {
            public let id: String
            public let label: String
            public let state: ReportChecklistItemState
            public let stateLabel: String?
            public let tone: Tone?
            public let detail: String?
            public let value: String?
            public let weight: Double?
            public let tier: String?
            public let badge: Status?
            public let ref: Ref?
            public let listLink: ListLink?
            public let command: ReportCommand?
            public let stagePatch: StagePatchAction?

            public init(
                id: String,
                label: String,
                state: ReportChecklistItemState,
                stateLabel: String? = nil,
                tone: Tone? = nil,
                detail: String? = nil,
                value: String? = nil,
                weight: Double? = nil,
                tier: String? = nil,
                badge: Status? = nil,
                ref: Ref? = nil,
                listLink: ListLink? = nil,
                command: ReportCommand? = nil,
                stagePatch: StagePatchAction? = nil
            ) {
                self.id = id
                self.label = label
                self.state = state
                self.stateLabel = stateLabel
                self.tone = tone
                self.detail = detail
                self.value = value
                self.weight = weight
                self.tier = tier
                self.badge = badge
                self.ref = ref
                self.listLink = listLink
                self.command = command
                self.stagePatch = stagePatch
            }
        }

        public let title: String?
        public let summary: String?
        public let disclosureLabel: String?
        public let items: [Item]
        public let empty: String?

        public init(
            title: String? = nil,
            summary: String? = nil,
            disclosureLabel: String? = nil,
            items: [Item],
            empty: String? = nil
        ) {
            self.title = title
            self.summary = summary
            self.disclosureLabel = disclosureLabel
            self.items = items
            self.empty = empty
        }
    }

    public enum Block: Hashable, Sendable {
        case progress(Progress)
        case records(Records)
        case stats(title: String?, figures: [Figure])
        case chart(Chart)
        case table(Table)
        case checklist(Checklist)
        case note(String, tone: Tone?, strong: Bool)
        case unsupported(JSONValue)

        /// Whether an overview limit holds back rows of this block, matching web's `isCutTo` in
        /// `report-limit.ts`. Both `RecordPageLoadStore` (for View all) and `RecordsBlockView`
        /// (for row slicing) call this so they never disagree.
        public func isCutTo(_ limit: Int?) -> Bool {
            if case .table(let table) = self {
                return table.holdsRows && OverviewRows.holds(limit, total: table.rows.count)
            }
            guard case .records(let records) = self else { return false }
            return OverviewRows.holds(limit, total: records.rows.count)
                && !records.filmstrip
                && !records.timeline
                && !records.hasOtherPresentation
                && records.disclosureLabel == nil
                && records.form == nil
                && !records.rows.contains(where: { $0.choice != nil })
        }
    }

    public private(set) var blocks: [Block]

    /// Nothing to show and nothing to do: no blocks, or only empty lists. Matches web's
    /// `reportIsEmpty`, for what
    /// native draws, so a section hides exactly when its report would draw nothing.
    public var isEmpty: Bool {
        blocks.allSatisfy { block in
            switch block {
            case .table(let table): table.rows.isEmpty
            case .records(let records):
                records.rows.isEmpty && records.actions.isEmpty && records.verbs.isEmpty
                    && records.commands.isEmpty && records.form == nil
            case .checklist(let checklist): checklist.items.isEmpty
            default: false
            }
        }
    }

    /// The rows a report's section counts in its heading, matching web's `reportListCount`.
    public var listCount: Int? {
        for case .table(let table) in blocks where table.holdsRows { return table.rows.count }
        return nil
    }

    /// Returns a copy of this presentation with `blocks` replaced (preserving status/live/glance).
    public func replacingBlocks(_ newBlocks: [Block]) -> ReportPresentation {
        var copy = self
        copy.blocks = newBlocks
        return copy
    }

    /// The number behind the stats figure the server named `key` (nil when absent or unknown).
    public func figureValue(_ key: String) -> Double? {
        for case .stats(_, let figures) in blocks {
            if let figure = figures.first(where: { $0.key == key }) { return figure.value }
        }
        return nil
    }
    /// The record is still moving; clients poll while true.
    public let live: Bool
    /// The record's status as of this read.
    public let status: String?
    /// More of the same report; pass it back as the next request's cursor.
    public let nextCursor: String?
    /// The server's one-line summary of the report, shown on a closed fold.
    public let digest: String?
    /// The server's one-figure reading of the report for a glance cell, with its context line.
    public let glance: Glance?
    /// An `<entity>.operator` report's health line: whether the record's pipeline is ok, warning,
    /// failing or stalled, worded by the server with its Run, timings and failure links.
    public let operatorSummary: OperatorSummary?

    /// A glance cell's figure and the line under it, both worded by the server.
    public struct Glance: Hashable, Sendable {
        public let figure: String
        public let context: String?
        public let icon: CubbyIcon?
    }

    public init(_ report: EntityReportOut) {
        blocks = report.blocks.map(Self.block)
        live = report.live ?? false
        status = report.status
        nextCursor = report.nextCursor
        digest = report.digest
        // A report without a figure reads as its whole digest line.
        if let figure = report.figure ?? report.digest {
            glance = Glance(
                figure: figure, context: report.context,
                icon: Self.glanceIcon(in: blocks, figure: report.figure, digest: report.digest))
        } else {
            glance = nil
        }
        operatorSummary = report.operator
    }

    /// Converts standalone server-composed `[ReportBlock]` (from field explanations, receipts,
    /// run work presentations, or record traces) into a `ReportPresentation`.
    public init(blocks rawBlocks: [ReportBlock]) {
        blocks = rawBlocks.map(Self.block)
        live = false
        status = nil
        nextCursor = nil
        digest = nil
        glance = nil
        operatorSummary = nil
    }

    private static func glanceIcon(in blocks: [Block], figure: String?, digest: String?) -> CubbyIcon? {
        guard let figure, let digest else { return nil }
        // A stats digest starts with the leading figure's label and wire-formatted value.
        // Checking both identifies the statistic even when two values are the same.
        for case .stats(_, let figures) in blocks {
            guard let lead = figures.first else { continue }
            let prefix = "\(lead.label) \(figure)"
            if digest == prefix || digest.hasPrefix("\(prefix) · ") { return lead.icon }
        }
        return nil
    }

    private init(
        blocks: [Block], live: Bool, status: String?, nextCursor: String?, digest: String?,
        glance: Glance?, operatorSummary: OperatorSummary?
    ) {
        self.blocks = blocks
        self.live = live
        self.status = status
        self.nextCursor = nextCursor
        self.digest = digest
        self.glance = glance
        self.operatorSummary = operatorSummary
    }

    /// The report with `page` (the next cursor's read) stacked under it: records blocks with the
    /// same title gain the page's rows, and everything else stays as the first page had it.
    public func appending(_ page: ReportPresentation) -> ReportPresentation {
        appending(page, usingPageStatus: true)
    }

    func appending(_ page: ReportPresentation, usingPageStatus: Bool) -> ReportPresentation {
        var merged = blocks
        for case .records(let more) in page.blocks {
            if let index = merged.firstIndex(where: {
                if case .records(let existing) = $0 { existing.title == more.title } else { false }
            }), case .records(let existing) = merged[index] {
                merged[index] = .records(existing.adding(more.rows))
            } else {
                merged.append(.records(more))
            }
        }
        return ReportPresentation(
            blocks: merged, live: usingPageStatus ? page.live : live,
            status: usingPageStatus ? page.status : status, nextCursor: page.nextCursor,
            digest: digest, glance: glance, operatorSummary: operatorSummary)
    }

    private static func block(_ block: ReportBlock) -> Block {
        switch block {
        case .unrecognized(let raw): return .unsupported(raw)
        case .progress(let progress):
            return .progress(
                Progress(
                    label: progress.label, processed: progress.processed,
                    total: progress.total, summary: progress.summary, detail: progress.detail))
        case .stats(let stats):
            return .stats(
                title: stats.title,
                figures: stats.figures.map {
                    let fallback: CubbyIcon =
                        switch $0.format {
                        case .money: .money
                        case .count: .number
                        case .text, .unrecognized: .info
                        }
                    return Figure(
                        key: $0.id, label: $0.label,
                        icon: $0.icon.flatMap(CubbyIcon.init(rawValue:)) ?? fallback,
                        text: $0.format == .text
                            ? ($0.text ?? "—") : text($0.value, money: $0.format == .money),
                        value: $0.value, tone: $0.tone.flatMap { Tone(rawValue: $0.rawValue) })
                })
        case .chart(let chart):
            let money = chart.format == .money
            return .chart(
                Chart(
                    title: chart.title,
                    mark: chart.mark == .stack ? .stack : chart.mark == .line ? .line : .bar,
                    bars: chart.series.map {
                        Bar(
                            label: $0.label, value: $0.value, text: text($0.value, money: money),
                            tone: $0.tone.flatMap { Tone(rawValue: $0.rawValue) },
                            ref: $0.ref.map { Ref(entity: $0.entity, id: $0.id) })
                    },
                    marker: chart.marker, caption: chart.caption))
        case .table(let table):
            return .table(
                Table(
                    title: table.title, columns: table.columns,
                    rows: table.rows.map { row in
                        Table.Row(
                            id: row.id, cells: row.cells,
                            ref: row.ref.map { Ref(entity: $0.entity, id: $0.id) },
                            cellKinds: Dictionary(
                                uniqueKeysWithValues: (row.presentation ?? [:]).compactMap { key, value in
                                    guard let index = Int(key), let kind = cellKind(value) else { return nil }
                                    return (index, kind)
                                }),
                            compact: row.compact.map {
                                Table.Compact(value: $0.value, detail: $0.detail)
                            },
                            date: row.date.map { Table.RowDate(column: $0.column, day: $0.day) },
                            muted: row.muted ?? false,
                            savedPrices: (row.savedPrices ?? []).map {
                                Table.SavedPrice(id: $0.id, label: $0.label, estimated: $0.estimated)
                            })
                    },
                    footer: table.footer.map { Table.Footer(label: $0.label, value: $0.value) },
                    holdsRows: table.holdsRows ?? false,
                    empty: table.empty, truncated: table.truncated ?? false))
        case .schedule:
            // Schedule slots hand off before loading a report; retain unexpected wire blocks.
            return .unsupported(["kind": "schedule"])
        case .note(let note):
            return .note(
                note.text, tone: note.tone.flatMap { Tone(rawValue: $0.rawValue) },
                strong: note.strong ?? false)
        case .records(let records):
            return .records(Self.records(records))
        case .checklist(let checklist):
            return .checklist(Self.checklist(checklist))
        }
    }

    public static func checklist(_ checklist: ReportChecklist) -> Checklist {
        Checklist(
            title: checklist.title,
            summary: checklist.summary,
            disclosureLabel: checklist.disclosureLabel,
            items: checklist.items.map { item in
                Checklist.Item(
                    id: item.id,
                    label: item.label,
                    state: item.state,
                    stateLabel: item.stateLabel,
                    tone: item.tone.flatMap { Tone(rawValue: $0.rawValue) },
                    detail: item.detail,
                    value: item.value,
                    weight: item.weight,
                    tier: item.tier,
                    badge: item.badge.map {
                        Status(
                            label: $0.label,
                            tone: $0.tone.flatMap { Tone(rawValue: $0.rawValue) })
                    },
                    ref: item.ref.map { Ref(entity: $0.entity, id: $0.id) },
                    listLink: item.listLink.flatMap { link in
                        EntityKey(rawValue: link.entity).map {
                            ListLink(entity: $0, filters: link.filters)
                        }
                    },
                    command: item.command,
                    stagePatch: item.stagePatch)
            },
            empty: checklist.empty)
    }

    /// Nil for a cell native draws as its text alone.
    private static func cellKind(_ value: ReportBlockTableRowsItemPresentationValue) -> Table.CellKind? {
        switch value {
        case .figure: .figure
        case .records(let cell):
            .records(
                cell.records.map {
                    Table.NamedRecord(
                        label: $0.label, ref: Ref(entity: $0.ref.entity, id: $0.ref.id))
                })
        case .status, .links, .unrecognized: nil
        }
    }

    /// A records block as native draws it; a field explanation's resolution chain uses it too.
    public static func records(_ records: ReportRecordsBlock) -> Records {
        let isOtherPresentation: Bool =
            if case .unrecognized = records.presentation { true } else { false }
        return Records(
            filmstrip: records.presentation == .filmstrip,
            timeline: records.presentation == .timeline,
            hasOtherPresentation: isOtherPresentation,
            disclosureLabel: records.disclosureLabel,
            title: records.title, totalCount: records.totalCount,
            listLink: records.listLink.flatMap { link in
                EntityKey(rawValue: link.entity).map { ListLink(entity: $0, filters: link.filters) }
            },
            connectionSource: records.connection.map {
                EntityRef(entity: $0.source.entityKind, id: $0.source.entityId)
            }, connectionViewKey: records.connection?.viewKey,
            rows: records.rows.enumerated().map { index, row in
                RecordRow(
                    id: index, entity: row.entity.flatMap(EntityKey.init(rawValue:)),
                    recordID: row.id, title: row.title,
                    trailing: row.trailing, imageURL: row.imageUrl.flatMap(URL.init(string:)),
                    at: row.at.flatMap(DatePresentation.parse),
                    time: row.time.map { time -> RecordTime in
                        switch time {
                        case .instant(let value):
                            return .instant(value.value)
                        case .date(let value): return .date(value.value)
                        case .local(let value): return .local(value.value, timezone: value.timezone)
                        case .unknown(let value):
                            return .unknown(receiptAt: value.receiptAt)
                        case .unrecognized(let raw): return .unsupported(raw)
                        }
                    },
                    paths: row.paths ?? [],
                    listLink: row.listLink.flatMap { link in
                        EntityKey(rawValue: link.entity).map {
                            ListLink(entity: $0, filters: link.filters)
                        }
                    },
                    actions: (row.actions ?? []).compactMap {
                        CollectionActionID(rawValue: $0.rawValue)
                    },
                    key: row.key, disabledReason: row.disabledReason.valueIfPresent ?? nil,
                    stateKind: records.presentation == .timeline ? row.state?.kind.rawValue : nil,
                    badges: stateChip(label: row.state?.label, kind: row.state?.kind.rawValue)
                        + (row.badges ?? []).map {
                            Status(
                                label: $0.label,
                                tone: $0.tone.flatMap { Tone(rawValue: $0.rawValue) })
                        },
                    lines: (row.lines ?? []).map {
                        Line(
                            text: $0.text, tone: $0.tone.flatMap { Tone(rawValue: $0.rawValue) },
                            ref: $0.ref.map { Ref(entity: $0.entity, id: $0.id) },
                            url: $0.url.flatMap(URL.init(string:)))
                    },
                    sources: row.sources ?? [],
                    detailLabel: row.detail?.label, detailText: row.detail?.text,
                    externalLinkLabel: row.externalLink?.label,
                    externalLinkURL: row.externalLink.flatMap { URL(string: $0.url) },
                    externalLinkHint: row.externalLink?.hint,
                    commands: row.commands ?? [], choice: row.choice.map(choice))
            },
            empty: records.empty,
            actions: (records.actions ?? []).compactMap { CollectionActionID(rawValue: $0.rawValue) },
            largeThumbnails: records.thumbnail == .large, footer: records.footer,
            verbs: (records.verbs ?? []).compactMap { verb in
                SectionActionID(rawValue: verb.id.rawValue).map {
                    Records.Verb(
                        verb: $0, label: verb.label, disabledReason: verb.disabledReason)
                }
            },
            commands: records.commands ?? [],
            form: records.form.map { form in
                Form(
                    choices: form.choices.map(choice), note: form.note, noun: form.noun,
                    completeText: form.completeText, disabledReason: form.disabledReason,
                    command: Form.Command(
                        id: form.command.id, label: form.command.label,
                        prominent: form.command.prominent, confirm: form.command.confirm,
                        runID: form.command.request.runId,
                        prepareOperationID: form.command.request.prepareOperationId,
                        tradeChoiceID: form.command.request.tradeChoiceId,
                        lines: form.command.request.lines.map {
                            Form.Line(
                                choiceID: $0.choiceId, stableOrderID: $0.stableOrderId,
                                stableLineID: $0.stableLineId)
                        }))
            })
    }

    private static func choice(_ choice: ReportChoice) -> Choice {
        Choice(
            id: choice.id, label: choice.label, required: choice.required,
            options: choice.options.map {
                Choice.Option(
                    id: $0.id, label: $0.label,
                    pick: $0.pick.map { Choice.Option.Pick(entity: $0.entity, label: $0.label) },
                    text: $0.text?.label,
                    distinctFrom: ($0.distinctFrom ?? []).map {
                        Choice.Option.Record(id: $0.id, name: $0.name)
                    },
                    hint: $0.hint)
            },
            suggestions: (choice.suggestions ?? []).map {
                Choice.Suggestion(
                    optionID: $0.optionId, entity: $0.entity, recordID: $0.id, name: $0.name,
                    label: $0.label, subtitle: $0.subtitle, badges: $0.badges)
            })
    }

    /// Money and counts print as the web prints them; a missing figure is a dash, never zero.
    private static func text(_ value: Double?, money: Bool) -> String {
        guard let value else { return "—" }
        return money ? ValueFormat.currency(value) : ValueFormat.number(value)
    }

}

extension ReportPresentation {
    /// Unknown values and unsupported blocks are informative; only witnessed emptiness collapses.
    public var summaryIsEmpty: Bool {
        blocks.allSatisfy { block in
            switch block {
            case .stats(_, let figures): figures.isEmpty
            case .records(let records):
                records.rows.isEmpty && (records.totalCount ?? 0) == 0 && records.footer == nil
            case .table(let table): table.rows.isEmpty
            case .chart(let chart): chart.bars.isEmpty
            case .checklist(let checklist): checklist.items.isEmpty
            case .note(let text, _, _): text.isEmpty
            case .progress, .unsupported: false
            }
        }
    }
}
