import CubbyAPI
import CubbyAPISupport
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyRecords

private typealias PageStub = StubURLProtocol<RecordPageReadTests>

/// The page's real loader, list and draft models over a stubbed server.
@Suite("Record page reads, drafts and Add", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct RecordPageReadTests {
    private typealias ReadLoad = DetailPagePlanner.ReadLoad

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: PageStub.session(parking: true))
    }

    private func answer(_ handler: @escaping StubNetworking.Handler) {
        PageStub.handler.withLock { $0 = handler }
    }

    private nonisolated static func data(_ value: JSONValue) -> Data {
        try! JSONEncoder().encode(value)
    }

    private nonisolated static func operation(_ request: URLRequest) -> String {
        request.url?.lastPathComponent ?? ""
    }

    private func row(_ key: EntityKey, _ raw: JSONValue) throws -> EntityRow {
        try #require(EntityCatalog[key].row(from: raw))
    }

    private func load(
        _ store: RecordPageLoadStore, _ output: String, _ row: EntityRow,
        relations: [RelationSectionModel] = []
    ) -> ReadLoad? {
        store.loadOf(
            output, row: row, relationSections: relations, connectedRecords: nil, quality: nil,
            reportBatch: store.reportBatch)
    }

    // MARK: Spending draft

    private nonisolated static func preview(_ request: JSONValue, fingerprint: String) -> JSONValue {
        [
            "request": request, "fingerprint": .string(fingerprint), "policyRevision": "p1",
            "expenseCount": 1, "changedExpenseCount": 1, "unpricedExpenseCount": 0,
            "beforeUncategorizedExpenseCount": 0, "afterUncategorizedExpenseCount": 0,
            "categoryDeltas": [],
        ]
    }

    private nonisolated static let inherit: JSONValue = [
        "action": "productCategory", "productCategoryId": "CAT-2222",
        "spendingCategoryMode": "inherit", "spendingCategoryId": nil,
    ]

    /// Previews and saves succeed; `gate` holds the operation named `held` until it is opened.
    private func answerSpending(
        holding held: String, _ gate: Gate, recording sent: SentInputs? = nil
    ) {
        answer { request in
            let name = Self.operation(request)
            let input = StubNetworking.operationInput(of: request) ?? [:]
            if name == "spendingClassification.apply" { sent?.append(input) }
            if name == held { gate.holdBlocking() }
            // The wire's answer names the category even when the request left it out.
            var asked = input["request"]?.objectValue ?? [:]
            if asked["spendingCategoryId"] == nil { asked["spendingCategoryId"] = .null }
            let preview = Self.preview(.object(asked), fingerprint: "f1")
            guard name == "spendingClassification.apply" else { return (200, Self.data(preview)) }
            return (
                200,
                Self.data([
                    "applied": true, "updatedRecords": 1, "impact": preview,
                    "undo": ["request": Self.inherit, "fingerprint": "undo-1"],
                ])
            )
        }
    }

    private func draft() throws -> CategorySpendingDraft {
        CategorySpendingUndoCache.receipts["CAT-2222"] = nil
        return CategorySpendingDraft(
            row: try row(
                .productCategory,
                ["id": "CAT-2222", "name": "Synthetic", "spendingCategoryMode": "inherit"]))
    }

    @Test("A preview that lands after a newer edit neither shows nor clears the draft")
    func latePreviewIsDropped() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let gate = Gate()
        answerSpending(holding: "spendingClassification.preview", gate)
        let client = try makeClient()
        let draft = try draft()
        draft.setCategory(EntityPick(id: "SPC-2222", title: "First"))
        draft.setMode(.mapped)

        let read = Task { await draft.loadPreview(client: client) }
        await gate.arrivals()
        #expect(draft.work == .previewing)
        draft.setCategory(EntityPick(id: "SPC-3333", title: "Second"))
        gate.open()
        await read.value

        #expect(draft.review == nil)
        #expect(draft.dirty)
        #expect(draft.selectedCategory?.id == "SPC-3333")
        #expect(!draft.busy)

        // The same read, unedited, is shown.
        await draft.loadPreview(client: client)
        #expect(draft.failure == nil)
        #expect(draft.review?.preview.fingerprint == "f1")
    }

    @Test("A save that lands after a newer edit keeps the edit unsaved, and Undo waits for it")
    func lateSaveKeepsNewerEdit() async throws {
        defer {
            PageStub.handler.withLock { $0 = nil }
            CategorySpendingUndoCache.receipts["CAT-2222"] = nil
        }
        let gate = Gate()
        let sent = SentInputs()
        answerSpending(holding: "spendingClassification.apply", gate, recording: sent)
        let client = try makeClient()
        let draft = try draft()
        draft.setMode(.mapped)
        draft.setCategory(EntityPick(id: "SPC-2222", title: "First"))
        await draft.loadPreview(client: client)
        #expect(draft.review != nil)

        let save = Task { await draft.save(client: client) }
        await gate.arrivals()
        #expect(draft.work == .saving)
        draft.setCategory(EntityPick(id: "SPC-3333", title: "Second"))
        gate.open()
        #expect(await save.value)

        // The server saved the previewed request; the newer pick is still the member's to save.
        #expect(
            sent.all.map { $0["request"]?["spendingCategoryId"]?.stringValue } == ["SPC-2222"])
        #expect(draft.dirty)
        #expect(draft.savedMessage == nil)
        #expect(draft.selectedCategory?.id == "SPC-3333")
        #expect(draft.undoReceipt?.fingerprint == "undo-1")

        // Undo would replace the pick, so it is refused and sends nothing.
        #expect(!draft.canUndo)
        #expect(await draft.undo(client: client) == false)
        #expect(sent.all.count == 1)

        // Saved and settled, it is offered.
        await draft.loadPreview(client: client)
        #expect(await draft.save(client: client))
        #expect(!draft.dirty)
        #expect(draft.savedMessage == "Saved")
        #expect(draft.canUndo)
        #expect(await draft.undo(client: client))
        #expect(sent.all.last?["fingerprint"]?.stringValue == "undo-1")
        #expect(draft.undoReceipt == nil)
    }

    @Test("After Undo the form shows the saved mapping, and a refresh never replaces an edit")
    func undoneFormFollowsTheRecord() async throws {
        defer {
            PageStub.handler.withLock { $0 = nil }
            CategorySpendingUndoCache.receipts["CAT-2222"] = nil
        }
        answerSpending(holding: "", Gate())
        let client = try makeClient()
        let draft = try draft()
        let inherited = try row(
            .productCategory,
            ["id": "CAT-2222", "name": "Synthetic", "spendingCategoryMode": "inherit"])
        draft.setMode(.blocked)
        draft.setParent(.root)
        draft.follow(inherited)
        #expect(draft.mode == .blocked)

        await draft.loadPreview(client: client)
        #expect(await draft.save(client: client))
        #expect(draft.parentChange == .untouched)
        #expect(await draft.undo(client: client))
        draft.follow(inherited)
        #expect(draft.mode == .inherit)
        #expect(!draft.hasUnsavedEdits)
        #expect(draft.savedMessage == "Change undone")
    }

    // MARK: Failed refreshes

    @Test("A refresh that fails keeps the chart, counts and reports it has, and says it failed")
    func failedRefreshKeepsContentAndSaysSo() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let down = Switch()
        answer { request in
            if down.isOn { return (400, Data()) }
            switch Self.operation(request) {
            case "entity.monthlyExpenseSpend":
                return (200, Self.data([["month": "2026-01", "cents": 100]]))
            case "entity.connectedRecords":
                return (200, Self.data(["targetEntity": "purchase", "totalCount": 7, "items": []]))
            default: return (400, Data())
            }
        }
        let client = try makeClient()
        let vendor = try row(.vendor, ["id": "VEN-2222", "name": "Synthetic"])
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.vendor], recordID: vendor.id)
        await store.loadChart(viewKey: "relation:expenses", client: client)
        await store.loadRecordsView(viewKey: "purchases", client: client)
        #expect(load(store, "chart:relation:expenses", vendor) == .ready())
        #expect(load(store, "records:purchases", vendor) == .ready(count: 7))

        down.isOn = true
        await store.loadChart(viewKey: "relation:expenses", client: client)
        await store.loadRecordsView(viewKey: "purchases", client: client)
        #expect(load(store, "chart:relation:expenses", vendor) == .ready(failed: true))
        #expect(load(store, "records:purchases", vendor) == .ready(count: 7, failed: true))
        #expect(
            store.failureMessage(
                for: ["chart:relation:expenses"], relationSections: [], connectedRecords: nil,
                reportBatch: nil) != nil)

        // Nothing to keep: the failure is the only thing to draw.
        await store.loadChart(viewKey: "never-read", client: client)
        #expect(load(store, "chart:never-read", vendor) == .error)

        down.isOn = false
        await store.retry(
            outputs: ["chart:relation:expenses"], client: client, relationSections: [],
            connectedRecords: nil, reportBatch: nil)
        #expect(load(store, "chart:relation:expenses", vendor) == .ready())
    }

    @Test("An empty section whose refresh failed stays on the page with its Retry")
    func emptyThenFailedSectionStays() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let down = Switch()
        answer { _ in
            down.isOn ? (400, Data()) : (200, Self.data([]))
        }
        let client = try makeClient()
        let vendor = try row(.vendor, ["id": "VEN-2222", "name": "Synthetic"])
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.vendor], recordID: vendor.id)
        func totals() -> DetailPagePlanner.PlannedSection? {
            let page = EntityCatalog[.vendor].presentation.page
            return DetailPagePlanner.plan(
                page: page, actions: [],
                loadOf: { load(store, $0, vendor) }, can: { _ in false },
                presentation: .testProjection(for: page)
            ).side.first { $0.id == "totals" }
        }
        await store.loadChart(viewKey: "relation:expenses", client: client)
        #expect(totals() == nil)
        down.isOn = true
        await store.loadChart(viewKey: "relation:expenses", client: client)
        let failed = try #require(totals())
        #expect(failed.state == .error)
        #expect(failed.retry == ["chart:relation:expenses"])
    }

    // MARK: Every declared read has an owner

    @Test("A page that is not a Run's reads its own reports, figures included")
    func pageOwnsItsReportBatch() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let down = Switch()
        answer { request in
            guard Self.operation(request) == "entityReport.getMany", !down.isOn else {
                return (400, Data())
            }
            let slots = StubNetworking.operationInput(of: request)?["slots"]?.arrayValue ?? []
            return (
                200,
                Self.data([
                    "reports": .array(
                        slots.map {
                            [
                                "slot": $0,
                                "report": [
                                    "blocks": [["kind": "note", "text": "Synthetic"]], "live": false,
                                ],
                            ]
                        })
                ])
            )
        }
        let client = try makeClient()
        let vendor = try row(.vendor, ["id": "VEN-2222", "name": "Synthetic"])
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.vendor], recordID: vendor.id)
        #expect(load(store, "report:vendor.frequent-products", vendor) == .pending)

        store.attach(client: client)
        let batch = try #require(store.reportBatch)
        for slot in ["vendor.frequent-products", "vendor.mail-search"] {
            #expect(try #require(store.reportBatches).contains(ReportSlot(rawValue: slot)))
        }
        await batch.refresh()
        #expect(batch.loadError == nil)
        #expect(load(store, "report:vendor.frequent-products", vendor) == .ready())
        // `vendor.mail-search` is closed evidence and loads in its own separate batch.
        #expect(load(store, "report:vendor.mail-search", vendor) == .pending)
        let aside = try #require(store.closedEvidenceBatch)
        await aside.loadOnce()
        #expect(load(store, "report:vendor.mail-search", vendor) == .ready())

        down.isOn = true
        await batch.refresh()
        #expect(load(store, "report:vendor.frequent-products", vendor) == .ready(failed: true))

        // A Run's screen polls its own.
        let run = RecordPageLoadStore(descriptor: EntityCatalog[.run], recordID: "RUN-2222")
        run.attach(client: client)
        #expect(run.reportBatch == nil)
    }

    @Test("A relation figure with no table reads its own count")
    func relationFigureCountsItself() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let asked = SentInputs()
        answer { request in
            guard Self.operation(request) == "entity.connectedRecords" else { return (400, Data()) }
            asked.append(StubNetworking.operationInput(of: request) ?? [:])
            return (200, Self.data(["targetEntity": "product", "totalCount": 3, "items": []]))
        }
        let client = try makeClient()
        let meal = try row(.meal, ["id": "MEAL-2222", "name": "Synthetic"])
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.meal], recordID: meal.id)
        #expect(load(store, "relation:eaters", meal) == .pending)
        await store.loadSecondary(client: client, relationSections: [], replacing: true)
        for relation in ["eaters", "recipes", "food-products"] {
            #expect(load(store, "relation:\(relation)", meal) == .ready(count: 3))
            #expect(asked.all.contains { $0["viewKey"] == .string("relation:\(relation)") })
        }
    }

    // MARK: A Run's child runs

    @Test("Child runs page past the first read, and only an answer can say there are none")
    func childRunsPage() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let down = Switch()
        down.isOn = true
        let asked = SentInputs()
        answer { request in
            guard Self.operation(request) == "entity.list", !down.isOn else { return (400, Data()) }
            let input = StubNetworking.operationInput(of: request) ?? [:]
            guard input["entity"] == "run" else {
                return (
                    200,
                    Self.data([
                        "items": [],
                        "meta": [
                            "pageIndex": 0, "pageSize": 25, "totalCount": 0, "hasNextPage": false,
                        ],
                    ])
                )
            }
            asked.append(input)
            let text = String(decoding: Self.data(input), as: UTF8.self)
            let second = text.contains("\"pageIndex\":1") || text.contains("\"page\":2")
            let ids = second ? 26...30 : 1...25
            return (
                200,
                Self.data([
                    "items": .array(
                        ids.map {
                            [
                                "id": .string("RUN-C\($0)"), "purpose": "mail_import",
                                "status": "completed",
                            ]
                        }),
                    "meta": [
                        "pageIndex": second ? 1 : 0, "pageSize": 25, "totalCount": 30,
                        "hasNextPage": .bool(!second),
                    ],
                ])
            )
        }
        let client = try makeClient()
        let run = try row(.run, ["id": "RUN-2222", "purpose": "mail_import", "status": "running"])
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.run], recordID: run.id)
        // Not read yet, then failed: neither is "no child runs".
        #expect(load(store, "relation:children", run) == .pending)
        store.attach(client: client)
        let children = try #require(store.runRelations["children"])
        #expect(RecordPageList<Never>.placeholder(for: children) == .loading)
        await children.loadInitial()
        #expect(load(store, "relation:children", run) == .error)
        #expect(RecordPageList<Never>.placeholder(for: children) == nil)

        down.isOn = false
        await store.retry(
            outputs: ["relation:children"], client: client, relationSections: [],
            connectedRecords: nil, reportBatch: nil)
        #expect(children.rows.count == 25)
        #expect(load(store, "relation:children", run) == .ready(count: 30, hasMore: true))
        #expect(
            String(decoding: Self.data(try #require(asked.all.first)), as: UTF8.self)
                .contains("RUN-2222"))

        await children.loadNextPage()
        #expect(children.rows.count == 30)
        #expect(!children.hasMore)

        // What was read stays beside a failed refresh.
        down.isOn = true
        await children.refresh()
        #expect(!children.rows.isEmpty)
        #expect(RecordPageList<Never>.placeholder(for: children) == nil)
        #expect(load(store, "relation:children", run)?.state == .ready)
        #expect(
            store.failureMessage(
                for: ["relation:children"], relationSections: [], connectedRecords: nil,
                reportBatch: nil) != nil)

        // An empty answer is the one that says so.
        let jobs = try #require(store.runRelations["image-jobs"])
        down.isOn = false
        await jobs.loadInitial()
        #expect(RecordPageList<Never>.placeholder(for: jobs) == .empty)
    }

    // MARK: Add

    private func section(_ key: EntityKey, _ id: String) throws -> RecordPageSection {
        try #require(EntityCatalog[key].presentation.page.sections.first { $0.id == id })
    }

    @Test("Add opens an editor only for the action the planner permitted")
    func addOpensOnlyWhatIsPermitted() throws {
        let relations = RelationSectionModel.pageSections(
            of: EntityCatalog[.productCategory], recordID: "CAT-2222", client: try makeClient())
        func add(_ actions: [String], _ id: String) throws -> RecordPageAdd {
            RecordPageAdd.resolve(
                actions: actions, section: try section(.productCategory, id), recordID: "CAT-2222",
                relationSections: relations)
        }
        guard
            case .create(let child) = try add(
                ["create:productCategory", "include-descendants"], "subcategories")
        else {
            Issue.record("A permitted create opens its editor")
            return
        }
        #expect(child.target == .productCategory)
        #expect(child.prefill["parentId"] != nil)
        // The seed could draft a subcategory, but only descendants were permitted.
        #expect(
            try add(["include-descendants"], "subcategories")
                == .includeDescendants(sectionID: "subcategories"))
        // Another entity's create is not this section's.
        #expect(try add(["create:product"], "subcategories") == .open(sectionID: "subcategories"))
        #expect(try add([], "subcategories") == .open(sectionID: "subcategories"))
        #expect(try add(["edit"], "about") == .edit)
        guard case .create(let product) = try add(["create:product"], "catalog") else {
            Issue.record("The catalog drafts a product")
            return
        }
        #expect(product.target == .product)
        #expect(product.prefill == ["categoryId": "CAT-2222"])
    }

    @Test("More offers exactly the Adds the planner permitted, on a category and on a Run")
    func moreOffersPlannedAdds() throws {
        func menu(_ key: EntityKey, _ raw: JSONValue, empty: Set<String>) throws -> RecordPageMenu {
            let row = try row(key, raw)
            let page = EntityCatalog[key].presentation.page
            let can: (String) -> Bool = { RecordPageAdd.allows($0, row: row, canEdit: false) }
            let menu = RecordPageMenu()
            menu.items =
                DetailPagePlanner.plan(
                    page: page, actions: [],
                    loadOf: { empty.contains($0) ? .empty : .ready() },
                    can: can,
                    presentation: .testProjection(for: page, can: can)
                ).more
            return menu
        }
        let denied = try menu(
            .productCategory,
            [
                "id": "CAT-2222", "name": "Synthetic",
                "actions": [["id": "create:productCategory", "enabled": false, "reason": "No"]],
            ], empty: ["relation:children"])
        #expect(
            denied.adds.map(\.choice)
                == [.add(sectionID: "subcategories", actions: ["include-descendants"])])
        #expect(denied.adds.first?.label == "Show subcategories (descendants)")

        let allowed = try menu(
            .productCategory,
            [
                "id": "CAT-2222", "name": "Synthetic",
                "actions": [["id": "create:productCategory", "enabled": true]],
            ], empty: ["relation:children"])
        #expect(
            allowed.adds.map(\.choice) == [
                .add(
                    sectionID: "subcategories",
                    actions: ["create:productCategory", "include-descendants"])
            ])
        #expect(allowed.adds.first?.label == "Add subcategories")

        let run = try menu(
            .run, ["id": "RUN-2222", "purpose": "mail_import", "status": "completed"],
            empty: ["relation:emails"])
        #expect(
            run.adds.map(\.choice)
                == [.add(sectionID: "emails", actions: ["include-descendants"])])
    }

    // MARK: Tabs

    private func runPlan(opening: DetailPagePlanner.Opening = .live) -> DetailPagePlanner.Plan {
        let page = EntityCatalog[.run].presentation.page
        return DetailPagePlanner.plan(
            page: page, actions: [],
            loadOf: { _ in .ready() }, can: { _ in true }, opening: opening,
            presentation: .testProjection(for: page, can: { _ in true }))
    }

    @Test("Work stays mounted under every tab, drawn or not")
    func workflowSectionSurvivesTabs() throws {
        let page = EntityCatalog[.run].presentation.page
        let plan = runPlan()
        let other = try #require((plan.tabs + plan.moreTabs).first { $0.id != "work" }).id
        for tab in [RecordPageTabs.overview, RecordPageTabs.all, other] {
            let work = try #require(
                RecordPageTabs.drawn(plan, page: page, tab: tab).first { $0.id == "work" })
            #expect(work.hidden == (tab == other))
        }
        // Nothing else is kept behind the open tab.
        let drawn = RecordPageTabs.drawn(plan, page: page, tab: other)
        #expect(Set(drawn.map(\.id)) == ["work", other])
        // A tab the plan dropped falls back to Overview.
        #expect(RecordPageTabs.current("gone", in: plan) == RecordPageTabs.overview)
    }

    @Test("A jump opens the tab its section is drawn on")
    func jumpSwitchesTab() throws {
        let page = EntityCatalog[.run].presentation.page
        let plan = runPlan()
        for section in page.sections where section.weight != .reference {
            for from in [RecordPageTabs.overview, RecordPageTabs.all, "changes", "telemetry"] {
                let tab = RecordPageTabs.tab(showing: section, from: from)
                let shown = RecordPageTabs.drawn(plan, page: page, tab: tab)
                #expect(
                    shown.contains { $0.id == section.id && !$0.hidden },
                    "\(section.id) from \(from) landed on \(tab)")
            }
        }
        let work = try section(.run, "work")
        #expect(RecordPageTabs.tab(showing: work, from: "changes") == RecordPageTabs.overview)
        #expect(RecordPageTabs.tab(showing: work, from: RecordPageTabs.all) == RecordPageTabs.all)
        // The side column stands beside every tab.
        let about = try section(.run, "about")
        #expect(RecordPageTabs.tab(showing: about, from: "changes") == "changes")
    }

    // MARK: Relation target changes, indirect paths, and activity retention

    @Test("Mutating a relation target entity refreshes only matching relation sections")
    func relationTargetMutationRefreshesMatchingSections() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let listedEntities = SentInputs()
        answer { request in
            let op = Self.operation(request)
            let input = StubNetworking.operationInput(of: request) ?? [:]
            if op == "entity.list" {
                listedEntities.append(input["entity"] ?? .null)
                return (
                    200,
                    Self.data([
                        "items": [],
                        "meta": [
                            "pageIndex": 0, "pageSize": 25, "totalCount": 0, "hasNextPage": false,
                        ],
                    ])
                )
            }
            return (200, Self.data(["targetEntity": "gardenEntry", "totalCount": 0, "items": []]))
        }
        let client = try makeClient()
        let planting = EntityCatalog[.planting]
        let sections = RelationSectionModel.pageSections(
            of: planting, recordID: "PLT-2222", client: client)
        let store = RecordPageLoadStore(descriptor: planting, recordID: "PLT-2222")
        #expect(store.relationTargetKeys(in: sections).contains(.gardenEntry))
        #expect(!store.relationTargetKeys(in: sections).contains(.planting))

        let gardenCountBefore = sections.filter { $0.target.key == .gardenEntry }.count
        #expect(gardenCountBefore >= 1)

        await store.refreshRelations(for: [.gardenEntry], in: sections)
        let fetched = listedEntities.all.compactMap(\.stringValue)
        #expect(fetched.count == gardenCountBefore)
        #expect(fetched.allSatisfy { $0 == EntityKey.gardenEntry.rawValue })
    }

    @Test("Connection evidence only fetches for derived relation plans, never direct ones")
    func connectionEvidenceGatesOnDerivedPlan() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let evidenceCalls = SentInputs()
        answer { request in
            let op = Self.operation(request)
            let input = StubNetworking.operationInput(of: request) ?? [:]
            if op == "entity.list" {
                return (
                    200,
                    Self.data([
                        "items": [["id": "ROW-1", "name": "Synthetic row"]],
                        "meta": [
                            "pageIndex": 0, "pageSize": 25, "totalCount": 1, "hasNextPage": false,
                        ],
                    ])
                )
            }
            if op == "entity.connectedRecords" {
                evidenceCalls.append(input)
                return (
                    200,
                    Self.data([
                        "targetEntity": "product",
                        "totalCount": 1,
                        "items": [
                            [
                                "target": [
                                    "entityKind": "product",
                                    "entityId": "ROW-1",
                                    "label": "Synthetic row",
                                ],
                                "paths": [
                                    [
                                        [
                                            "entityKind": "purchase",
                                            "entityId": "PUR-1",
                                            "label": "Purchase",
                                        ],
                                        [
                                            "entityKind": "expense",
                                            "entityId": "EXP-1",
                                            "label": "Expense",
                                        ],
                                        [
                                            "entityKind": "product",
                                            "entityId": "ROW-1",
                                            "label": "Synthetic row",
                                        ],
                                    ]
                                ],
                                "shortestHops": 2,
                            ]
                        ],
                    ])
                )
            }
            return (400, Data())
        }
        let client = try makeClient()
        let purchase = EntityCatalog[.purchase]
        let sections = RelationSectionModel.pageSections(
            of: purchase, recordID: "PUR-2222", client: client)
        let directSection = try #require(sections.first { !$0.hasIndirectConnections })
        let derivedSection = try #require(sections.first { $0.hasIndirectConnections })

        await directSection.list.loadInitial()
        await directSection.loadConnectionEvidence()
        #expect(evidenceCalls.all.isEmpty)
        #expect(directSection.connectionEvidence.isEmpty)

        await derivedSection.list.loadInitial()
        await derivedSection.loadConnectionEvidence()
        #expect(evidenceCalls.all.count == 1)
        #expect(derivedSection.connectionEvidence["ROW-1"] != nil)
    }

    @Test("Returning to a record keeps loaded older activity pages while refresh resets from page 1")
    func returningPreservesOlderActivity() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let activityCalls = SentInputs()
        answer { request in
            let op = Self.operation(request)
            let input = StubNetworking.operationInput(of: request) ?? [:]
            if op == "entity.detailActivity" {
                activityCalls.append(input)
                let cursor = input["cursor"]?.stringValue
                if cursor == "page-2" {
                    return (
                        200,
                        Self.data([
                            "items": [
                                [
                                    "id": "ACT-2",
                                    "kind": "record",
                                    "entity": "expense",
                                    "shortcode": "EXP-2",
                                    "title": "Older event",
                                    "date": "2026-01-01T12:00:00Z",
                                    "allDay": false,
                                ]
                            ],
                            "nextCursor": .null,
                        ])
                    )
                }
                return (
                    200,
                    Self.data([
                        "items": [
                            [
                                "id": "ACT-1",
                                "kind": "record",
                                "entity": "expense",
                                "shortcode": "EXP-1",
                                "title": "Recent event",
                                "date": "2026-01-02T12:00:00Z",
                                "allDay": false,
                            ]
                        ],
                        "nextCursor": "page-2",
                    ])
                )
            }
            return (200, Self.data(["targetEntity": "expense", "totalCount": 0, "items": []]))
        }
        let client = try makeClient()
        let product = EntityCatalog[.product]
        let store = RecordPageLoadStore(descriptor: product, recordID: "PRD-2222")

        // Initial load fetches page 1.
        await store.loadSecondary(client: client, relationSections: [], replacing: true)
        #expect(store.activity.value?.map(\.id) == ["ACT-1"])
        #expect(store.activityCursor == "page-2")

        // Member loads older page 2.
        await store.loadOlderActivity(client: client)
        #expect(store.activity.value?.map(\.id) == ["ACT-1", "ACT-2"])
        #expect(store.activityCursor == nil)
        let callsAfterOlder = activityCalls.all.count

        // Returning to the screen (`replacing: true`) must NOT drop older loaded pages.
        await store.loadSecondary(client: client, relationSections: [], replacing: true)
        #expect(activityCalls.all.count == callsAfterOlder)
        #expect(store.activity.value?.map(\.id) == ["ACT-1", "ACT-2"])

        // Explicit refresh (`replacing: false`) rereads from page 1.
        await store.loadSecondary(client: client, relationSections: [], replacing: false)
        #expect(activityCalls.all.count == callsAfterOlder + 1)
        #expect(store.activity.value?.map(\.id) == ["ACT-1"])
        #expect(store.activityCursor == "page-2")
    }

    @Test("Relation heading shows money total beside count for 2+ additive rows, omitted for 1 or widened")
    func relationHeadingMoneyTotal() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let singleRow = Switch()
        answer { request in
            let input = StubNetworking.operationInput(of: request) ?? [:]
            let entity = input["entity"]?.stringValue ?? ""
            if entity == "expense" {
                let count = singleRow.isOn ? 1 : 2
                let items: [JSONValue] =
                    singleRow.isOn
                    ? [["id": "EXP-1", "name": "Line 1", "cost": 51]]
                    : [
                        ["id": "EXP-1", "name": "Line 1", "cost": 21],
                        ["id": "EXP-2", "name": "Line 2", "cost": 30],
                    ]
                return (
                    200,
                    Self.data([
                        "items": .array(items),
                        "meta": [
                            "pageIndex": 0, "pageSize": 25, "totalCount": .number(Double(count)),
                            "hasNextPage": false, "sums": ["cost": 51],
                        ],
                    ])
                )
            }
            return (
                200,
                Self.data([
                    "items": [
                        ["id": "PRD-1", "name": "Alpha", "expenseTotal": 40],
                        ["id": "PRD-2", "name": "Beta", "expenseTotal": 60],
                    ],
                    "meta": [
                        "pageIndex": 0, "pageSize": 25, "totalCount": 2,
                        "hasNextPage": false, "sums": ["expenseTotal": 100],
                    ],
                ])
            )
        }
        let client = try makeClient()

        // Purchase expenses: 2 rows with additive cost -> "2 · $51".
        let purchaseSections = RelationSectionModel.pageSections(
            of: EntityCatalog[.purchase], recordID: "PUR-1", client: client)
        let expenses = try #require(purchaseSections.first { $0.spec.relation == "expenses" })
        await expenses.list.loadInitial()
        #expect(expenses.moneyTotal == 51)
        #expect(expenses.headingCountText == "2 · $51")

        // Single row omits total -> "1".
        singleRow.isOn = true
        await expenses.list.refresh()
        #expect(expenses.moneyTotal == nil)
        #expect(expenses.headingCountText == "1")

        // Project expenses with descendants toggled on omits total (widened table no longer matches host count).
        singleRow.isOn = false
        let projectSections = RelationSectionModel.pageSections(
            of: EntityCatalog[.project], recordID: "PRJ-1", client: client)
        let projectExpenses = try #require(
            projectSections.first { $0.spec.relation == "expenses" && $0.spec.plan.subtree != nil })
        await projectExpenses.list.loadInitial()
        #expect(projectExpenses.headingCountText == "2 · $51")
        await projectExpenses.setIncludesDescendants(true)
        #expect(projectExpenses.moneyTotal == nil)
        #expect(projectExpenses.headingCountText == "2")

        // Non-additive relation-derived currency column (`product.expenseTotal`) never shows a total.
        let locationSections = RelationSectionModel.pageSections(
            of: EntityCatalog[.location], recordID: "LOC-1", client: client)
        if let products = locationSections.first(where: { $0.target.key == .product }) {
            await products.list.loadInitial()
            #expect(products.moneyTotal == nil)
            #expect(products.headingCountText == "2")
        }
    }

    @Test("Per-slot entityReport.getMany failure shows error and Retry only on the failing section")
    func perSlotReportFailureIsolatesSectionAndRetry() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let calls = SentInputs()
        let failSettlement = Switch()
        failSettlement.isOn = true
        answer { request in
            let input = StubNetworking.operationInput(of: request) ?? [:]
            calls.append(input)
            let requested = (input["slots"]?.arrayValue ?? []).compactMap(\.stringValue)
            var reports: [JSONValue] = []
            var failures: [JSONValue] = []
            for slot in requested {
                if slot == "purchase.financial-settlement" && failSettlement.isOn {
                    failures.append([
                        "slot": .string(slot),
                        "message": "Settlement unavailable",
                        "sentryEventId": "evt-99",
                    ])
                } else {
                    reports.append([
                        "slot": .string(slot),
                        "report": [
                            "blocks": [
                                ["kind": "note", "text": .string("Loaded \(slot)")]
                            ]
                        ],
                    ])
                }
            }
            var payload: [String: JSONValue] = ["reports": .array(reports)]
            if !failures.isEmpty { payload["failures"] = .array(failures) }
            return (200, Self.data(.object(payload)))
        }

        let client = try makeClient()
        let purchase = try row(.purchase, ["id": "PUR-1", "name": "Synthetic Order"])
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.purchase], recordID: purchase.id)
        store.attach(client: client)
        await store.reportBatch?.refresh()

        // Healthy sibling slot renders ready with no error; failing slot shows error + Retry.
        #expect(load(store, "report:purchase.reconciliation", purchase) == .ready())
        #expect(
            store.failureMessage(
                for: ["report:purchase.reconciliation"], relationSections: [],
                connectedRecords: nil, reportBatch: store.reportBatch) == nil)
        #expect(load(store, "report:purchase.financial-settlement", purchase) == .error)
        #expect(
            store.failureMessage(
                for: ["report:purchase.financial-settlement"], relationSections: [],
                connectedRecords: nil, reportBatch: store.reportBatch) == "Settlement unavailable")

        // Retrying the failed section requests only its slot and clears its error.
        failSettlement.isOn = false
        await store.retry(
            outputs: ["report:purchase.financial-settlement"], client: client,
            relationSections: [], connectedRecords: nil, reportBatch: store.reportBatch)
        let retrySlots = calls.all.last?["slots"]?.arrayValue?.compactMap(\.stringValue)
        #expect(retrySlots == ["purchase.financial-settlement"])
        #expect(load(store, "report:purchase.financial-settlement", purchase) == .ready())
        #expect(
            store.failureMessage(
                for: ["report:purchase.financial-settlement"], relationSections: [],
                connectedRecords: nil, reportBatch: store.reportBatch) == nil)
    }

    @Test("loadOnOpen sections make zero reads while closed, load on open, and stay open when empty")
    func loadOnOpenDefersUntilOpenedAndStaysVisibleWhenEmpty() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let requestedSlots = SentInputs()
        answer { request in
            let input = StubNetworking.operationInput(of: request) ?? [:]
            requestedSlots.append(input)
            let slots = (input["slots"]?.arrayValue ?? []).compactMap(\.stringValue)
            let reports: [JSONValue] = slots.map { slot in
                [
                    "slot": .string(slot),
                    "report": [
                        "blocks": slot == "run.import-timeline"
                            ? [] : [["kind": "note", "text": "Work"]],
                        "status": "completed",
                    ],
                ]
            }
            return (200, Self.data(["reports": .array(reports)]))
        }

        let client = try makeClient()
        let runRow = try row(
            .run,
            ["id": "RUN-LO1", "purpose": "mail_import", "status": "completed", "wallTime": "12s"])
        let batches = ReportBatchStore(descriptor: EntityCatalog[.run])
        let loadStore = RecordPageLoadStore(descriptor: EntityCatalog[.run], recordID: runRow.id)
        let eager = batches.batch(service: client, id: runRow.id, shownStatus: "completed")
        await eager.refresh()

        // Eager batch never asked for loadOnOpen slots.
        let eagerSent = requestedSlots.all.first?["slots"]?.arrayValue?.compactMap(\.stringValue) ?? []
        #expect(!eagerSent.contains("run.import-timeline"))
        #expect(!eagerSent.contains("run.diagnostics"))
        #expect(!eagerSent.contains("run.import-debug-log"))

        // While closed, operations is pending (stays visible and folded in the plan) with no batch.
        #expect(batches.existingBatch(for: .runImportTimeline, id: runRow.id) == nil)
        let closedLoad = loadStore.loadOf(
            "report:run.import-timeline", row: runRow, relationSections: [],
            connectedRecords: nil, quality: nil, reportBatch: eager, reportBatches: batches)
        #expect(closedLoad == .pending)
        let closedPlan = DetailPagePlanner.plan(
            page: EntityCatalog[.run].presentation.page,
            actions: [],
            loadOf: { output in
                loadStore.loadOf(
                    output, row: runRow, relationSections: [], connectedRecords: nil, quality: nil,
                    reportBatch: eager, reportBatches: batches)
            },
            can: { _ in false },
            presentation: .testProjection(for: EntityCatalog[.run].presentation.page))
        #expect(closedPlan.main.first { $0.id == "operations" }?.folded == true)

        // Opening operations creates its own batch and reads only its slot.
        let opBatch = try #require(
            batches.batch(
                for: .runImportTimeline, service: client, id: runRow.id, shownStatus: "completed"))
        await opBatch.refresh()
        let opSent = requestedSlots.all.last?["slots"]?.arrayValue?.compactMap(\.stringValue) ?? []
        #expect(opSent == ["run.import-timeline"])

        // Even when the server returns empty blocks, an opened loadOnOpen section stays `.ready()`
        // so it remains visible and says it is empty instead of collapsing away.
        let openedEmptyLoad = loadStore.loadOf(
            "report:run.import-timeline", row: runRow, relationSections: [],
            connectedRecords: nil, quality: nil, reportBatch: eager, reportBatches: batches)
        #expect(openedEmptyLoad == .ready())
    }

    @Test("Closed evidence loads separately without blocking figures, hides empty, shows digest")
    func closedEvidenceLoadsSeparatelyHidesEmptyAndShowsDigest() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let asideGate = Gate()
        answer { request in
            let input = StubNetworking.operationInput(of: request) ?? [:]
            let slots = (input["slots"]?.arrayValue ?? []).compactMap(\.stringValue)
            if slots.contains("product.runs") {
                asideGate.holdBlocking()
            }
            let reports: [JSONValue] = slots.map { slot in
                if slot == "product.labels" {
                    return ["slot": .string(slot), "report": ["blocks": []]]
                }
                if slot == "product.runs" {
                    return [
                        "slot": .string(slot),
                        "report": [
                            "blocks": [["kind": "note", "text": "Recent run"]],
                            "digest": "3 runs · last today",
                        ],
                    ]
                }
                return [
                    "slot": .string(slot),
                    "report": [
                        "blocks": [["kind": "note", "text": "In stock"]],
                        "figure": "2",
                    ],
                ]
            }
            return (200, Self.data(["reports": .array(reports)]))
        }

        let client = try makeClient()
        let productRow = try row(.product, ["id": "PRD-EV1", "name": "Synthetic Item"])
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.product], recordID: productRow.id)
        store.attach(client: client)

        // Start closed evidence behind a gate; eager figures still finish without waiting.
        let asideTask = Task { await store.closedEvidenceBatch?.loadOnce() }
        await asideGate.arrivals()
        await store.reportBatch?.refresh()
        #expect(load(store, "report:product.stock-summary", productRow) == .ready())
        #expect(load(store, "report:product.runs", productRow) == .pending)

        // Once closed evidence lands: empty labels hide, populated runs expose its digest.
        asideGate.open()
        await asideTask.value
        #expect(load(store, "report:product.labels", productRow) == .empty)
        #expect(load(store, "report:product.runs", productRow) == .ready())
        #expect(
            store.closedEvidenceBatch?.presentation(for: .productRuns)?.digest
                == "3 runs · last today")
    }

    @Test("Report sections made of records cap at section limit with View all while timelines stay whole")
    func reportSectionRecordLimitAndViewAll() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let elevenRows: [JSONValue] = (1...11).map { i in
            [
                "entity": "product", "id": .string("PRD-\(i)"),
                "title": .string("Item \(i)"), "trailing": .null,
            ]
        }
        answer { request in
            let input = StubNetworking.operationInput(of: request) ?? [:]
            let slots = (input["slots"]?.arrayValue ?? []).compactMap(\.stringValue)
            let reports: [JSONValue] = slots.map { slot in
                if slot == "vendor.frequent-products" {
                    return [
                        "slot": .string(slot),
                        "report": [
                            "blocks": [
                                [
                                    "kind": "records",
                                    "rows": .array(elevenRows),
                                    "empty": "None",
                                ]
                            ]
                        ],
                    ]
                }
                if slot == "run.import-timeline" {
                    return [
                        "slot": .string(slot),
                        "report": [
                            "blocks": [
                                [
                                    "kind": "records",
                                    "presentation": "timeline",
                                    "rows": .array(elevenRows),
                                    "empty": "None",
                                ]
                            ]
                        ],
                    ]
                }
                return ["slot": .string(slot), "report": ["blocks": []]]
            }
            return (200, Self.data(["reports": .array(reports)]))
        }

        let client = try makeClient()
        let vendor = try row(.vendor, ["id": "VEN-LIM1", "name": "Synthetic Vendor"])
        let vendorStore = RecordPageLoadStore(descriptor: EntityCatalog[.vendor], recordID: vendor.id)
        vendorStore.attach(client: client)
        await vendorStore.reportBatch?.refresh()

        #expect(load(vendorStore, "report:vendor.frequent-products", vendor) == .ready(hasMore: true))
        let vendorPlan = DetailPagePlanner.plan(
            page: EntityCatalog[.vendor].presentation.page,
            actions: [],
            loadOf: { load(vendorStore, $0, vendor) },
            can: { _ in false },
            presentation: .testProjection(for: EntityCatalog[.vendor].presentation.page))
        let frequent = try #require(vendorPlan.main.first { $0.id == "frequent-products" })
        #expect(frequent.rows == 6)
        #expect(frequent.viewAll == .tab)
        #expect(vendorPlan.tabs.contains { $0.id == "frequent-products" && $0.rows == nil })

        // Timeline report keeps all rows whole and does not offer View all.
        let run = try row(.run, ["id": "RUN-LIM1", "purpose": "mail_import", "status": "completed"])
        let runBatches = ReportBatchStore(descriptor: EntityCatalog[.run])
        let runStore = RecordPageLoadStore(descriptor: EntityCatalog[.run], recordID: run.id)
        let opBatch = try #require(
            runBatches.batch(
                for: .runImportTimeline, service: client, id: run.id, shownStatus: "completed"))
        await opBatch.refresh()
        #expect(
            runStore.loadOf(
                "report:run.import-timeline", row: run, relationSections: [],
                connectedRecords: nil, quality: nil, reportBatch: nil, reportBatches: runBatches)
                == .ready(hasMore: false))
    }

    @Test("View all stays visible when own count is 0 with descendant rows and shares one descendants toggle")
    func zeroOwnCountWithDescendantsKeepsViewAllAndSharesToggle() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        answer { request in
            let input = StubNetworking.operationInput(of: request) ?? [:]
            let filters = input["filters"]?.objectValue ?? [:]
            let includeDescendants = filters["includeSubLocations"]?.boolValue == true
            let rows: [JSONValue] =
                includeDescendants
                ? (1...11).map { i in ["id": .string("INV-\(i)"), "name": .string("Item \(i)")] }
                : []
            return (
                200,
                Self.data([
                    "items": .array(rows),
                    "meta": [
                        "pageIndex": 0, "pageSize": 25,
                        "totalCount": .number(Double(rows.count)),
                        "hasNextPage": false,
                    ],
                ])
            )
        }

        let client = try makeClient()
        let locationRow = try row(.location, ["id": "LOC-ROOT", "name": "Synthetic House"])
        let relationSections = RelationSectionModel.pageSections(
            of: EntityCatalog[.location], recordID: locationRow.id, client: client)
        let inventory = try #require(
            relationSections.first { $0.spec.plan.subtree != nil })
        let store = RecordPageLoadStore(
            descriptor: EntityCatalog[.location], recordID: locationRow.id)

        // Direct load: 0 own rows.
        await inventory.list.loadInitial()
        #expect(inventory.effectiveDirectCount == 0)
        #expect(
            load(store, "relation:\(inventory.spec.relation)", locationRow, relations: relationSections)
                == .empty)

        // Toggle Include descendants ON: 0 own rows, 11 descendant rows (more than the overview draws).
        await inventory.setIncludesDescendants(true)
        #expect(inventory.includesDescendants)
        #expect(inventory.effectiveDirectCount == 0)
        let widenedLoad = load(
            store, "relation:\(inventory.spec.relation)", locationRow, relations: relationSections)
        #expect(widenedLoad == .ready(count: 0, kept: true, hasMore: true))

        let plan = DetailPagePlanner.plan(
            page: EntityCatalog[.location].presentation.page,
            actions: [],
            loadOf: { load(store, $0, locationRow, relations: relationSections) },
            can: { _ in false },
            presentation: .testProjection(for: EntityCatalog[.location].presentation.page))
        let overviewSection = try #require(plan.main.first { $0.id == inventory.id })
        #expect(overviewSection.viewAll == .tab)
        #expect(plan.tabs.contains { $0.id == inventory.id })

        // Overview and full tab reference the exact same RelationSectionModel (one shared toggle).
        let drawnTab = RecordPageTabs.drawn(
            plan, page: EntityCatalog[.location].presentation.page, tab: inventory.id)
        let fullTab = try #require(drawnTab.first { $0.id == inventory.id && $0.full })
        let fullTabModel = relationSections.first { $0.id == fullTab.id }
        #expect(fullTabModel === inventory)
        #expect(fullTabModel?.includesDescendants == true)

        // Toggling off from the full tab updates the shared model back to false.
        await fullTabModel?.setIncludesDescendants(false)
        #expect(!inventory.includesDescendants)
    }

    @Test("Toggling Include descendants in the full tab keeps the tab active mid-reload and when empty")
    func togglingDescendantsInFullTabKeepsActiveTabThroughReloadAndEmptyResult() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let holdReload = Switch()
        let reloadGate = Gate()
        answer { request in
            let input = StubNetworking.operationInput(of: request) ?? [:]
            let filters = input["filters"]?.objectValue ?? [:]
            let includeDescendants = filters["includeSubLocations"]?.boolValue == true
            if holdReload.isOn && !includeDescendants {
                reloadGate.holdBlocking()
            }
            let rows: [JSONValue] =
                includeDescendants
                ? (1...11).map { i in ["id": .string("INV-\(i)"), "name": .string("Item \(i)")] }
                : []
            return (
                200,
                Self.data([
                    "items": .array(rows),
                    "meta": [
                        "pageIndex": 0, "pageSize": 25,
                        "totalCount": .number(Double(rows.count)),
                        "hasNextPage": false,
                    ],
                ])
            )
        }

        let client = try makeClient()
        let page = EntityCatalog[.location].presentation.page
        let locationRow = try row(.location, ["id": "LOC-ROOT", "name": "Synthetic House"])
        let relationSections = RelationSectionModel.pageSections(
            of: EntityCatalog[.location], recordID: locationRow.id, client: client)
        let inventory = try #require(relationSections.first { $0.spec.plan.subtree != nil })
        let store = RecordPageLoadStore(
            descriptor: EntityCatalog[.location], recordID: locationRow.id)

        await inventory.list.loadInitial()
        await inventory.setIncludesDescendants(true)

        // Hold the direct reload so `list.meta` is nil while in flight.
        holdReload.isOn = true
        let togglingOff = Task { await inventory.setIncludesDescendants(false) }
        await reloadGate.arrivals()
        #expect(inventory.list.meta == nil)

        // While meta is nil, ReadLoad retains the last known hasMore so the tab does not disappear.
        let midReloadPlan = DetailPagePlanner.plan(
            page: page, actions: [],
            loadOf: { load(store, $0, locationRow, relations: relationSections) },
            can: { _ in false },
            presentation: .testProjection(for: page))
        #expect(midReloadPlan.tabs.contains { $0.id == inventory.id })
        #expect(
            RecordPageTabs.drawn(midReloadPlan, page: page, tab: inventory.id)
                .contains { $0.id == inventory.id && $0.full && !$0.hidden })

        // Finish reload with 0 direct rows: the active tab stays mounted and visible instead of
        // kicking the member back to Overview.
        reloadGate.open()
        await togglingOff.value
        let emptyPlan = DetailPagePlanner.plan(
            page: page, actions: [],
            loadOf: { load(store, $0, locationRow, relations: relationSections) },
            can: { _ in false },
            presentation: .testProjection(for: page))
        let drawnEmpty = RecordPageTabs.drawn(emptyPlan, page: page, tab: inventory.id)
        #expect(drawnEmpty.contains { $0.id == inventory.id && $0.full && !$0.hidden })
    }

    @Test("Refreshing a widened relation re-reads its direct count and clears it to unknown on failure")
    func widenedRefreshRereadsDirectCountAndClearsToUnknownOnFailure() async throws {
        defer { PageStub.handler.withLock { $0 = nil } }
        let directCountOnServer = Mutex(0)
        let failDirectCount = Switch()
        answer { request in
            let input = StubNetworking.operationInput(of: request) ?? [:]
            let filters = input["filters"]?.objectValue ?? [:]
            let includeDescendants = filters["includeSubLocations"]?.boolValue == true
            if !includeDescendants && failDirectCount.isOn {
                return (500, Data())
            }
            let count = includeDescendants ? 10 : directCountOnServer.withLock { $0 }
            let rows: [JSONValue] = (0..<min(count, 10)).map { i in
                ["id": .string("INV-\(i + 1)"), "name": .string("Item \(i + 1)")]
            }
            return (
                200,
                Self.data([
                    "items": .array(rows),
                    "meta": [
                        "pageIndex": 0, "pageSize": 25,
                        "totalCount": .number(Double(count)),
                        "hasNextPage": false,
                    ],
                ])
            )
        }

        let client = try makeClient()
        let locationRow = try row(.location, ["id": "LOC-ROOT", "name": "Synthetic House"])
        let relationSections = RelationSectionModel.pageSections(
            of: EntityCatalog[.location], recordID: locationRow.id, client: client)
        let inventory = try #require(relationSections.first { $0.spec.plan.subtree != nil })
        let store = RecordPageLoadStore(
            descriptor: EntityCatalog[.location], recordID: locationRow.id)

        await inventory.list.loadInitial()
        #expect(inventory.effectiveDirectCount == 0)
        await inventory.setIncludesDescendants(true)
        #expect(inventory.effectiveDirectCount == 0)

        // Two direct items are added while widened; refreshing updates the direct count.
        directCountOnServer.withLock { $0 = 2 }
        await store.refreshRelations(for: [inventory.target.key], in: relationSections)
        #expect(inventory.effectiveDirectCount == 2)
        #expect(inventory.headingCountText == "2")

        // If re-reading the direct count fails, report unknown (nil) rather than a stale count.
        failDirectCount.isOn = true
        await store.refreshRelations(for: [inventory.target.key], in: relationSections)
        #expect(inventory.effectiveDirectCount == nil)
        #expect(inventory.headingCountText == nil)
    }
}

private nonisolated final class Switch: Sendable {
    private let state = Mutex(false)
    var isOn: Bool {
        get { state.withLock { $0 } }
        set { state.withLock { $0 = newValue } }
    }
}

private nonisolated final class SentInputs: Sendable {
    private let inputs = Mutex<[JSONValue]>([])
    var all: [JSONValue] { inputs.withLock { $0 } }
    func append(_ input: JSONValue) { inputs.withLock { $0.append(input) } }
}
