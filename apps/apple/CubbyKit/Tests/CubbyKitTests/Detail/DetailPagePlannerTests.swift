import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// Shared with `apps/web/generator/entities/plan-detail-page.unit.test.ts`: both web
/// and Swift plan `native` record pages identically from
/// `packages/schemas/golden-vectors/detail-page-plan.json`.
@Suite("Detail page planner golden vectors")
struct DetailPagePlannerTests {
    private struct VectorFile: Decodable {
        let cases: [VectorCase]
    }

    private struct VectorCase: Decodable {
        let name: String
        let page: TSResolvedPage
        let presentation: NativeDetailPresentation?
        let loads: [String: TSReadLoad]
        let can: [String]
        let opening: DetailPagePlanner.Opening?
        let reveal: String?
        let expected: ExpectedPlan
    }

    private struct TSReadLoad: Decodable {
        let state: DetailPagePlanner.ReadLoad.State
        let count: Int?
        let kept: Bool?
        let hasMore: Bool?
        let figure: Bool?
        let error: Bool?

        var native: DetailPagePlanner.ReadLoad {
            switch state {
            case .pending: .pending
            case .error: hasMore == true ? .errorWithMore : .error
            case .empty: figure == true ? .emptyWithFigure : .empty
            case .ready:
                .ready(
                    count: count, kept: kept ?? false, hasMore: hasMore ?? false,
                    failed: error ?? false)
            }
        }
    }

    private struct TSResolvedPage: Decodable {
        struct Header: Decodable { let draws: [String] }
        struct Remainder: Decodable {
            let fields: [String]
            let relations: [String]
        }
        struct EmptyPolicy: Decodable {
            let keep: String?
            let offer: [String]
        }
        struct Figure: Decodable {
            let title: String
            let output: String
            let qualifier: String?
            let jump: String?

            var native: RecordPageFigure {
                let kind: RecordPageFigure.Kind
                if output.hasPrefix("field:") {
                    kind = .fields(fields: [String(output.dropFirst("field:".count))])
                } else if output.hasPrefix("relation:") {
                    kind = .records(viewKey: output)
                } else if output.hasPrefix("records:") {
                    kind = .records(viewKey: String(output.dropFirst("records:".count)))
                } else if output.hasPrefix("chart:") {
                    kind = .chart(viewKey: String(output.dropFirst("chart:".count)))
                } else if output.hasPrefix("report:") {
                    kind = .report(slot: String(output.dropFirst("report:".count)))
                } else {
                    fatalError("Unsupported figure output \(output)")
                }
                return RecordPageFigure(title: title, qualifier: qualifier, jump: jump, kind: kind)
            }
        }
        struct Section: Decodable {
            let id: String
            let title: String
            let body: JSONValue
            let draws: [String]
            let reads: [String]
            let surfaces: [String]
            let weight: SectionWeight
            let folded: Bool
            let tab: Bool
            let limit: Int?
            let empty: EmptyPolicy
        }

        let header: Header
        let actions: [String]
        let sections: [Section]
        let remainder: [String: Remainder]
        let quality: [String: [String: String?]]

