import CubbyAppCore
import CubbyKit
import Foundation
import Testing

@testable import CubbyRecords

// Failure modes: switching away from Explore and opening a different (or repeated) Explore link
// resurrecting the prior report via stale resumeURL; uncommitted or failed loads polluting the
// live URL or resume URL; edited SPA history URLs failing to reach the "Open on web" handoff.
@MainActor
@Suite("Hosted workspace navigation and resume")
struct HostedWorkspaceNavigationTests {
    private let base = URL(string: "https://cubby.example.invalid")!

    @Test func exploreResumeStateRestoresOnlyMatchingSurfaceAndReloadToken() throws {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let defaultExplore = NativeWorkspaceSurface.explore(query: [:])
        let editedURL = try #require(
            URL(
                string:
                    "https://cubby.example.invalid/explore?nativeWorkspace=explore&preset=spending&granularity=week"
            ))
        let saved = HostedWorkspaceResumeState(
            surfaceURL: policy.workspaceURL(defaultExplore),
            reloadToken: nil,
            documentURL: editedURL
        )

        // Switching back to the same Explore tab restores the user's edited report.
        #expect(saved.documentURL(for: defaultExplore, reloadToken: nil, policy: policy) == editedURL)

        // Opening a different Explore link must not resurrect the previous report.
        let otherReport = NativeWorkspaceSurface.explore(query: ["report": "carrier-volume"])
        #expect(saved.documentURL(for: otherReport, reloadToken: nil, policy: policy) == nil)

        // Reopening even the same surface with a new link token forces a fresh load.
        #expect(saved.documentURL(for: defaultExplore, reloadToken: UUID(), policy: policy) == nil)

        // Switching servers invalidates the saved resume URL.
        let otherServer = NativeWorkspacePolicy(
            baseURL: try #require(URL(string: "https://other.example.invalid")))
        #expect(saved.documentURL(for: defaultExplore, reloadToken: nil, policy: otherServer) == nil)
    }

    @Test func reopeningSameReportLinkWithFreshTokenDiscardsSavedEdits() throws {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let firstToken = UUID()
        let secondToken = UUID()
        let reportSurface = NativeWorkspaceSurface.explore(query: [
            "report": "carrier-volume", "v": "2",
        ])
        let reorderedSurface = NativeWorkspaceSurface.explore(query: [
            "v": "2", "report": "carrier-volume",
        ])
        let editedURL = try #require(
            URL(
                string:
                    "https://cubby.example.invalid/explore?nativeWorkspace=explore&report=carrier-volume&v=2&granularity=day"
            ))
        let saved = HostedWorkspaceResumeState(
            surfaceURL: policy.workspaceURL(reportSurface),
            reloadToken: firstToken,
            documentURL: editedURL
        )

