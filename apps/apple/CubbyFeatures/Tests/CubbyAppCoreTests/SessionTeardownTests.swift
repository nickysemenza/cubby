import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import CubbyAppCore
@testable import CubbyAppServices
@testable import CubbyKitPhoto
@testable import CubbyPhotoServices

/// Whose session ends, and whose unsent photos survive it. Every server here is a stub on a
/// one-off host and every login lives in memory, so no real session is ever touched.
@MainActor
@Suite("Session teardown", .serialized, .timeLimit(.minutes(1)))
struct SessionTeardownTests {
    @Test func aLate401AfterANewSignInLeavesTheNewLoginAlone() async throws {
        let server = StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        #expect(model.credential == .bearer("token-a-1"))

        let held = server.hold("location.makeTree", token: "token-a-1")
        let client = model.client
        let late = Task { try await client.locationTree() }
        await held.arrived()
        await server.expire(model)

        await model.signIn(email: "a", password: "synthetic")
        #expect(model.credential == .bearer("token-a-2"))
        model.keepJob("job-1")
        let session = model.sessionGeneration
        held.open()
        let refusal = await #expect(throws: CubbyAPIError.self) { try await late.value }
        #expect(refusal?.isUnauthorized == true)

        #expect(await model.credentials.current() == .bearer("token-a-2"))
        #expect(model.phase == .signedIn)
        #expect(model.sessionGeneration == session)
        #expect(model.pendingPhotoCommits.job("job-1") != nil)
        #expect(server.signOuts == [])
    }

    @Test func thePersonWhoseSessionExpiredGetsTheirUnsentWorkBack() async throws {
        let server = StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        model.keepJob("job-1")
        let run = try server.keepImportRun(model)
        let draft = "cubby.photo-pass.v1.\(model.workOwner.draftNamespace).house"
        UserDefaults.standard.set(Data("synthetic".utf8), forKey: draft)
        let savesLate = model.sessionDraftNamespace

        await server.expire(model)
        #expect(model.activeError?.diagnostic.context == AppModel.expiredContext)
        #expect(model.photoImportFlows.isEmpty)
        #expect(savesLate() == nil)
        #expect(server.signOuts == [])

        await model.signIn(email: "a", password: "synthetic")
        #expect(model.credential == .bearer("token-a-2"))
        #expect(model.pendingPhotoCommits.job("job-1")?.phase == .interrupted)
        #expect(model.photoImportFlows.map(\.liveActivityBatchID) == [run])
        #expect(draft == "cubby.photo-pass.v1.\(model.workOwner.draftNamespace).house")
        #expect(UserDefaults.standard.data(forKey: draft) != nil)
        #expect(savesLate() == nil)
    }

    @Test func anotherPersonNeverSeesOrSendsThem() async throws {
        let server = StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        model.keepJob("job-1")
        let run = try server.keepImportRun(model)
        let owner = model.workOwner
        await server.expire(model)

        await model.signIn(email: "b", password: "synthetic")
        #expect(model.credential == .bearer("token-b-1"))
        #expect(model.workOwner != owner)
        #expect(model.pendingPhotoCommits.jobs.isEmpty)
        model.continuePhotoImports()
        #expect(model.photoImportFlows.isEmpty)

        await server.expire(model)
        await model.signIn(email: "a", password: "synthetic")
        #expect(model.pendingPhotoCommits.job("job-1")?.phase == .interrupted)
        #expect(model.photoImportFlows.map(\.liveActivityBatchID) == [run])
    }