        func nativePageSpec() throws -> RecordPageSpec {
            let nativeRemainder = remainder["native"] ?? Remainder(fields: [], relations: [])
            let nativeSections: [RecordPageSection] =
                try sections
                .filter { $0.surfaces.contains("native") }
                .map { section in
                    let kind = section.body["kind"]?.stringValue ?? ""
                    let body: RecordPageSection.Body
                    switch kind {
                    case "figures":
                        let data = try JSONEncoder().encode(section.body["figures"] ?? .array([]))
                        let figs = try JSONDecoder().decode([Figure].self, from: data)
                        body = .figures(figs.map(\.native))
                    case "facts":
                        let fields = section.body["fields"]?.arrayValue?.compactMap(\.stringValue) ?? []
                        body = .facts(fields: fields)
                    case "relation":
                        let relation = section.body["relation"]?.stringValue ?? ""
                        let contextFields =
                            section.body["contextFields"]?.arrayValue?.compactMap(\.stringValue) ?? []
                        let filterDescriptor =
                            section.body["filter"]?["descriptor"]?.stringValue ?? ""
                        let planData = try JSONEncoder().encode(section.body["plan"] ?? .object([:]))
                        let plan = try JSONDecoder().decode(RelationSectionPlan.self, from: planData)
                        body = .relation(
                            RelationSectionSpec(
                                contextFields: contextFields, relation: relation, plan: plan,
                                filterDescriptor: filterDescriptor, prefill: nil, columns: nil,
                                sort: nil, groupBy: nil, limit: nil, empty: nil))
                    case "report":
                        body = .report(
                            slot: section.body["report"]?.stringValue ?? "",
                            explains: section.body["explains"]?.stringValue)
                    case "chart":
                        body = .chart(viewKey: section.body["view"]?.stringValue ?? "")
                    case "timeline":
                        let mode =
                            TimelineSectionMode(rawValue: section.body["mode"]?.stringValue ?? "events")
                            ?? .events
                        body = .timeline(mode: mode)
                    case "custom":
                        body = .custom(
                            id: "synthetic.\(section.id)",
                            workflow: section.body["workflow"]?.boolValue ?? false,
                            explains: section.body["explains"]?.stringValue)
                    case "details":
                        body = .details(fields: nativeRemainder.fields)
                    case "connected":
                        body = .connected(relations: nativeRemainder.relations)
                    case "photos":
                        body = .photos
                    case "documents":
                        body = .documents
                    case "activity":
                        body = .activity
                    default:
                        fatalError("Unknown section body kind \(kind)")
                    }
                    return RecordPageSection(
                        id: section.id, title: section.title, weight: section.weight,
                        folded: section.folded, tab: section.tab, limit: section.limit,
                        draws: section.draws, reads: section.reads, emptyKeep: section.empty.keep,
                        emptyOffer: section.empty.offer, loadOnOpen: nil, body: body)
                }
            let nativeQuality = Dictionary(
                uniqueKeysWithValues: quality.compactMap { check, surfaces -> (String, RecordPageQuality)? in
                    guard let target = surfaces["native"] ?? nil else { return nil }
                    return (check, RecordPageQuality(section: target, field: nil))
                })
            return RecordPageSpec(
                headerDraws: header.draws, sections: nativeSections, quality: nativeQuality)
        }
    }

    private struct ExpectedSection: Decodable, Equatable {
        let id: String
        let title: String
        let state: DetailPagePlanner.ReadLoad.State
        let bodyKind: String
        let retry: [String]
        let count: Int?
        let rows: Int?
        let viewAll: DetailPagePlanner.ViewAllTarget?
        let folded: Bool
        let emptyActions: [String]
        let opening: DetailPagePlanner.Opening?
        let figureOutputs: [String]?
        let figureJumps: [String?]?
        let figureQualifiers: [String?]?
        let fields: [String]?
        let relations: [String]?
    }

    private struct ExpectedMoreItem: Decodable, Equatable {
        let kind: String
        let id: String?
        let title: String?
        let actions: [String]?
    }

    private struct ExpectedLinkTarget: Decodable, Equatable {
        let place: DetailPagePlanner.LinkTarget.Place
        let folded: Bool
    }

    private struct ExpectedHeader: Decodable, Equatable {
        let draws: [String]
        let actions: [String]
    }

    private struct ExpectedPlan: Decodable, Equatable {
        let header: ExpectedHeader
        let main: [ExpectedSection]
        let side: [ExpectedSection]
        let tabs: [ExpectedSection]
        let moreTabs: [ExpectedSection]
        let more: [ExpectedMoreItem]
        let linkTargets: [String: ExpectedLinkTarget]
    }

