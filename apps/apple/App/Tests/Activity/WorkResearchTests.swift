import CubbyKit
import Foundation
import Testing

@testable import Cubby
@testable import CubbyAppCore

@MainActor
struct WorkResearchTests {
    private let device = "00000000-0000-4000-8000-000000000001"

    @Test func opensResearchUnderWorkWithTheSavedEntity() {
        let navigator = Navigator()
        let link = CubbyLink.workResearch(entity: .product)
        #expect(CubbyLink(url: link.url) == link)
        navigator.open(link)
        #expect(navigator.section == .activity)
        #expect(navigator.paths[.activity] == [.workResearch(entity: .product)])
        #expect(navigator.macDestination == .workResearch)
        navigator.macDestination = .section(.activity)
        #expect(navigator.paths[.activity]?.isEmpty == true)
    }

    @Test func researchFiltersUseTheServerViewEntityAndQuery() {
        let filter = WorkResearchFilter(view: .history, entity: .product, query: "  synthetic kettle ")
        let request = filter.input(page: 2)
        #expect(request.view == .history)
        #expect(request.entity?.rawValue == "product")
        #expect(request.query == "synthetic kettle")
        #expect(request.pageIndex == 2)

        let all = WorkResearchFilter(view: .open, entity: nil, query: " ")
        #expect(all.input(page: 0).entity == nil)
        #expect(all.input(page: 0).query == nil)
    }

    @Test func returningFromChromeRefreshesTheCurrentPageUntilTheScopeChanges() async throws {
        let model = WorkResearchModel()
        var output = try fixture(device: device)
        output.totalCount = 100
        let open = WorkResearchFilter(view: .open, entity: nil, query: "")
        let history = WorkResearchFilter(view: .history, entity: nil, query: "")
        var requests: [Int?] = []
        let fetch: WorkResearchModel.Fetch = { input in
            requests.append(input.pageIndex)
            return output
        }
        await model.load(open, session: 1, fetch: fetch)
        await model.load(open, page: 2, session: 1, fetch: fetch)
        await model.load(open, session: 1, fetch: fetch)
        #expect(model.page == 2)
        await model.load(history, session: 1, fetch: fetch)
        await model.load(history, page: 3, session: 1, fetch: fetch)
        await model.load(history, session: 2, fetch: fetch)
        #expect(requests == [0, 2, 2, 0, 3, 0])
        #expect(model.page == 0)
    }

    @Test func storeGroupsKeepAccountsSeparate() async throws {
        let model = WorkResearchModel()
        var output = try fixture(device: device)
        let first = try #require(output.items.first)
        var sameAccount = first
        sameAccount.id = "PRD-8K3M"
        sameAccount.handoff?.host = "www.store.example.invalid"
        var otherAccount = first
        otherAccount.id = "PRD-3Q9M"
        otherAccount.handoff?.accountId = "other-synthetic-account"
        output.items = [first, sameAccount, otherAccount]
        await model.load(.init(view: .open, entity: nil, query: ""), session: 1) { _ in output }
        let firstGroup = try #require(first.storeGroup)
        let secondGroup = try #require(otherAccount.storeGroup)
        #expect(model.storeCounts == [firstGroup: 2, secondGroup: 1])
    }

    @Test func onlyCurrentSupportedActionsCanReachTheConnectedDevice() async throws {
        let model = WorkResearchModel()
        let output = try fixture(device: device)
        let row = try #require(output.items.first)
        #expect(row.presentedActions.map(\.id) == ["RUN-4K7M:open_store"])
        let action = try #require(row.presentedActions.first)
        #expect(action.input.deviceId == device)
        let unbound = try fixture(device: "not-a-device")
        #expect(unbound.items.first?.presentedActions.isEmpty == true)

        let filter = WorkResearchFilter(view: .open, entity: nil, query: "")
        await model.load(filter, session: 1) { _ in output }
        let accepted = await model.perform(action, record: row.recordID) { input in
            #expect(input == action.input)
            return try JSONDecoder().decode(
                ProductResearchActionOut.self, from: Data(#"{"accepted":true}"#.utf8))
        }
        #expect(accepted)
        #expect(model.actionNotice == "Sent to Chrome on Synthetic Chrome.")

        await model.load(.init(view: .history, entity: nil, query: ""), session: 1) { _ in
            try JSONDecoder().decode(
                WorkResearchOutput.self, from: Data(#"{"items":[],"totalCount":0}"#.utf8))
        }
        let stale = await model.perform(action, record: row.recordID) { _ in
            Issue.record("A stale Research row reached the action endpoint.")
            throw CancellationError()
        }
        #expect(!stale)
    }

    @Test func evidenceLinksMatchThePublishedHTTPSHostWithoutCredentials() throws {
        let row = try #require(fixture(device: device).items.first)
        #expect(
            row.evidence.map { $0.safeURL?.absoluteString } == [
                "https://store.example.invalid/listing", nil, nil,
            ])
    }

    private func fixture(device: String) throws -> WorkResearchOutput {
        try JSONDecoder().decode(
            WorkResearchOutput.self,
            from: Data(
                """
                {
                  "items": [{
                    "entity": "product", "id": "PRD-4K7M", "name": "Synthetic kettle", "score": null,
                    "status": "needs_member", "automatic": "member",
                    "reason": {"message": "Store access needs attention.", "code": "sign_in_required"},
                    "moreCount": 0, "nextStep": "Open the store in Chrome.",
                    "gaps": [], "attempts": [],
                    "evidence": [
                      {"label": "Synthetic listing", "host": "store.example.invalid", "url": "https://store.example.invalid/listing"},
                      {"label": "Other host", "host": "store.example.invalid", "url": "https://other.example.invalid/listing"},
                      {"label": "Credentials", "host": "store.example.invalid", "url": "https://who@store.example.invalid/listing"}
                    ],
                    "handoff": {"host": "store.example.invalid", "accountId": "synthetic",
                      "accountLabel": "Synthetic account", "deviceId": "\(device)", "deviceLabel": "Synthetic Chrome"},
                    "actions": [
                      {"id": "open_store", "label": "Open store in Chrome", "runId": "RUN-4K7M"},
                      {"id": "unshipped_action", "label": "Unavailable action", "runId": "RUN-4K7M"}
                    ]
                  }],
                  "totalCount": 1
                }
                """.utf8))
    }
}