    @Test func aServerChangeDuringTeardownOpensOnlyTheNewServer() async throws {
        let old = StubServer()
        let new = StubServer()
        defer { old.cleanUp(); new.cleanUp() }
        let model = old.model()
        await model.signIn(email: "a", password: "synthetic")
        model.keepJob("job-1")
        let owner = model.workOwner
        try old.store.save(.bearer(new.issue("b")), for: CubbyBaseURL.host(of: new.url))

        let stopping = Latch()
        AppHooks.stopHealth = { await stopping.pass() }
        defer { AppHooks.stopHealth = {} }
        await old.expire(model)
        await stopping.arrived()
        model.baseURL = new.url
        stopping.open()
        await observe { model.accountID != nil && model.phase == .signedIn }

        #expect(model.credential == .bearer("token-b-1"))
        #expect(model.pendingPhotoCommits.jobs.isEmpty)
        #expect(try old.store.load(for: CubbyBaseURL.host(of: new.url)) == .bearer("token-b-1"))
        #expect(old.signOuts == [] && new.signOuts == [])
        #expect(model.photoCommitStore(owner: owner).loadAll().map(\.id) == ["job-1"])
    }

    @Test func aServerChangeDuringSignOutSparesTheNewServersLogin() async throws {
        let old = StubServer()
        let new = StubServer()
        defer { old.cleanUp(); new.cleanUp() }
        let model = old.model()
        await model.signIn(email: "a", password: "synthetic")
        try old.store.save(.bearer(new.issue("b")), for: CubbyBaseURL.host(of: new.url))

        let held = old.hold("sign-out", token: "token-a-1")
        let signOut = Task { await model.signOut() }
        await held.arrived()
        model.baseURL = new.url
        await observe { model.accountID != nil && model.phase == .signedIn }
        held.open()
        await signOut.value

        #expect(model.phase == .signedIn)
        #expect(model.credential == .bearer("token-b-1"))
        #expect(try old.store.load(for: CubbyBaseURL.host(of: new.url)) == .bearer("token-b-1"))
        #expect(try old.store.load(for: CubbyBaseURL.host(of: old.url)) == nil)
        #expect(old.signOuts == ["token-a-1"] && new.signOuts == [])
    }

    @Test func signingOutRevokesThisLoginAndDeletesItsUnsentPhotos() async throws {
        let server = StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        model.keepJob("job-1")
        let owner = model.workOwner
        let draft = "cubby.photo-pass.v1.\(owner.draftNamespace).house"
        UserDefaults.standard.set(Data("synthetic".utf8), forKey: draft)

        await model.signOut()
        #expect(model.phase == .signedOut)
        #expect(model.credential == nil && model.accountID == nil)
        #expect(model.activeError == nil)
        #expect(server.signOuts == ["token-a-1"])
        #expect(try server.store.load(for: CubbyBaseURL.host(of: server.url)) == nil)
        #expect(model.photoCommitStore(owner: owner).loadAll().isEmpty)
        #expect(UserDefaults.standard.data(forKey: draft) == nil)

        await model.signIn(email: "a", password: "synthetic")
        #expect(model.pendingPhotoCommits.jobs.isEmpty)
    }

    /// An install from before accounts were recorded: its journals sit under the session token.
    @Test func workKeptUnderTheCredentialMovesToTheAccountOnceNamed() async throws {
        let server = StubServer()
        defer { server.cleanUp() }
        try server.store.save(.bearer(server.issue("a")), for: CubbyBaseURL.host(of: server.url))
        let earlier = WorkOwner(server: server.url, credential: .bearer("token-a-1"))
        let model = server.model()
        let queue = PendingPhotoCommitQueue(
            store: model.photoCommitStore(owner: earlier), undoWindow: .seconds(600)
        ) { _, _, _ in throw URLError(.cancelled) }
        queue.enqueue(.group(.synthetic("job-1")), title: "Synthetic", id: "job-1")
        queue.suspend()

        let naming = server.hold("get-session", token: "token-a-1")
        await model.restoreSession()
        #expect(model.phase == .signedIn && model.accountID == nil)
        #expect(model.pendingPhotoCommits.job("job-1")?.phase == .interrupted)
        naming.open()
        await observe { model.accountID != nil }

        #expect(model.pendingPhotoCommits.job("job-1")?.phase == .interrupted)
        #expect(model.photoCommitStore(owner: earlier).loadAll().isEmpty)
        #expect(model.photoCommitStore(owner: model.workOwner).loadAll().map(\.id) == ["job-1"])
    }

