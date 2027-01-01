import Foundation

/// Lays out one record page for `native`, mirroring `planDetailPage` in
/// `apps/web/src/entity/entity-detail/plan/plan-detail-page.ts`. Pure and synchronous: the caller
/// reports each output's read state and which actions the member may take, and draws the returned
/// plan. Golden vectors in `packages/schemas/golden-vectors/detail-page-plan.json` hold web and
/// Swift to the same output.
public enum DetailPagePlanner {
    /// Overview limits shared with `PAGE_LIMITS` in `packages/schemas/src/record-page.ts`.
    public enum Limits {
        public static let figures = 3
        public static let rows = 6
        public static let photos = 12
        public static let photoStrip = 4
        public static let lines = 10
        /// Overview included; later tabs move to More.
        public static let tabs = 5
        /// Facts shown under figures before "All details" on a phone.
        public static let phoneFacts = 4
    }

    /// The page header's id in `linkTargets` and `quality` (`PAGE_HEADER`).
    public static let headerID = "header"

    /// Main-column weight order: answers first, then content, then folded evidence.
    private static let mainOrder: [SectionWeight] = [.answer, .content, .evidence]

    /// How far one read has got. Only `.empty`, or `.ready(count: 0)`, can hide a section.
    /// Matches web's `ReadLoad`.
    public enum ReadLoad: Equatable, Sendable {
        case pending
        case error
        /// The next read failed after an earlier one found another page, so the full view stays.
        case errorWithMore
        case empty
        /// Nothing to list, but the report still states a figure ("0 changed").
        case emptyWithFigure
        /// `count` is nil when nobody knows it: never a reason to draw 0. `kept` holds a count of
        /// 0 in place because something is asked about the output. `failed` marks a refresh that
        /// failed behind content still on screen.
        case ready(count: Int? = nil, kept: Bool = false, hasMore: Bool = false, failed: Bool = false)

        public enum State: String, Codable, Equatable, Sendable {
            case pending
            case error
            case empty
            case ready
        }

        public var state: State {
            switch self {
            case .pending: .pending
            case .error, .errorWithMore: .error
            case .empty, .emptyWithFigure: .empty
            case .ready: .ready
            }
        }

        public var count: Int? {
            if case .ready(let count, _, _, _) = self { return count }
            return nil
        }

        var hasMore: Bool {
            switch self {
            case .errorWithMore: true
            case .ready(_, _, let hasMore, _): hasMore
            default: false
            }
        }

        var hasFailed: Bool {
            if case .ready(_, _, _, let failed) = self { return failed }
            return state == .error
        }

        /// What a read's last answer and its latest error say together (web's `resolveQueryLoad`).
        /// Content stays beside a failed refresh; an earlier "nothing" does not, because the
        /// failure is then the only thing worth drawing.
        public static func resolved(_ answer: ReadLoad?, failed: Bool) -> ReadLoad {
            guard let answer else { return failed ? .error : .pending }
            guard failed else { return answer }
            switch answer {
            case .empty, .emptyWithFigure, .ready(0, _, _, _): return .error
            case .ready(let count, let kept, let hasMore, _):
                return .ready(count: count, kept: kept, hasMore: hasMore, failed: true)
            case .pending, .error, .errorWithMore: return answer
            }
        }
    }

    /// Opening order for a workflow section, fixed when the page opens.
    public enum Opening: String, Codable, Equatable, Sendable {
        case live
        case finished
    }

    /// Where the overflow of a capped section lives.
    public enum ViewAllTarget: String, Codable, Equatable, Sendable {
        case tab
        case record
    }

    /// One planned section ready to render.
    public struct PlannedSection: Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        public let state: ReadLoad.State
        public let body: RecordPageSection.Body
        /// Failed outputs to offer a retry for, even beside content that loaded.
        public let retry: [String]
        public let count: Int?
        /// Overview row/tile/line cap; nil draws everything.
        public let rows: Int?
        public let viewAll: ViewAllTarget?
        public let folded: Bool
        /// Allowed actions to offer while the section is empty.
        public let emptyActions: [String]
        /// Set on a workflow section only.
        public let opening: Opening?

        /// The section as its own tab or All draws it: every row, unfolded.
        public var asFullTab: PlannedSection {
            PlannedSection(
                id: id, title: title, state: state, body: body, retry: retry, count: count,
                rows: nil, viewAll: nil, folded: false, emptyActions: emptyActions,
                opening: opening)
        }

