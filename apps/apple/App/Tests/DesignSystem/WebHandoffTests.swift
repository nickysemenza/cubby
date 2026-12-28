import CubbyKit
import Foundation
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyDesignSystem

@Suite("Web handoff destinations")
struct WebHandoffTests {
    private let handoff = WebHandoff(baseURL: URL(string: "https://cubby.example.invalid")!)

    private func url(_ target: WebHandoff.Target) -> String { handoff.url(target).absoluteString }

    @Test func recordOpensItsShortcodeAndADeclaredSectionAsTheHash() {
        #expect(url(.record(key: .product, id: "PRD-4K7M")) == "https://cubby.example.invalid/PRD-4K7M")
        #expect(
            url(.record(id: "RUN-4K7M", section: RecordSectionKey.Run.photoBatch))
                == "https://cubby.example.invalid/RUN-4K7M#photo-batch")
    }

    @Test func usdaUsesTheEntityAwareNumericCanonicalRoute() {
        #expect(url(.record(key: .usdaFood, id: "12345")) == "https://cubby.example.invalid/usda/12345")
    }

    @Test func routeSortsItsQueryAndCarriesNoFragment() {
        #expect(url(.route(path: "/work/handled")) == "https://cubby.example.invalid/work/handled")
        #expect(
            url(.route(path: "/finance/expenses", query: ["view": "analytics", "group": "month"]))
                == "https://cubby.example.invalid/finance/expenses?group=month&view=analytics")
    }

    @Test func copyPutsTheShortcodeOrTheTitleForExternalIDs() {
        #expect(RecordCopyText.text(key: .product, id: "PRD-4K7M", title: "Cedar shelf") == "PRD-4K7M")
        #expect(RecordCopyText.text(key: .usdaFood, id: "12345", title: "Oats, rolled") == "Oats, rolled")
    }

    @Test func workspacePageStripsNativeWorkspaceAndPreservesEditedQueryAndFragment() throws {
        let edited = try #require(
            URL(
                string:
                    "https://cubby.example.invalid/explore?nativeWorkspace=explore&v=2&formula=a%2Bb&series=one&series=two&report=carrier-volume#panel-2"
            ))
        #expect(
            url(.workspacePage(edited))
                == "https://cubby.example.invalid/explore?v=2&formula=a%2Bb&series=one&series=two&report=carrier-volume#panel-2"
        )

        let bare = try #require(
            URL(string: "https://cubby.example.invalid/explore?nativeWorkspace=explore"))
        #expect(url(.workspacePage(bare)) == "https://cubby.example.invalid/explore")

        let duplicateFlag = try #require(
            URL(
                string:
                    "https://cubby.example.invalid/explore?nativeWorkspace=explore&nativeWorkspace=work&preset=spending"
            ))
        #expect(url(.workspacePage(duplicateFlag)) == "https://cubby.example.invalid/explore?preset=spending")

        let customServer = WebHandoff(baseURL: try #require(URL(string: "https://cubby.example.com:8443/")))
        #expect(
            customServer.url(.workspacePage(duplicateFlag)).absoluteString
                == "https://cubby.example.com:8443/explore?preset=spending")
    }
}
