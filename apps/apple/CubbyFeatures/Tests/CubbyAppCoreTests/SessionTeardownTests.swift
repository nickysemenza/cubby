import CubbyKit
import CubbyTestSupport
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
    @TaskLocal private static var gateHealthStop = false

    @Test func sessionWritesStayInTheModelsDefaultsSuite() async throws {
        let server = try StubServer()
        defer { server.cleanUp() }
        let other = try StubServer()
        defer { other.cleanUp() }
        let pending = "cubby.photoMatchingPending"
        let baseURL = "cubby.baseURL"
        other.defaults.set(false, forKey: server.photoImportOwnersKey)
        other.defaults.set(server.url.absoluteString, forKey: baseURL)
        other.defaults.set(true, forKey: pending)

        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        #expect(server.defaults.bool(forKey: server.photoImportOwnersKey))
        server.defaults.set(true, forKey: pending)
        await model.signOut()
        #expect(server.defaults.object(forKey: pending) as? Bool == false)
        model.baseURL = other.url
        await model.restoreSession()
        #expect(server.defaults.string(forKey: baseURL) == other.url.absoluteString)

        #expect(other.defaults.bool(forKey: server.photoImportOwnersKey) == false)
        #expect(other.defaults.string(forKey: baseURL) == server.url.absoluteString)
        #expect(other.defaults.bool(forKey: pending))
    }

    @Test func aLate401AfterANewSignInLeavesTheNewLoginAlone() async throws {
        let server = try StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        #expect(model.credential == .bearer("token-a-1"))

        let held = server.hold("location.makeTree", token: "token-a-1")
        defer { held.open() }
        let client = model.client
        let late = Task { try await client.locationTree() }
        await held.arrivals()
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
        #expect(model.photoCommits.queue.job("job-1") != nil)
        #expect(server.signOuts == [])
    }

    @Test func thePersonWhoseSessionExpiredGetsTheirUnsentWorkBack() async throws {
        let server = try StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        model.keepJob("job-1")
        let run = try server.keepImportRun(model)
        let draft = "cubby.photo-pass.v1.\(model.workOwner.draftNamespace).house"
        server.defaults.set(Data("synthetic".utf8), forKey: draft)
        let savesLate = model.sessionDraftNamespace

        await server.expire(model)
        #expect(model.activeError?.diagnostic.context == AppModel.expiredContext)
        #expect(model.photoImportFlows.isEmpty)
        #expect(savesLate() == nil)
        #expect(server.signOuts == [])

        await model.signIn(email: "a", password: "synthetic")
        #expect(model.credential == .bearer("token-a-2"))
        #expect(model.photoCommits.queue.job("job-1")?.phase == .interrupted)
        #expect(model.photoImportFlows.map(\.liveActivityBatchID) == [run])
        #expect(draft == "cubby.photo-pass.v1.\(model.workOwner.draftNamespace).house")
        #expect(server.defaults.data(forKey: draft) != nil)
        #expect(savesLate() == nil)
    }

    @Test func anotherPersonNeverSeesOrSendsThem() async throws {
        let server = try StubServer()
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
        #expect(model.photoCommits.queue.jobs.isEmpty)
        model.continuePhotoImports()
        #expect(model.photoImportFlows.isEmpty)

        await server.expire(model)
        await model.signIn(email: "a", password: "synthetic")
        #expect(model.photoCommits.queue.job("job-1")?.phase == .interrupted)
        #expect(model.photoImportFlows.map(\.liveActivityBatchID) == [run])
    }

    @Test func aServerChangeDuringTeardownOpensOnlyTheNewServer() async throws {
        let old = try StubServer()
        defer { old.cleanUp() }
        let new = try StubServer()
        defer { new.cleanUp() }
        // The model's expiration observer inherits the gate scope when it starts.
        let model = Self.$gateHealthStop.withValue(true) { old.model() }
        await model.signIn(email: "a", password: "synthetic")
        model.keepJob("job-1")
        let owner = model.workOwner
        try old.store.save(.bearer(new.issue("b")), for: CubbyBaseURL.host(of: new.url))

        let stopping = Gate()
        let previousStopHealth = AppHooks.stopHealth
        AppHooks.stopHealth = {
            if Self.gateHealthStop {
                await stopping.hold()
            } else {
                await previousStopHealth()
            }
        }
        defer {
            AppHooks.stopHealth = previousStopHealth
            stopping.open()
        }
        await old.expire(model)
        await stopping.arrivals()
        model.baseURL = new.url
        stopping.open()
        await observe { model.accountID != nil && model.phase == .signedIn }
        if Task.isCancelled {
            // A cancelled observation may return while the released teardown is still finishing.
            await model.restoreSession()
        }

        #expect(model.credential == .bearer("token-b-1"))
        #expect(model.photoCommits.queue.jobs.isEmpty)
        #expect(try old.store.load(for: CubbyBaseURL.host(of: new.url)) == .bearer("token-b-1"))
        #expect(old.signOuts == [] && new.signOuts == [])
        #expect(model.photoCommitStore(owner: owner).loadAll().map(\.id) == ["job-1"])
    }

    @Test func aServerChangeDuringSignOutRecoversTheNewServersWork() async throws {
        let old = try StubServer()
        defer { old.cleanUp() }
        let new = try StubServer()
        defer { new.cleanUp() }
        let model = old.model()
        await model.signIn(email: "a", password: "synthetic")
        let login = CubbyAuthState(credential: .bearer(new.issue("b")), accountID: "b")
        try old.store.saveState(login, for: CubbyBaseURL.host(of: new.url))
        let owner = WorkOwner(server: new.url, accountID: "b")
        let queue = PendingPhotoCommitQueue(
            store: model.photoCommitStore(owner: owner), undoWindow: .seconds(600)
        ) { _, _, _ in throw URLError(.cancelled) }
        try queue.enqueuePersisted(.group(.synthetic("job-b")), title: "Synthetic", id: "job-b")
        queue.suspend()
        await queue.waitUntilStopped()
        let run = try new.seedImportRun(for: owner)
        let oldClient = model.client

        let held = old.hold("sign-out", token: "token-a-1")
        let signOut = Task { await model.signOut() }
        await held.arrivals()
        guard held.arrived == 1 else {
            held.open()
            signOut.cancel()
            await signOut.value
            Issue.record("The old server did not receive sign-out")
            return
        }
        model.baseURL = new.url
        await observe { model.accountID == "b" && model.phase == .signedIn }
        #expect(old.signOuts.isEmpty)
        #expect(model.photoCommits.queue.job("job-b")?.phase == .interrupted)
        #expect(model.photoImportFlows.map(\.liveActivityBatchID) == [run])
        old.refuse("token-a-1")
        let refusal = await #expect(throws: CubbyAPIError.self) { try await oldClient.duplicateProductIDs() }
        #expect(refusal?.isUnauthorized == true)
        held.open()
        await signOut.value

        #expect(model.phase == .signedIn)
        #expect(model.credential == .bearer("token-b-1"))
        #expect(model.activeError?.diagnostic.context != AppModel.expiredContext)
        #expect(model.photoCommits.queue.job("job-b")?.phase == .interrupted)
        #expect(model.photoImportFlows.map(\.liveActivityBatchID) == [run])
        #expect(try old.store.load(for: CubbyBaseURL.host(of: new.url)) == .bearer("token-b-1"))
        #expect(try old.store.load(for: CubbyBaseURL.host(of: old.url)) == nil)
        #expect(old.signOuts == ["token-a-1"] && new.signOuts == [])
    }

    @Test func signingOutRevokesThisLoginAndDeletesItsUnsentPhotos() async throws {
        let server = try StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        model.keepJob("job-1")
        let owner = model.workOwner
        let draft = "cubby.photo-pass.v1.\(owner.draftNamespace).house"
        server.defaults.set(Data("synthetic".utf8), forKey: draft)

        await model.signOut()
        #expect(model.phase == .signedOut)
        #expect(model.credential == nil && model.accountID == nil)
        #expect(model.activeError == nil)
        #expect(server.signOuts == ["token-a-1"])
        #expect(try server.store.load(for: CubbyBaseURL.host(of: server.url)) == nil)
        #expect(model.photoCommitStore(owner: owner).loadAll().isEmpty)
        #expect(server.defaults.data(forKey: draft) == nil)

        await model.signIn(email: "a", password: "synthetic")
        #expect(model.photoCommits.queue.jobs.isEmpty)
    }

    /// An install from before accounts were recorded: its journals sit under the session token.
    @Test func workKeptUnderTheCredentialMovesToTheAccountOnceNamed() async throws {
        let server = try StubServer()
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
        defer { naming.open() }
        await model.restoreSession()
        #expect(model.phase == .signedIn && model.accountID == nil)
        #expect(model.photoCommits.queue.job("job-1")?.phase == .interrupted)
        naming.open()
        await observe { model.accountID != nil }

        #expect(model.photoCommits.queue.job("job-1")?.phase == .interrupted)
        #expect(model.photoCommitStore(owner: earlier).loadAll().isEmpty)
        #expect(model.photoCommitStore(owner: model.workOwner).loadAll().map(\.id) == ["job-1"])
    }

    @Test func anUploadLinks401IsShownWithoutEndingTheSession() async throws {
        let server = try StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        model.handle(CubbyAPIError(status: 401, operationID: "upload", detail: nil), context: "test.upload")
        await observe { model.activeError != nil }
        #expect(model.activeError?.diagnostic.context == "test.upload")
        #expect(model.phase == .signedIn)
    }

    @Test func credentialScopedCatalogIsDeletedOnAccountTransitionAndSignOutLeavesNoCatalogFiles()
        async throws
    {
        let server = try StubServer()
        defer { server.cleanUp() }
        let token = server.issue("a")
        try server.store.save(.bearer(token), for: CubbyBaseURL.host(of: server.url))
        let model = server.model()

        let naming = server.hold("get-session", token: token)
        defer { naming.open() }
        await model.restoreSession()
        #expect(model.phase == .signedIn && model.accountID == nil)

        await observe { model.localCatalogStore != nil }
        await model.waitForLocalCatalogSync()
        let credStore = try #require(model.localCatalogStore)
        #expect(credStore.isReady)
        #expect(credStore.scope.isCredentialScoped)
        let credURL = try #require(credStore.fileURL)
        defer { LocalCatalogStore.removeDatabaseFiles(at: credURL) }
        #expect(FileManager.default.fileExists(atPath: credURL.path(percentEncoded: false)))

        naming.open()
        await observe {
            model.accountID == "a"
                && model.localCatalogStore?.scope.memberKey == "account:a"
        }
        await model.waitForLocalCatalogSync()
        let accountStore = try #require(model.localCatalogStore)
        #expect(accountStore.isReady)
        #expect(!accountStore.scope.isCredentialScoped)
        let accountURL = try #require(accountStore.fileURL)
        defer { LocalCatalogStore.removeDatabaseFiles(at: accountURL) }

        // Superseded credential-scoped SQLite file and WAL/SHM sidecars must be removed.
        for suffix in ["", "-wal", "-shm", "-journal"] {
            #expect(!FileManager.default.fileExists(atPath: credURL.path(percentEncoded: false) + suffix))
        }
        #expect(FileManager.default.fileExists(atPath: accountURL.path(percentEncoded: false)))

        // Explicit sign-out must leave zero catalog DB files behind.
        await model.signOut()
        for url in [credURL, accountURL] {
            for suffix in ["", "-wal", "-shm", "-journal"] {
                #expect(!FileManager.default.fileExists(atPath: url.path(percentEncoded: false) + suffix))
            }
        }
    }

    @Test func searchOnlyDoorbellFrameWakesLocalCatalogSyncWithoutEntityKeys() async throws {
        let server = try StubServer()
        defer { server.cleanUp() }
        let model = server.model()
        await model.signIn(email: "a", password: "synthetic")
        await observe { model.localCatalogStore != nil }
        await model.waitForLocalCatalogSync()
        #expect(model.localCatalogStore?.isReady == true)
        let storeURL = model.localCatalogStore?.fileURL
        defer {
            if let storeURL { LocalCatalogStore.removeDatabaseFiles(at: storeURL) }
        }

        let beforeDeltaCalls = server.catalogDeltaCalls
        let beforeMutation = model.entityMutationRevision

        var cursor = HouseholdImageCursor()
        _ = cursor.receiveHousehold(
            try HouseholdFrame(
                .string(#"{"type":"greeting","topic":"household.changed","revision":"r1"}"#)))
        let changes = cursor.receiveHousehold(
            try HouseholdFrame(
                .string(
                    #"{"type":"ring","topic":"household.changed","revision":"r2","previous":"r1","changes":{"search":null}}"#
                )))
        let entityChanges = try #require(changes.entities)
        #expect(entityChanges.affectedKeys.isEmpty)
        #expect(entityChanges.catalogSearchChanged)

        model.recordRemoteEntityChanges(entityChanges)
        await server.catalogDeltaGate.arrivals(beforeDeltaCalls + 1)
        await model.waitForLocalCatalogSync()

        #expect(server.catalogDeltaCalls > beforeDeltaCalls)
        #expect(model.entityMutationRevision == beforeMutation)
        await model.signOut()
    }

    @Test func serverSwitchPreservesBackgroundNotificationPreferenceWhileSignOutClearsIt()
        async throws
    {
        let first = try StubServer()
        defer { first.cleanUp() }
        let second = try StubServer()
        defer { second.cleanUp() }

        let previousEnabled = NotificationPreferences.shared.backgroundResultsEnabled
        defer { NotificationPreferences.shared.backgroundResultsEnabled = previousEnabled }

        let model = first.model()
        await model.signIn(email: "a", password: "synthetic")
        NotificationPreferences.shared.backgroundResultsEnabled = true

        // Switching servers must not wipe the member's background-results preference.
        model.baseURL = second.url
        await model.restoreSession()
        await model.finishCleanup()
        #expect(NotificationPreferences.shared.backgroundResultsEnabled)

        // Explicit sign-out still clears the preference.
        await model.signIn(email: "a", password: "synthetic")
        NotificationPreferences.shared.backgroundResultsEnabled = true
        await model.signOut()
        #expect(!NotificationPreferences.shared.backgroundResultsEnabled)
    }

    @Test func analysisPreferencesReadFromTheModelsDefaultsSuite() throws {
        let first = try StubServer()
        defer { first.cleanUp() }
        let second = try StubServer()
        defer { second.cleanUp() }

        first.defaults.set(PhotoAnalysisWindow.all.rawValue, forKey: "photoAnalysisWindow")
        first.defaults.set(true, forKey: "photoAnalysisPaused")
        second.defaults.set(PhotoAnalysisWindow.last12Months.rawValue, forKey: "photoAnalysisWindow")
        second.defaults.set(false, forKey: "photoAnalysisPaused")

        let firstModel = first.model()
        let secondModel = second.model()

        #expect(firstModel.persistedAnalysisWindow == .all)
        #expect(firstModel.persistedAnalysisPaused)
        #expect(secondModel.persistedAnalysisWindow == .last12Months)
        #expect(!secondModel.persistedAnalysisPaused)
    }
}

extension AppModel {
    fileprivate func keepJob(_ id: String) {
        photoCommits.queue.enqueue(.group(.synthetic(id)), title: "Synthetic", id: id)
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
    let catalogDeltaGate = Gate()
    private struct State {
        var issued: [String: String] = [:]
        var counts: [String: Int] = [:]
        var refused: Set<String> = []
        var signOuts: [String] = []
        var holds: [String: Gate] = [:]
        var catalogDeltaCalls = 0
    }
    private let state = Mutex(State())
    private static let all = Mutex<[String: StubServer]>([:])
    private typealias Stub = StubURLProtocol<SessionTeardownTests>
    private let suiteName: String
    @MainActor let defaults: UserDefaults

    @MainActor init() throws {
        let host = "\(UUID().uuidString.lowercased()).invalid"
        url = URL(string: "https://\(host)")!
        let suiteName = "SessionTeardownTests.\(host)"
        self.suiteName = suiteName
        defaults = try #require(UserDefaults(suiteName: suiteName))
        Self.all.withLock { $0[host] = self }
        Stub.answer { request in
            guard let server = Self.all.withLock({ $0[request.url?.host() ?? ""] }) else {
                throw URLError(.cannotFindHost)
            }
            return await server.answer(request)
        }
    }

    var signOuts: [String] { state.withLock { $0.signOuts } }
    var catalogDeltaCalls: Int { state.withLock { $0.catalogDeltaCalls } }

    @MainActor func model() -> AppModel {
        AppModel.preview(
            signedIn: false, baseURL: url, store: store, protocolClass: Stub.self, defaults: defaults)
    }

    func issue(_ account: String) -> String {
        state.withLock {
            $0.counts[account, default: 0] += 1
            let token = "token-\(account)-\($0.counts[account]!)"
            $0.issued[token] = account
            return token
        }
    }

    /// Holds the next answer to a path ending in `name` for `token` until the gate opens.
    func hold(_ name: String, token: String) -> Gate {
        let gate = Gate()
        state.withLock { $0.holds["\(name)|\(token)"] = gate }
        return gate
    }

    /// Refuses the model's current token and has it find out from an ordinary request.
    @MainActor func expire(_ model: AppModel) async {
        guard case .bearer(let token) = await model.credentials.current() else {
            Issue.record("Nothing to expire")
            return
        }
        refuse(token)
        do {
            _ = try await model.client.duplicateProductIDs()
            Issue.record("Expected an unauthorized response")
            return
        } catch let error as CubbyAPIError where error.status == 401 {
            await observe { model.phase == .signedOut }
        } catch {
            Issue.record("Expected HTTP 401, got \(error)")
        }
    }

    func refuse(_ token: String) {
        state.withLock { _ = $0.refused.insert(token) }
    }

    /// Leaves an unreadable run behind, which recovery lists for whoever owns it.
    @MainActor func keepImportRun(_ model: AppModel) throws -> String {
        let id = try model.makePhotoImportFlow().liveActivityBatchID
        try writeImportCheckpoint(id: id)
        return id
    }

    @MainActor func seedImportRun(for owner: WorkOwner) throws -> String {
        let id = UUID().uuidString
        try PhotoImportOwners(directory: photoDirectory).record(owner.photoKey, for: id)
        try writeImportCheckpoint(id: id)
        return id
    }

    private func writeImportCheckpoint(id: String) throws {
        try Data("{}".utf8).write(to: photoDirectory.appendingPathComponent("\(id).json"))
    }

    private var serverDigest: String { Data(url.absoluteString.utf8).sha256Hex }
    var photoImportOwnersKey: String { "cubby.photo-import-owners.v1.\(serverDigest)" }

    private var photoDirectory: URL {
        URL.applicationSupportDirectory.appendingPathComponent("Cubby/photo-imports", isDirectory: true)
            .appendingPathComponent(serverDigest, isDirectory: true)
    }

    @MainActor func cleanUp() {
        Self.all.withLock { _ = $0.removeValue(forKey: url.host()!) }
        try? FileManager.default.removeItem(at: photoDirectory)
        try? FileManager.default.removeItem(
            at: .applicationSupportDirectory.appendingPathComponent(
                "Cubby/ImageProcessing/\(url.host()!.replacingOccurrences(of: ".", with: "_"))"))
        defaults.removePersistentDomain(forName: suiteName)
    }

    func answer(_ request: URLRequest) async -> StubResponse {
        let path = request.url!.path
        let name = request.url!.lastPathComponent
        if path == "/api/auth/sign-in/email" {
            let body = (try? StubNetworking.requestBody(request)) ?? Data()
            let email = (try? JSONDecoder().decode(JSONValue.self, from: body))?["email"]?.stringValue
            return StubResponse(200, Data("{}".utf8), headers: ["set-auth-token": issue(email ?? "nobody")])
        }
        let token = request.value(forHTTPHeaderField: "Authorization")?
            .replacingOccurrences(of: "Bearer ", with: "")
        if let token, let gate = state.withLock({ $0.holds.removeValue(forKey: "\(name)|\(token)") }) {
            await gate.hold()
        }
        let account = state.withLock { state -> String? in
            guard let token else { return nil }
            if name == "sign-out" { state.signOuts.append(token) }
            guard !state.refused.contains(token) else { return nil }
            return state.issued[token]
        }
        switch (name, account) {
        case ("get-session", let account?):
            return StubResponse(200, Data(#"{"session":{},"user":{"id":"\#(account)"}}"#.utf8))
        case ("get-session", nil): return StubResponse(200, Data("null".utf8))
        case ("sign-out", _): return StubResponse(200, Data("{}".utf8))
        case ("sync.catalogDelta", _?):
            let call = state.withLock { state -> Int in
                state.catalogDeltaCalls += 1
                return state.catalogDeltaCalls
            }
            catalogDeltaGate.signal()
            let payload: [String: Any] = [
                "resetRequired": false,
                "schemaVersion": 1,
                "serverRevision": String(call),
                "items": [
                    [
                        "op": "upsert",
                        "entityKind": "product",
                        "entityId": "u-stub-\(call)",
                        "id": "PRD-\(String(format: "%04d", call))",
                        "title": "Stub Item \(call)",
                        "subtitle": NSNull(),
                        "typeHint": NSNull(),
                        "aliases": [String](),
                        "keywords": [String](),
                        "notesPreview": "",
                        "emoji": NSNull(),
                        "coverImageKey": NSNull(),
                        "facts": [String](),
                        "revision": String(call),
                    ]
                ],
                "hasMore": false,
                "hasPendingCommits": false,
                "nextCursor": "stub-cur-\(call)",
            ]
            let data = try! JSONSerialization.data(withJSONObject: payload)
            return StubResponse.operation(request, (200, data))
        case (_, nil): return StubResponse(401, Data("{}".utf8))
        default: return StubResponse(500, Data("{}".utf8))
        }
    }
}