    @Test func anUploadLinks401IsShownWithoutEndingTheSession() async throws {
        let server = StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        model.handle(CubbyAPIError(status: 401, operationID: "upload", detail: nil), context: "test.upload")
        await observe { model.activeError != nil }
        #expect(model.activeError?.diagnostic.context == "test.upload")
        #expect(model.phase == .signedIn)
    }
}

extension AppModel {
    fileprivate func keepJob(_ id: String) {
        pendingPhotoCommits.enqueue(.group(.synthetic(id)), title: "Synthetic", id: id)
    }
}

extension PhotoImportCommitPayload {
    fileprivate static func synthetic(_ id: String) -> Self {
        PhotoImportCommitPayload(
            id: id, deviceID: nil,
            items: [
                PhotoImportCommitItem(
                    clientID: "c1",
                    staged: PhotoStagedImage(imageID: ImageCode("IMG-1"), reusedExisting: false),
                    routeID: "product-self", sourceEntity: .product, sourceID: "PRD-0001",
                    destination: .existing(candidateID: "PRD-0001"), reuseExisting: false,
                    replaceConfirmed: false,
                    analysis: PhotoLocalAnalysis(
                        id: "c1", analyzedAt: Date(timeIntervalSince1970: 0), sha256: "sha-c1",
                        capturedAt: nil, contentType: "image/jpeg", width: 32, height: 24,
                        classifications: [], recognizedText: [],
                        featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
                        provenance: PhotoAnalysisProvenance(source: .files, filename: "c1.jpg")))
            ], drafts: [])
    }
}