        #expect(
            saved.documentURL(for: reorderedSurface, reloadToken: firstToken, policy: policy) == editedURL)
        #expect(saved.documentURL(for: reportSurface, reloadToken: secondToken, policy: policy) == nil)
    }

    @Test func resumeStateRejectsDifferentConnectionsRootAndUntrustedURLs() throws {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let productA = NativeWorkspaceSurface.connections(entity: "product", id: "PRD-4K7M")
        let productB = NativeWorkspaceSurface.connections(entity: "product", id: "PRD-7M4K")
        let savedA = HostedWorkspaceResumeState(
            surfaceURL: policy.workspaceURL(productA),
            reloadToken: nil,
            documentURL: policy.workspaceURL(productA)
        )
        #expect(savedA.documentURL(for: productA, reloadToken: nil, policy: policy) != nil)
        #expect(savedA.documentURL(for: productB, reloadToken: nil, policy: policy) == nil)

        let explore = NativeWorkspaceSurface.explore(query: [:])
        let missingFlag = HostedWorkspaceResumeState(
            surfaceURL: policy.workspaceURL(explore),
            reloadToken: nil,
            documentURL: try #require(URL(string: "https://cubby.example.invalid/explore?preset=spending"))
        )
        #expect(missingFlag.documentURL(for: explore, reloadToken: nil, policy: policy) == nil)

        let wrongHost = HostedWorkspaceResumeState(
            surfaceURL: policy.workspaceURL(explore),
            reloadToken: nil,
            documentURL: try #require(URL(string: "https://evil.test/explore?nativeWorkspace=explore"))
        )
        #expect(wrongHost.documentURL(for: explore, reloadToken: nil, policy: policy) == nil)
    }

    @Test func hostTracksCommittedWorkspaceEditsAndIgnoresUncommittedOrFailedURLs() throws {
        let model = AppModel.preview(signedIn: true, baseURL: base)
        let surface = NativeWorkspaceSurface.explore(query: ["report": "carrier-volume"])
        var observed: [URL] = []
        let host = HostedWorkspaceHost(
            model: model,
            surface: surface,
            handlers: .init(urlChanged: { observed.append($0) })
        )
        defer { host.stop() }

        #expect(
            host.documentURL.absoluteString
                == "https://cubby.example.invalid/explore?nativeWorkspace=explore&report=carrier-volume")

        let edited = try #require(
            URL(
                string:
                    "https://cubby.example.invalid/explore?nativeWorkspace=explore&report=carrier-volume&granularity=week"
            ))

        // Before the document commits, URL changes are ignored and nothing is saved for resume.
        host.recordCurrentURL(edited)
        #expect(host.currentURL == nil)
        #expect(host.resumeDocumentURL == nil)
        #expect(observed.isEmpty)

        // Once committed, workspace document edits update currentURL and notify once per change.
        host.documentCommitted = true
        host.recordCurrentURL(base.appending(path: "settings"))
        #expect(host.currentURL == nil)
        #expect(observed.isEmpty)

        host.recordCurrentURL(edited)
        host.recordCurrentURL(edited)
        #expect(host.currentURL == edited)
        #expect(host.resumeDocumentURL == edited)
        #expect(observed == [edited])

        // An HTTP failure response suppresses resume and further URL updates.
        host.responseFailureStatus = 500
        #expect(host.resumeDocumentURL == nil)
        let afterError = try #require(
            URL(string: "https://cubby.example.invalid/explore?nativeWorkspace=explore&preset=spending"))
        host.recordCurrentURL(afterError)
        #expect(host.currentURL == edited)
        #expect(observed == [edited])
    }

    @Test func hostAppliesValidResumeURLAndFallsBackWhenUntrusted() throws {
        let model = AppModel.preview(signedIn: true, baseURL: base)
        let surface = NativeWorkspaceSurface.explore(query: ["report": "carrier-volume"])
        let resumed = try #require(
            URL(
                string:
                    "https://cubby.example.invalid/explore?nativeWorkspace=explore&report=carrier-volume&range=90d"
            ))

        let resumedHost = HostedWorkspaceHost(model: model, surface: surface, documentURL: resumed)
        defer { resumedHost.stop() }
        #expect(resumedHost.documentURL == resumed)

        let untrusted = try #require(URL(string: "https://evil.test/explore?nativeWorkspace=explore"))
        let fallbackHost = HostedWorkspaceHost(model: model, surface: surface, documentURL: untrusted)
        defer { fallbackHost.stop() }
        #expect(fallbackHost.documentURL == NativeWorkspacePolicy(baseURL: base).workspaceURL(surface))
    }

    @Test func transientRefreshDispatchErrorPreservesReadyPageAndRequeuesKeys() async throws {
        let model = AppModel.preview(signedIn: true, baseURL: base)
        let surface = NativeWorkspaceSurface.explore(query: [:])
        let host = HostedWorkspaceHost(model: model, surface: surface)
        defer { host.stop() }

        host.credentialRevision = await model.credentials.authenticationRevision()
        await host.handle(try NativeWorkspaceMessage.decode(["version": 1, "type": "ready"]))
        #expect(host.ready)
        #expect(host.error == nil)

        host.dispatchOverride = { _, _ in throw URLError(.cannotLoadFromNetwork) }
        host.entitiesChanged([.purchase])
        await host.refreshTask?.value

        #expect(host.ready)
        #expect(host.error == nil)
        #expect(host.pendingRefresh == [.purchase])

        var dispatched: [String] = []
        host.dispatchOverride = { event, _ in dispatched.append(event) }
        await host.flushRefresh()?.value

        #expect(dispatched == ["cubby-workspace-refresh"])
        #expect(host.pendingRefresh.isEmpty)
        #expect(host.ready)
        #expect(host.error == nil)
    }
}