        /// Fallback full-tab representation when the member is already viewing a section tab and
        /// its own reload returns empty, so the tab stays open instead of dropping to Overview.
        public static func activeFallbackTab(for section: RecordPageSection) -> PlannedSection {
            PlannedSection(
                id: section.id, title: section.title, state: .empty, body: section.body,
                retry: [], count: 0, rows: nil, viewAll: nil, folded: false, emptyActions: [],
                opening: nil)
        }
    }

    /// An entry in the page's More menu.
    public enum MoreItem: Equatable, Sendable {
        /// A tab past the tab limit, or a tab-only section named in an inspector.
        case section(id: String, title: String)
        /// An empty section with an allowed action; choosing it reveals the section.
        case add(id: String, title: String, actions: [String])
        /// Every section on one page.
        case all
    }

    /// Where a link to a section lands.
    public struct LinkTarget: Equatable, Sendable {
        public enum Place: String, Codable, Equatable, Sendable {
            case header
            case main
            case side
            case tab
            case record
            case hidden
        }

        public let place: Place
        /// Unfold it before focusing.
        public let folded: Bool

        public init(place: Place, folded: Bool) {
            self.place = place
            self.folded = folded
        }
    }

    public struct Header: Equatable, Sendable {
        public let draws: [String]
        public let actions: [String]
    }

    public struct Plan: Equatable, Sendable {
        public let header: Header
        public let main: [PlannedSection]
        public let side: [PlannedSection]
        /// Tabs after Overview (which is always first and not listed).
        public let tabs: [PlannedSection]
        /// Tabs past the tab limit, reached from More.
        public let moreTabs: [PlannedSection]
        public let more: [MoreItem]
        /// Every section on `native`, plus `header`.
        public let linkTargets: [String: LinkTarget]
    }

    /// Every output a section shows on `native`: what decides whether it is empty.
    public static func sectionShows(_ section: RecordPageSection) -> [String] {
        switch section.body {
        case .figures(let figures):
            figures.map(\.outputKey)
        case .details(let fields):
            fields.map { "field:\($0)" }
        case .connected(let relations):
            relations.map { "relation:\($0)" } + section.draws
        default:
            section.draws
        }
    }

    /// How many recorded facts each side section shows on a phone before "All details",
    /// matching web's `allotPhoneFacts`.
    public static func allotPhoneFacts(_ recordedCounts: [Int], budget: Int = Limits.phoneFacts)
        -> [Int]
    {
        var used = 0
        return recordedCounts.map { count in
            let allowed = min(count, max(budget - used, 0))
            used += count
            return allowed
        }
    }

    /// Plans `page` for the `native` surface.
    public static func plan(
        page: RecordPageSpec,
        actions: [String],
        loadOf: (String) -> ReadLoad?,
        can: (String) -> Bool,
        opening: Opening? = nil,
        reveal: String? = nil,
        presentation: NativeDetailPresentation? = nil
    ) -> Plan {
        let declared = Dictionary(uniqueKeysWithValues: page.sections.map { ($0.id, $0) })
        let sections = presentation.map { $0.sections.compactMap { declared[$0.id] } } ?? page.sections
        let presentationSections = Dictionary(
            (presentation?.sections ?? []).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let onSurface = Set(sections.map(\.id))

        func settle(_ load: ReadLoad?) -> ReadLoad {
            guard let load else { return .pending }
            if case .ready(0, false, _, let failed) = load { return failed ? .error : .empty }
            return load
        }

        func load(_ output: String) -> ReadLoad {
            settle(loadOf(output))
        }

        /// A figure is its report's number, which can outlast the report's rows.
        func figureLoad(_ output: String) -> ReadLoad {
            let read = load(output)
            return read == .emptyWithFigure ? .ready() : read
        }

        func combine(_ loads: [ReadLoad]) -> ReadLoad.State {
            for state: ReadLoad.State in [.ready, .error, .pending]
            where loads.contains(where: { $0.state == state }) {
                return state
            }
            return .empty
        }

        func bodyOf(_ section: RecordPageSection) -> RecordPageSection.Body {
            switch section.body {
            case .figures(let figures):
                let filtered = figures.compactMap { figure -> RecordPageFigure? in
                    guard figureLoad(figure.outputKey).state != .empty else { return nil }
                    let jump = figure.jump.flatMap { onSurface.contains($0) ? $0 : nil }
                    return RecordPageFigure(
                        title: figure.title, qualifier: figure.qualifier, jump: jump,
                        kind: figure.kind)
                }
                return .figures(filtered)
            default:
                return section.body
            }
        }

        func buildPlanned(_ section: RecordPageSection) -> PlannedSection {
            let shows = sectionShows(section)
            let isFigures: Bool = if case .figures = section.body { true } else { false }
            let rowsOutput = isFigures ? nil : section.draws.first
            let rowsLoad = rowsOutput.map(load)
            let count = rowsLoad?.count
            // A photo strip's full view is a gallery, not the same rows continued.
            let held: Bool =
                switch (section.body, count) {
                case (_, nil): false
                case (.photos, let count?): section.limit.map { count > $0 } ?? false
                case (_, let count?): OverviewRows.holds(section.limit, total: count)
                }
            let overflows = held || rowsLoad?.hasMore == true
            var seenEmpty = Set<String>()
            let emptyCandidates =
                ([section.emptyKeep].compactMap { $0 } + section.emptyOffer)
                .filter { seenEmpty.insert($0).inserted }
            let policy = presentationSections[section.id]
            let workflowOpening: Opening? =
                if case .custom(_, let workflow, _) = section.body, workflow {
                    opening
                } else {
                    nil
                }
            return PlannedSection(
                id: section.id,
                title: section.title,
                state: combine(shows.map(isFigures ? figureLoad : load)),
                body: bodyOf(section),
                retry: (shows + section.reads).filter { load($0).hasFailed },
                count: count,
                rows: section.limit,
                viewAll: overflows ? .tab : nil,
                folded: policy?.folded ?? section.folded,
                emptyActions: (policy?.emptyActions ?? emptyCandidates).filter(can),
                opening: workflowOpening
            )
        }

        var mainByWeight: [SectionWeight: [PlannedSection]] = [
            .answer: [], .content: [], .evidence: [],
        ]
        var main: [PlannedSection] = []
        var side: [PlannedSection] = []
        var tabs: [PlannedSection] = []
        var addItems: [MoreItem] = []
        var linkTargets: [String: LinkTarget] = [
            headerID: LinkTarget(place: .header, folded: false)
        ]

        for section in sections {
            let planned = buildPlanned(section)
            let id = planned.id
            let policy = presentationSections[id]

            func place(_ wherePlaced: LinkTarget.Place) {
                linkTargets[id] = LinkTarget(
                    place: wherePlaced,
                    folded: wherePlaced != .tab && planned.folded)
            }

            let isWorkflow: Bool =
                if case .custom(_, let workflow, _) = section.body { workflow } else { false }
            let stays =
                planned.state != .empty
                || reveal == id
                || (policy?.keepWhenEmpty ?? (isWorkflow || (section.emptyKeep.map(can) ?? false)))

            if !stays {
                place(.hidden)
                if !planned.emptyActions.isEmpty {
                    addItems.append(.add(id: id, title: planned.title, actions: planned.emptyActions))
                }
                continue
            }

            if let policy {
                if policy.place == .record {
                    place(.record)
                    continue
                }
                if policy.place == .tab || planned.viewAll == .tab {
                    tabs.append(planned.asFullTab)
                }
                switch policy.place {
                case .main: place(.main); main.append(planned)
                case .side: place(.side); side.append(planned)
                case .tab: place(.tab)
                case .record: break
                }
                continue
            }

            if section.tab || planned.viewAll == .tab {
                tabs.append(planned.asFullTab)
            }
            if section.tab {
                place(.tab)
            } else if section.weight == .reference {
                place(.side)
                side.append(planned)
            } else {
                place(.main)
                mainByWeight[section.weight, default: []].append(planned)
            }
        }

        let maxTabs = max(0, Limits.tabs - 1)
        let visibleTabs = Array(tabs.prefix(maxTabs))
        let overflowTabs = Array(tabs.dropFirst(maxTabs))
        let more: [MoreItem] =
            overflowTabs.map { .section(id: $0.id, title: $0.title) }
            + addItems
            + [.all]

        return Plan(
            header: Header(
                draws: page.headerDraws,
                actions: (presentation?.actions.filter { actions.contains($0) } ?? actions).filter(can)),
            main: presentation == nil ? mainOrder.flatMap { mainByWeight[$0] ?? [] } : main,
            side: side,
            tabs: visibleTabs,
            moreTabs: overflowTabs,
            more: more,
            linkTargets: linkTargets
        )
    }
}

extension RecordPageFigure {
    /// The canonical output key (`field:`, `relation:`, `records:`, `chart:`, `report:`) matching
    /// `ResolvedFigure.output` on web.
    public var outputKey: String {
        switch kind {
        case .fields(let fields):
            "field:\(fields.first ?? "")"
        case .records(let viewKey):
            viewKey.hasPrefix("relation:") ? viewKey : "records:\(viewKey)"
        case .chart(let viewKey):
            "chart:\(viewKey)"
        case .report(let slot):
            "report:\(slot)"
        }
    }
}