    private func serialize(_ section: DetailPagePlanner.PlannedSection) -> ExpectedSection {
        let bodyKind: String
        var figureOutputs: [String]? = nil
        var figureJumps: [String?]? = nil
        var figureQualifiers: [String?]? = nil
        var fields: [String]? = nil
        var relations: [String]? = nil
        switch section.body {
        case .figures(let figs):
            bodyKind = "figures"
            figureOutputs = figs.map(\.outputKey)
            figureJumps = figs.map(\.jump)
            figureQualifiers = figs.map(\.qualifier)
        case .facts(let list):
            bodyKind = "facts"
            fields = list
        case .relation:
            bodyKind = "relation"
        case .report:
            bodyKind = "report"
        case .chart:
            bodyKind = "chart"
        case .timeline:
            bodyKind = "timeline"
        case .custom:
            bodyKind = "custom"
        case .details(let list):
            bodyKind = "details"
            fields = list
        case .connected(let list):
            bodyKind = "connected"
            relations = list
        case .photos:
            bodyKind = "photos"
        case .documents:
            bodyKind = "documents"
        case .activity:
            bodyKind = "activity"
        }
        return ExpectedSection(
            id: section.id, title: section.title, state: section.state, bodyKind: bodyKind,
            retry: section.retry, count: section.count, rows: section.rows,
            viewAll: section.viewAll, folded: section.folded, emptyActions: section.emptyActions,
            opening: section.opening, figureOutputs: figureOutputs, figureJumps: figureJumps,
            figureQualifiers: figureQualifiers, fields: fields, relations: relations)
    }

    private func serialize(_ item: DetailPagePlanner.MoreItem) -> ExpectedMoreItem {
        switch item {
        case .section(let id, let title):
            ExpectedMoreItem(kind: "section", id: id, title: title, actions: nil)
        case .add(let id, let title, let actions):
            ExpectedMoreItem(kind: "add", id: id, title: title, actions: actions)
        case .all:
            ExpectedMoreItem(kind: "all", id: nil, title: nil, actions: nil)
        }
    }

    @Test func matchesEveryGoldenVector() throws {
        let file = try GoldenVectors.decode(VectorFile.self, named: "detail-page-plan")
        #expect(!file.cases.isEmpty)
        for vector in file.cases {
            // Skip legacy vectors without server presentation until the shared vector file requires it.
            guard let presentation = vector.presentation else { continue }
            let pageSpec = try vector.page.nativePageSpec()
            let canSet = Set(vector.can)
            let actual = DetailPagePlanner.plan(
                page: pageSpec,
                actions: vector.page.actions,
                loadOf: { output in vector.loads[output]?.native },
                can: { canSet.contains($0) },
                opening: vector.opening,
                reveal: vector.reveal,
                presentation: presentation
            )
            let serialized = ExpectedPlan(
                header: ExpectedHeader(draws: actual.header.draws, actions: actual.header.actions),
                main: actual.main.map(serialize),
                side: actual.side.map(serialize),
                tabs: actual.tabs.map(serialize),
                moreTabs: actual.moreTabs.map(serialize),
                more: actual.more.map(serialize),
                linkTargets: actual.linkTargets.mapValues {
                    ExpectedLinkTarget(place: $0.place, folded: $0.folded)
                }
            )
            #expect(serialized == vector.expected, "Vector failed: \(vector.name)")
        }
    }