/// One synthetic Cubby: it signs anyone in, names them, and refuses tokens it has expired.
private nonisolated final class StubServer: Sendable {
    let url: URL
    let store = InMemorySessionTokenStore()
    private struct State {
        var issued: [String: String] = [:]
        var counts: [String: Int] = [:]
        var refused: Set<String> = []
        var signOuts: [String] = []
        var holds: [String: Latch] = [:]
    }
    private let state = Mutex(State())

    init() {
        let host = "\(UUID().uuidString.lowercased()).invalid"
        url = URL(string: "https://\(host)")!
        StubProtocol.servers.withLock { $0[host] = self }
    }

    var signOuts: [String] { state.withLock { $0.signOuts } }

    @MainActor func model() -> AppModel {
        AppModel.preview(signedIn: false, baseURL: url, store: store, protocolClass: StubProtocol.self)
    }

    func issue(_ account: String) -> String {
        state.withLock {
            $0.counts[account, default: 0] += 1
            let token = "token-\(account)-\($0.counts[account]!)"
            $0.issued[token] = account
            return token
        }
    }

    /// Holds the next answer to a path ending in `name` for `token` until the latch opens.
    func hold(_ name: String, token: String) -> Latch {
        let latch = Latch()
        state.withLock { $0.holds["\(name)|\(token)"] = latch }
        return latch
    }

    /// Refuses the model's current token and has it find out from an ordinary request.
    @MainActor func expire(_ model: AppModel) async {
        guard case .bearer(let token) = await model.credentials.current() else {
            Issue.record("Nothing to expire")
            return
        }
        state.withLock { _ = $0.refused.insert(token) }
        _ = try? await model.client.duplicateProductIDs()
        await observe { model.phase == .signedOut }
    }

    /// Leaves an unreadable run behind, which recovery lists for whoever owns it.
    @MainActor func keepImportRun(_ model: AppModel) throws -> String {
        let id = model.makePhotoImportFlow().liveActivityBatchID
        try Data("{}".utf8).write(to: photoDirectory.appendingPathComponent("\(id).json"))
        return id
    }

    private var photoDirectory: URL {
        URL.applicationSupportDirectory.appendingPathComponent("Cubby/photo-imports", isDirectory: true)
            .appendingPathComponent(Data(url.absoluteString.utf8).sha256Hex, isDirectory: true)
    }

    func cleanUp() {
        try? FileManager.default.removeItem(at: photoDirectory)
        try? FileManager.default.removeItem(
            at: .applicationSupportDirectory.appendingPathComponent(
                "Cubby/ImageProcessing/\(url.host()!.replacingOccurrences(of: ".", with: "_"))"))
        for key in UserDefaults.standard.dictionaryRepresentation().keys
        where key.contains(url.host()!) || key.hasPrefix("cubby.photo-import-owners.")
            || key == "cubby.baseURL"
        {
            UserDefaults.standard.removeObject(forKey: key)
        }
    }

    func answer(_ request: URLRequest) async -> (status: Int, headers: [String: String], body: Data) {
        let path = request.url!.path
        let name = request.url!.lastPathComponent
        if path == "/api/auth/sign-in/email" {
            let body = request.httpBody ?? request.httpBodyStream.map(Self.read) ?? Data()
            let email = (try? JSONDecoder().decode(JSONValue.self, from: body))?["email"]?.stringValue
            return (200, ["set-auth-token": issue(email ?? "nobody")], Data("{}".utf8))
        }
        let token = request.value(forHTTPHeaderField: "Authorization")?
            .replacingOccurrences(of: "Bearer ", with: "")
        if let token, let latch = state.withLock({ $0.holds.removeValue(forKey: "\(name)|\(token)") }) {
            await latch.pass()
        }
        let account = state.withLock { state -> String? in
            guard let token, !state.refused.contains(token) else { return nil }
            if name == "sign-out" { state.signOuts.append(token) }
            return state.issued[token]
        }
        switch (name, account) {
        case ("get-session", let account?):
            return (200, [:], Data(#"{"session":{},"user":{"id":"\#(account)"}}"#.utf8))
        case ("get-session", nil): return (200, [:], Data("null".utf8))
        case ("sign-out", _): return (200, [:], Data("{}".utf8))
        case (_, nil): return (401, [:], Data("{}".utf8))
        default: return (500, [:], Data("{}".utf8))
        }
    }

    private static func read(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while case let count = stream.read(&buffer, maxLength: buffer.count), count > 0 {
            data.append(contentsOf: buffer.prefix(count))
        }
        return data
    }
}

private nonisolated final class StubProtocol: URLProtocol, @unchecked Sendable {
    static let servers = Mutex<[String: StubServer]>([:])

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let server = Self.servers.withLock({ $0[request.url?.host() ?? ""] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        // URLProtocol is not Sendable; its client is only messaged once the answer is ready.
        nonisolated(unsafe) let stub = self
        let request = request
        Task.detached {
            let answer = await server.answer(request)
            let response = HTTPURLResponse(
                url: request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1",
                headerFields: answer.headers.merging(["Content-Type": "application/json"]) { $1 })!
            stub.client?.urlProtocol(stub, didReceive: response, cacheStoragePolicy: .notAllowed)
            stub.client?.urlProtocol(stub, didLoad: answer.body)
            stub.client?.urlProtocolDidFinishLoading(stub)
        }
    }
    override func stopLoading() {}
}

/// Parks callers until opened, and says when the first one is there.
private nonisolated final class Latch: Sendable {
    private let reached = AsyncStream<Void>.makeStream()
    private let opened = AsyncStream<Void>.makeStream()

    func pass() async {
        reached.continuation.finish()
        for await _ in opened.stream {}
    }
    func arrived() async { for await _ in reached.stream {} }
    func open() { opened.continuation.finish() }
}

/// Suspends until observed state satisfies `condition`.
@MainActor
private func observe(until condition: @escaping @MainActor @Sendable () -> Bool) async {
    while !Task.isCancelled {
        let (changed, change) = AsyncStream<Void>.makeStream()
        if withObservationTracking(condition, onChange: { change.finish() }) { return }
        for await _ in changed {}
    }
}
