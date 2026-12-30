import CubbyAppCore
import CubbyKit
import Foundation
import Testing

@MainActor
private final class Workspace: HostedWorkspaceSession {
    var stopped = false
    var changes: [Set<EntityKey>] = []
    func stop() { stopped = true }
    func entitiesChanged(_ keys: Set<EntityKey>) { changes.append(keys) }
}

/// Records browser writes in order, and lets a test hold a bootstrap response back.
@MainActor
private final class Harness {
    let context = NativeWorkspaceContext()
    let baseURL = URL(string: "https://example.invalid")!
    var log: [String] = []
    var bootstraps = 0
    var expires: Date? = Date(timeIntervalSinceNow: 3600)
    var gate: CheckedContinuation<Void, Never>?
    var holds = false

    init() {
        context.browser = NativeWorkspaceBrowser(
            clearCookies: { [unowned self] _ in log.append("clear") },
            setCookie: { [unowned self] cookie, _ in log.append("set \(cookie.value)") },
            forgetIdentity: { [unowned self] in log.append("forget") })
        context.bootstrap = { [unowned self] _, _, _, _ in
            bootstraps += 1
            let value = "s\(bootstraps)"
            if holds { await withCheckedContinuation { gate = $0 } } else { await Task.yield() }
            var properties: [HTTPCookiePropertyKey: Any] = [
                .domain: "example.invalid", .path: "/", .name: "session", .value: value,
            ]
            properties[.expires] = expires
            return [HTTPCookie(properties: properties)!]
        }
    }

    func provider(_ token: String = "synthetic") async throws -> CredentialProvider {
        let provider = CredentialProvider(host: "example.invalid", store: InMemorySessionTokenStore())
        try await provider.set(.bearer(token))
        return provider
    }

    func open(_ credentials: CredentialProvider) async throws -> NativeWorkspaceContext.Lease {
        try await context.session(baseURL: baseURL, credentials: credentials, observer: nil)
    }

    func untilHeld() async { while gate == nil { await Task.yield() } }
}

// Failure modes: each open logging the others out; an expired or refused session reused; a late
// bootstrap reviving a signed-out account; one account's cookies or storage reaching the next.
@MainActor
@Suite("Shared workspace session")
struct NativeWorkspaceSessionTests {
    @Test func concurrentAndLaterOpensShareOneBootstrap() async throws {
        let harness = Harness()
        let credentials = try await harness.provider()
        async let first = harness.open(credentials)
        async let second = harness.open(credentials)
        let leases = try await [first, second]
        #expect(leases[0] == leases[1])
        #expect(try await harness.open(credentials) == leases[0])
        #expect(harness.log == ["clear", "set s1"])
    }

    @Test func expiryRenewsWithoutLoggingOtherWorkspacesOut() async throws {
        let harness = Harness()
        let credentials = try await harness.provider()
        harness.expires = Date(timeIntervalSinceNow: 30)
        _ = try await harness.open(credentials)
        _ = try await harness.open(credentials)
        #expect(harness.log == ["clear", "set s1", "set s2"])
    }

    @Test func onlyTheFirstRefusalOfALeaseForcesANewSession() async throws {
        let harness = Harness()
        let credentials = try await harness.provider()
        let refused = try await harness.open(credentials)
        harness.context.invalidate(refused)
        let renewed = try await harness.open(credentials)
        harness.context.invalidate(refused)
        #expect(renewed != refused)
        #expect(try await harness.open(credentials) == renewed)
        #expect(harness.bootstraps == 2)
    }

    @Test func aFailedBootstrapIsNotRemembered() async throws {
        let harness = Harness()
        let credentials = try await harness.provider()
        let working = harness.context.bootstrap
        harness.context.bootstrap = { _, _, _, _ in throw URLError(.notConnectedToInternet) }
        await #expect(throws: URLError.self) { try await harness.open(credentials) }
        harness.context.bootstrap = working
        _ = try await harness.open(credentials)
        #expect(harness.bootstraps == 1)
    }

    @Test func aChangedCredentialStopsEveryWorkspaceAndForgetsTheOldIdentityFirst() async throws {
        let harness = Harness()
        let credentials = try await harness.provider()
        _ = try await harness.open(credentials)
        let workspace = Workspace()
        harness.context.register(workspace)
        let generation = harness.context.identityGeneration
        try await credentials.set(.bearer("synthetic-other"))
        _ = try await harness.open(credentials)
        #expect(workspace.stopped)
        #expect(harness.context.identityGeneration == generation + 1)
        #expect(harness.log == ["clear", "set s1", "forget", "clear", "set s2"])
    }

    @Test func aResponseAfterSignOutSetsNothing() async throws {
        let harness = Harness()
        let credentials = try await harness.provider()
        harness.holds = true
        let opening = Task { try await harness.open(credentials) }
        await harness.untilHeld()
        harness.context.reset()
        await credentials.invalidate()
        harness.gate?.resume()
        await #expect(throws: CancellationError.self) { try await opening.value }
        harness.holds = false
        let callsBefore = harness.bootstraps
        harness.context.bootstrap = { _, credentials, _, _ in
            harness.bootstraps += 1
            guard case .bearer = await credentials.requestState().credential else {
                throw URLError(.userAuthenticationRequired)
            }
            Issue.record("Expected invalidated credentials after sign-out")
            return []
        }
        let error = await #expect(throws: URLError.self) {
            // Waits for the clearing to finish, then finds no account to open.
            _ = try await harness.open(credentials)
        }
        #expect(error?.code == .userAuthenticationRequired)
        #expect(harness.bootstraps == callsBefore + 1)
        #expect(harness.log == ["clear", "forget", "clear"])
    }

    @Test func aCredentialChangedMidBootstrapIsDiscardedWithoutAReset() async throws {
        let harness = Harness()
        let credentials = try await harness.provider()
        harness.holds = true
        let opening = Task { try await harness.open(credentials) }
        await harness.untilHeld()
        try await credentials.set(.bearer("synthetic-other"))
        harness.gate?.resume()
        await #expect(throws: CancellationError.self) { try await opening.value }
        harness.holds = false
        _ = try await harness.open(credentials)
        #expect(harness.log == ["clear", "forget", "clear", "set s2"])
    }

    @Test func aWriteReachesEveryWorkspaceExceptItsOwn() {
        let model = AppModel.preview(signedIn: true)
        let writer = Workspace()
        let other = Workspace()
        model.nativeWorkspaces.register(writer)
        model.nativeWorkspaces.register(other)
        model.recordEntityMutation(keys: [.product], from: writer)
        #expect(writer.changes.isEmpty)
        #expect(other.changes == [[.product]])
        model.recordEntityMutation(keys: [.image])
        #expect(writer.changes == [[.image]])
    }

    @Test(.timeLimit(.minutes(1))) func aRefusedLoginAndSignOutBothEndTheSharedSession() async {
        let rejected = AppModel.preview(signedIn: true)
        let workspace = Workspace()
        rejected.nativeWorkspaces.register(workspace)
        await rejected.credentials.expire(revision: rejected.credentials.authenticationRevision())
        while rejected.phase == .signedIn { await Task.yield() }
        #expect(rejected.phase == .signedOut)
        #expect(workspace.stopped)

        let leaving = AppModel.preview(signedIn: true)
        let open = Workspace()
        leaving.nativeWorkspaces.register(open)
        await leaving.signOut()
        #expect(open.stopped)
    }
}