    @Test func plansFromMandatoryPresentationPlacementAndClientState() {
        let page = RecordPageSpec(
            headerDraws: ["field:name"],
            sections: [
                RecordPageSection(
                    id: "summary", title: "Summary", weight: .answer, folded: false, tab: false,
                    limit: nil, draws: ["field:name"], reads: [], emptyKeep: nil, emptyOffer: [],
                    loadOnOpen: nil, body: .facts(fields: ["name"])),
                RecordPageSection(
                    id: "documents", title: "Documents", weight: .content, folded: false, tab: false,
                    limit: 6, draws: ["documents"], reads: [], emptyKeep: nil, emptyOffer: ["edit"],
                    loadOnOpen: nil, body: .documents),
                RecordPageSection(
                    id: "details", title: "Details", weight: .reference, folded: false, tab: false,
                    limit: nil, draws: [], reads: [], emptyKeep: nil, emptyOffer: [],
                    loadOnOpen: nil, body: .details(fields: ["notes"])),
                RecordPageSection(
                    id: "activity", title: "Activity", weight: .evidence, folded: false, tab: true,
                    limit: nil, draws: ["activity"], reads: [], emptyKeep: nil, emptyOffer: [],
                    loadOnOpen: nil, body: .activity),
                RecordPageSection(
                    id: "work", title: "Work", weight: .answer, folded: false, tab: false,
                    limit: nil, draws: ["view:work"], reads: [], emptyKeep: nil, emptyOffer: [],
                    loadOnOpen: nil, body: .custom(id: "synthetic.work", workflow: true, explains: nil)),
                RecordPageSection(
                    id: "omitted", title: "Omitted", weight: .content, folded: false, tab: false,
                    limit: nil, draws: ["field:other"], reads: [], emptyKeep: nil, emptyOffer: [],
                    loadOnOpen: nil, body: .facts(fields: ["other"])),
            ],
            quality: [:]
        )
        let presentation = NativeDetailPresentation(
            actions: ["edit", "delete"],
            sections: [
                .init(id: "work", place: .main, folded: false, keepWhenEmpty: true, emptyActions: []),
                .init(
                    id: "documents", place: .main, folded: true, keepWhenEmpty: false,
                    emptyActions: ["edit"]),
                .init(id: "summary", place: .main, folded: false, keepWhenEmpty: false, emptyActions: []),
                .init(id: "details", place: .side, folded: false, keepWhenEmpty: false, emptyActions: []),
                .init(id: "activity", place: .tab, folded: false, keepWhenEmpty: false, emptyActions: []),
            ]
        )

        let loads: [String: DetailPagePlanner.ReadLoad] = [
            "view:work": .empty,
            "documents": .empty,
            "field:name": .ready(),
            "field:notes": .ready(),
            "activity": .ready(count: 3),
        ]
        let plan = DetailPagePlanner.plan(
            page: page,
            actions: ["edit", "share"],
            loadOf: { loads[$0] },
            can: { $0 == "edit" },
            opening: .live,
            presentation: presentation
        )

        #expect(plan.header.actions == ["edit"])
        #expect(plan.main.map(\.id) == ["work", "summary"])
        #expect(plan.main.first?.opening == .live)
        #expect(plan.side.map(\.id) == ["details"])
        #expect(plan.tabs.map(\.id) == ["activity"])
        #expect(plan.linkTargets["documents"] == .init(place: .hidden, folded: true))
        #expect(plan.linkTargets["omitted"] == nil)
        #expect(plan.more.contains(.add(id: "documents", title: "Documents", actions: ["edit"])))

        let revealed = DetailPagePlanner.plan(
            page: page,
            actions: ["edit"],
            loadOf: { loads[$0] },
            can: { $0 == "edit" },
            reveal: "documents",
            presentation: presentation
        )
        #expect(revealed.main.map(\.id) == ["work", "documents", "summary"])
        #expect(revealed.linkTargets["documents"] == .init(place: .main, folded: true))
    }

    @Test func phoneFactAllotmentCapsAtFour() {
        #expect(DetailPagePlanner.allotPhoneFacts([1, 1, 5, 0, 0]) == [1, 1, 2, 0, 0])
        #expect(DetailPagePlanner.allotPhoneFacts([2, 3, 1]) == [2, 2, 0])
        #expect(DetailPagePlanner.allotPhoneFacts([1, 1]) == [1, 1])
    }

    @Test func generatedRecordSectionKeysValidateCoverageHandoffs() {
        #expect(RecordSectionKey.ProductCategory.spendingClassification.rawValue == "spending-classification")
        #expect(RecordSectionKey.Run.work.rawValue == "work")
        #expect(RecordSectionKey.Run.evidence.rawValue == "evidence")
        #expect(RecordSectionKey(entity: .productCategory, rawValue: "no-such-section") == nil)
        for (id, status) in NativeCoverageManifest.shared.detailSlot {
            guard let section = status.handoff?.section,
                let owner = id.split(separator: ".").first.flatMap({ EntityKey(rawValue: String($0)) })
            else { continue }
            #expect(
                RecordSectionKey(entity: owner, rawValue: section) != nil,
                "Handoff \(id) targets unknown section \(section)")
        }
    }
}
