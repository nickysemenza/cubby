import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

@Suite("CubbyLink")
struct CubbyLinkTests {
    private func link(_ string: String) -> CubbyLink? {
        URL(string: string).flatMap { CubbyLink(url: $0) }
    }

    @Test(
        arguments: [
            ("cubby://entity/PRD-2345", EntityKey.product, "PRD-2345"),
            ("cubby://entity/loc-2345", EntityKey.location, "LOC-2345"),
            ("cubby://entity/RCP-2345", EntityKey.recipe, "RCP-2345"),
        ]
    )
    func entityLinksResolveTheKindFromThePrefix(urlString: String, kind: EntityKey, id: String) {
        #expect(link(urlString) == .entity(kind, id: id))
    }

    @Test func captureAndAuditTakeAnOptionalLocation() {
        #expect(link("cubby://capture") == .capture(location: nil))
        #expect(link("cubby://capture?location=LOC-2345") == .capture(location: LocationCode("LOC-2345")))
        #expect(link("cubby://audit?location=LOC-2345") == .audit(location: LocationCode("LOC-2345")))
        #expect(link("cubby://camera?mode=code") == .camera(mode: .code, locationId: nil))
        #expect(link("cubby://camera") == nil)
        #expect(
            link("cubby://camera?mode=count&location=LOC-2345")
                == .camera(mode: .count, locationId: LocationCode("LOC-2345")))
        #expect(link("cubby://camera?mode=sweep") == nil)
        #expect(link("cubby://camera?mode=count&location=PRD-2345") == nil)
        let camera = CubbyLink.camera(mode: .count, locationId: LocationCode("LOC-2345"))
        #expect(CubbyLink(url: camera.url) == camera)
        #expect(link("cubby://photos") == .photos)
        #expect(link("cubby://identify") == .identify)
        #expect(link("cubby://today") == .today)
        #expect(link("cubby://search") == .search)
        #expect(link("cubby://dev") == .dev)
        #expect(link("cubby://ui") == .designSystem(layer: nil))
        #expect(link("cubby://ui?layer=tokens") == .designSystem(layer: "tokens"))
        #expect(link("cubby://ui?layer=data-ink") == .designSystem(layer: "data-ink"))
        #expect(link("cubby://ui/extra") == nil)
        #expect(link("cubby://ui?layer=") == nil)
        #expect(link("cubby://ui?layer=bad%20space") == nil)
    }

    @Test func calendarTakesAnOptionalPeriodAndDay() {
        #expect(link("cubby://calendar") == .calendar(period: nil, date: nil))
        #expect(
            link("cubby://calendar?period=4-weeks&date=2026-12-10")
                == .calendar(period: .fourWeeks, date: "2026-12-10"))
        #expect(link("cubby://calendar?period=year") == .calendar(period: .year, date: nil))
        #expect(link("cubby://calendar?period=decade") == nil)
        #expect(link("cubby://calendar?date=2026-02-30") == nil)
        #expect(link("cubby://calendar?date=2026-12-10&date=2026-12-11") == nil)
        let calendar = CubbyLink.calendar(period: .month, date: "2026-12-10")
        #expect(CubbyLink(url: calendar.url) == calendar)
    }

    @Test func activityOpensTheListOrOneRun() {
        #expect(link("cubby://activity") == .activity(run: nil))
        #expect(link("cubby://activity/RUN-EXAMPLE") == .activity(run: "RUN-EXAMPLE"))
        #expect(link("cubby://activity/IPR-EXAMPLE") == .activity(run: "IPR-EXAMPLE"))
        // Lowercase input still resolves — printed/typed links are not guaranteed uppercase.
        #expect(link("cubby://activity/run-example") == .activity(run: "RUN-EXAMPLE"))
        // Neither a catalog shortcode nor the run-id shape.
        #expect(link("cubby://activity/PRD-2345") == nil)
        #expect(link("cubby://activity/RUN-") == nil)
        #expect(link("cubby://activity/nope") == nil)
        #expect(link("cubby://activity/local/photo-library-scan") == .localActivity("photo-library-scan"))
        #expect(link("cubby://activity/local/../photos") == nil)
    }

    @Test func cliHandoffTargetsOnlyItsSelectedAppIdentity() {
        let request = CubbyLink.cliAuth(port: 51234, nonce: String(repeating: "a", count: 43))
        let url = request.url(appIdentity: .development)
        #expect(CubbyLink(url: url, appIdentity: .development) == request)
        #expect(CubbyLink(url: url, appIdentity: .production) == nil)
    }

    @Test func cliAuthCarriesPortAndNonce() {
        let nonce = String(repeating: "a", count: 43)
        #expect(link("cubby://cli-auth?port=51234&nonce=\(nonce)") == .cliAuth(port: 51234, nonce: nonce))
        // Ports are 1...65535, numeric, and singular.
        #expect(link("cubby://cli-auth?port=0&nonce=\(nonce)") == nil)
        #expect(link("cubby://cli-auth?port=65536&nonce=\(nonce)") == nil)
        #expect(link("cubby://cli-auth?port=abc&nonce=\(nonce)") == nil)
        #expect(link("cubby://cli-auth?nonce=\(nonce)") == nil)
        #expect(link("cubby://cli-auth?port=51234&nonce=\(nonce)&port=51235") == nil)
        // The nonce is required, ASCII, and bounded — it authenticates the loopback handoff.
        #expect(link("cubby://cli-auth?port=51234") == nil)
        #expect(link("cubby://cli-auth?port=51234&nonce=") == nil)
        #expect(link("cubby://cli-auth?port=51234&nonce=has space") == nil)
        #expect(link("cubby://cli-auth?port=51234&nonce=\(nonce)&nonce=\(nonce)") == nil)
        #expect(link("cubby://cli-auth/extra?port=51234&nonce=\(nonce)") == nil)
    }

    @Test func rejectsWrongSchemeHostOrScope() {
        #expect(link("cubby-mobile://entity/PRD-2345") == nil)
        #expect(link("cubby://entity/XYZ-1") == nil)
        #expect(link("cubby://entity") == nil)
        #expect(link("cubby://widgets") == nil)
        // A capture scoped to a product is a malformed link, not an unscoped capture.
        #expect(link("cubby://capture?location=PRD-2345") == nil)
    }

    @Test func universalLinksResolveTheShortcodeInTheLastPathSegment() {
        // The printed label URL: bare shortcode as the whole path.
        #expect(link("https://cubby.nickysemenza.com/LOC-A3F2") == .entity(.location, id: "LOC-A3F2"))
        // A friendlier `/locations/<code>` form — only the last segment matters.
        #expect(
            link("https://cubby.nickysemenza.com/locations/LOC-A3F2") == .entity(.location, id: "LOC-A3F2"))
        // Host-agnostic: the app's configured base URL resolves the same way as the prod host.
        #expect(link("http://localhost:3000/PRD-X7K9") == .entity(.product, id: "PRD-X7K9"))
        // A real route that isn't a shortcode, and a bare host, both fail to resolve.
        #expect(link("https://cubby.nickysemenza.com/recipes") == nil)
        #expect(link("https://example.com/") == nil)
        // Labels printed before the prefix cutover (`L-A3F2`) are the server's to resolve; the
        // app's offline prefix match only knows canonical prefixes.
        #expect(link("https://cubby.nickysemenza.com/L-A3F2") == nil)
    }

    @Test func browserSettingsOpensTheBrowserPane() {
        #expect(link("cubby://settings/browser") == .browserSettings)
        #expect(link("cubby://settings/BROWSER") == .browserSettings)
        #expect(CubbyLink.browserSettings.url.absoluteString == "cubby://settings/browser")
        #expect(link("cubby://settings") == nil)
        #expect(link("cubby://settings/server") == nil)
        #expect(link("cubby://settings/browser/extra") == nil)
        #expect(link("cubby://settings/browser?tab=grants") == nil)
    }

    @Test func browserHandoffTakesExactlyOneSafeID() {
        let id = "00000000-0000-4000-8000-000000000001"
        #expect(link("cubby://browser-handoff?id=\(id)") == .browserHandoff(coordinationId: id))
        #expect(link("cubby://browser-handoff?coordinationId=\(id)") == .browserHandoff(coordinationId: id))
        #expect(
            CubbyLink.browserHandoff(coordinationId: id).url.absoluteString
                == "cubby://browser-handoff?id=\(id)")
        #expect(link("cubby://browser-handoff") == nil)
        #expect(link("cubby://browser-handoff?id=") == nil)
        #expect(link("cubby://browser-handoff?id=\(id)&id=\(id)") == nil)
        #expect(link("cubby://browser-handoff?id=\(id)&coordinationId=\(id)") == nil)
        #expect(link("cubby://browser-handoff?id=\(id)&next=https://example.com") == nil)
        #expect(link("cubby://browser-handoff?id=..%2Fgrants") == nil)
        #expect(link("cubby://browser-handoff?id=has%20space") == nil)
        #expect(link("cubby://browser-handoff?id=\(String(repeating: "a", count: 65))") == nil)
        #expect(link("cubby://browser-handoff/\(id)") == nil)
        #expect(link("cubby://browser-handoff?other=\(id)") == nil)
    }

    @Test func roundTrips() throws {
        let links: [CubbyLink] = [
            .entity(.product, id: "PRD-2345"),
            .capture(location: nil),
            .capture(location: LocationCode("LOC-2345")),
            .audit(location: LocationCode("LOC-2345")),
            .photos,
            .identify,
            .today,
            .search,
            .dev,
            .designSystem(layer: nil),
            .designSystem(layer: "machinery"),
            .activity(run: nil),
            .activity(run: "RUN-EXAMPLE"),
            .activity(run: "IPR-EXAMPLE"),
            .localActivity("photo-library-scan"),
            .cliAuth(port: 51234, nonce: String(repeating: "a", count: 43)),
            .browserSettings,
            .browserHandoff(coordinationId: "00000000-0000-4000-8000-000000000001"),
        ]
        for original in links {
            #expect(CubbyLink(url: original.url) == original)
        }
        #expect(CubbyLink.entity(.product, id: "PRD-2345").url.absoluteString == "cubby://entity/PRD-2345")
        #expect(CubbyLink.designSystem(layer: nil).url.absoluteString == "cubby://ui")
        #expect(CubbyLink.designSystem(layer: "tokens").url.absoluteString == "cubby://ui?layer=tokens")
    }
}
