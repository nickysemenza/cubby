import CubbyKitCore
import Foundation
import Synchronization

/// OS-owned file transfers continue while the iOS process is suspended. Each transfer is keyed by
/// its upload id (the presigned object path) plus the journal-owned file path, so reopening
/// attaches to the same transfer instead of duplicating it, and two waiters uploading the same
/// file to different staged images never consume each other's completion. Concurrent `put`s for
/// one key share one transfer (`PhotoTransferRegistry`): every waiter is resumed with its result.
/// Delegate state is mutex protected; URLSession calls delegates on its own queue.
public final class PhotoImportBackgroundUpload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    public static let shared = PhotoImportBackgroundUpload()
    public static let identifier = "com.cubby.photo-import.uploads"
    private struct State {
        var bodies: [Int: Data] = [:]
        var eventsFinished: (@Sendable () -> Void)?
        var finishedBeforeHandler = false
    }
    private let state = Mutex(State())
    private let transfers = PhotoTransferRegistry()
    private var session: URLSession!

    private override init() {
        super.init()
        #if os(iOS)
            let configuration = URLSessionConfiguration.background(withIdentifier: Self.identifier)
            configuration.sessionSendsLaunchEvents = true
            configuration.isDiscretionary = false
        #else
            let configuration = URLSessionConfiguration.default
        #endif
        configuration.allowsCellularAccess = false
        configuration.allowsExpensiveNetworkAccess = false
        configuration.allowsConstrainedNetworkAccess = false
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    public func handleEvents(completion: @escaping @Sendable () -> Void) {
        let finished = state.withLock { state in
            if state.finishedBeforeHandler {
                state.finishedBeforeHandler = false
                return true
            }
            state.eventsFinished = completion
            return false
        }
        if finished { completion() }
    }

    /// The stable identity of one transfer: the presigned URL's path (its object key, without the
    /// expiring signature query) plus the local file path.
    public static func transferKey(file: URL, uploadURL: URL) -> String {
        "\(uploadURL.path)|\(file.path)"
    }

    /// Waits for the transfer of `file` to `url`, starting it, or joining one already in flight for
    /// the same key. Cancelling one waiter only drops that waiter: a started OS transfer keeps
    /// running for the others (or for a later reattach); a transfer that has not started yet is
    /// abandoned once its last waiter leaves.
    public func put(
        file: URL, to url: URL, contentType: String, policy: PhotoImportConditions.Policy = .background
    ) async throws {
        try Task.checkCancellation()
        let key = Self.transferKey(file: file, uploadURL: url)
        let waiter = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                switch transfers.join(key: key, waiter: waiter, continuation: continuation) {
                case .finished(let result): continuation.resume(with: result)
                case .joined: break
                case .claimed(let transfer):
                    start(transfer, key: key, file: file, url: url, contentType: contentType, policy: policy)
                }
            }
        } onCancel: {
            self.transfers.leave(key: key, waiter: waiter)
        }
    }

    /// Finds the OS transfer a previous launch left running for `key`, or waits for `policy` and
    /// creates one, then attaches it so its completion reaches every waiter. Runs unstructured so
    /// the claiming waiter's cancellation cannot strand the others.
    private func start(
        _ transfer: UUID, key: String, file: URL, url: URL, contentType: String,
        policy: PhotoImportConditions.Policy
    ) {
        let setup = Task { [self] in
            var created: URLSessionTask?
            do {
                let existing = await session.allTasks.first {
                    $0.taskDescription == key && ($0.state == .running || $0.state == .suspended)
                }
                if existing == nil { try await PhotoImportConditions.shared.wait(policy: policy) }
                try Task.checkCancellation()
                let task =
                    existing
                    ?? session.uploadTask(
                        with: PresignedUpload.makeRequest(url: url, contentType: contentType), fromFile: file)
                if existing == nil { created = task }
                task.taskDescription = key
                switch transfers.attach(taskID: task.taskIdentifier, key: key, transfer: transfer) {
                case .resume: task.resume()
                case .resolved: created?.cancel()
                // Every waiter left before it started: a task this setup created never runs; one
                // the OS already owned keeps running and parks its result for a reattach.
                case .abandoned: created?.cancel()
                }
            } catch {
                created?.cancel()
                transfers.failSetup(key: key, transfer: transfer, error: error)
            }
        }
        transfers.setSetup(setup, key: key, transfer: transfer)
    }

    public func cancel(files: [URL]) async {
        let paths = Set(files.map(\.path))
        for task in await session.allTasks {
            guard let key = task.taskDescription, let path = Self.filePath(fromTransferKey: key),
                paths.contains(path)
            else { continue }
            task.cancel()
        }
        // Fail transfers still waiting to start, and drop completions nobody will wait for, so a
        // later transfer cannot consume them.
        transfers.cancel { key in Self.filePath(fromTransferKey: key).map { paths.contains($0) } ?? false }
    }

    /// The file path half of a transfer key (or a legacy bare file path description).
    static func filePath(fromTransferKey key: String) -> String? {
        guard let separator = key.firstIndex(of: "|") else { return key }
        return String(key[key.index(after: separator)...])
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        state.withLock { $0.bodies[dataTask.taskIdentifier, default: Data()].append(data) }
    }

    public func urlSession(
        _ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?
    ) {
        let body = state.withLock { $0.bodies.removeValue(forKey: task.taskIdentifier) ?? Data() }
        let result: Result<Void, any Error>
        if let error {
            result = .failure(error)
        } else {
            result = Result { try PresignedUpload.validate(response: task.response, body: body) }
        }
        transfers.complete(key: task.taskDescription, taskID: task.taskIdentifier, result: result)
    }

    public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let completion = state.withLock { state in
            defer { state.eventsFinished = nil }
            if state.eventsFinished == nil { state.finishedBeforeHandler = true }
            return state.eventsFinished
        }
        completion?()
    }
}

/// Waiters per transfer key, so concurrent `put`s for one key share a single OS transfer and are
/// all resumed by its completion. A transfer is identified by its key plus a per-claim id, and once
/// started by its `URLSessionTask.taskIdentifier`; completions and cancellations of any other task
/// (a superseded or explicitly cancelled one) never resolve it. Continuations are resumed outside
/// the lock.
final class PhotoTransferRegistry: Sendable {
    typealias Waiter = CheckedContinuation<Void, any Error>

    enum Join {
        /// A completion parked for this key (the app relaunched mid-transfer), or the caller was
        /// already cancelled: resume at once.
        case finished(Result<Void, any Error>)
        /// Waiting on a transfer someone else claimed.
        case joined
        /// The caller owns starting this transfer: `start` it, then `attach` its task.
        case claimed(UUID)
    }

    enum Attach {
        /// The task is attached: resume it.
        case resume
        /// A completion for this key arrived during setup; the waiters already got it.
        case resolved
        /// Every waiter left (or the key was cancelled) before the task started.
        case abandoned
    }

    private struct Transfer {
        let id: UUID
        var waiters: [UUID: Waiter]
        var taskID: Int?
        var setup: Task<Void, Never>?
    }

    private struct State {
        var transfers: [String: Transfer] = [:]
        /// Completions with no waiter, consumed by the next `put` for the same key.
        var completed: [String: Result<Void, any Error>] = [:]
    }

    private let state = Mutex(State())

    func join(key: String, waiter: UUID, continuation: Waiter) -> Join {
        state.withLock { state in
            if let completed = state.completed.removeValue(forKey: key) { return .finished(completed) }
            // Checked under the lock `leave` takes: a cancellation either finds this waiter
            // registered or is seen here, so no waiter outlives its task's cancellation.
            if Task.isCancelled { return .finished(.failure(CancellationError())) }
            if state.transfers[key] != nil {
                state.transfers[key]?.waiters[waiter] = continuation
                return .joined
            }
            let id = UUID()
            state.transfers[key] = Transfer(id: id, waiters: [waiter: continuation])
            return .claimed(id)
        }
    }

    /// Drops one waiter (resumed with `CancellationError`). A transfer not started yet is
    /// abandoned with its last waiter; a started one keeps running.
    func leave(key: String, waiter: UUID) {
        let (continuation, setup) = state.withLock { state -> (Waiter?, Task<Void, Never>?) in
            guard var transfer = state.transfers[key],
                let continuation = transfer.waiters.removeValue(forKey: waiter)
            else { return (nil, nil) }
            if transfer.waiters.isEmpty, transfer.taskID == nil {
                state.transfers[key] = nil
                return (continuation, transfer.setup)
            }
            state.transfers[key] = transfer
            return (continuation, nil)
        }
        setup?.cancel()
        continuation?.resume(throwing: CancellationError())
    }

    /// Records the setup task so abandoning the transfer cancels it. A transfer already
    /// abandoned or replaced cancels it at once.
    func setSetup(_ setup: Task<Void, Never>, key: String, transfer: UUID) {
        let current = state.withLock { state -> Bool in
            guard state.transfers[key]?.id == transfer else { return false }
            if state.transfers[key]?.taskID == nil { state.transfers[key]?.setup = setup }
            return true
        }
        if !current { setup.cancel() }
    }

    func attach(taskID: Int, key: String, transfer: UUID) -> Attach {
        let (outcome, waiters, result) = state.withLock {
            state -> (Attach, [Waiter], Result<Void, any Error>?) in
            guard var current = state.transfers[key], current.id == transfer else {
                return (.abandoned, [], nil)
            }
            if let completed = state.completed.removeValue(forKey: key) {
                state.transfers[key] = nil
                return (.resolved, Array(current.waiters.values), completed)
            }
            current.taskID = taskID
            current.setup = nil
            state.transfers[key] = current
            return (.resume, [], nil)
        }
        if let result { for waiter in waiters { waiter.resume(with: result) } }
        return outcome
    }

    /// Setup failed before a task started (conditions wait or cancellation): fail every waiter.
    func failSetup(key: String, transfer: UUID, error: any Error) {
        let waiters = state.withLock { state -> [Waiter] in
            guard let current = state.transfers[key], current.id == transfer, current.taskID == nil else {
                return []
            }
            state.transfers[key] = nil
            return Array(current.waiters.values)
        }
        for waiter in waiters { waiter.resume(throwing: error) }
    }

    /// A task finished. Its own transfer's waiters all get `result`; with none left the result is
    /// parked for a reattach. A task that is not the attached one (an OS transfer finishing during
    /// setup) parks its result unless it was cancelled — a cancelled transfer has nothing to hand on.
    func complete(key: String?, taskID: Int, result: Result<Void, any Error>) {
        guard let key else { return }
        let waiters = state.withLock { state -> [Waiter] in
            if let transfer = state.transfers[key], transfer.taskID == taskID {
                state.transfers[key] = nil
                if transfer.waiters.isEmpty { state.completed[key] = result }
                return Array(transfer.waiters.values)
            }
            if !Self.isCancellation(result) { state.completed[key] = result }
            return []
        }
        for waiter in waiters { waiter.resume(with: result) }
    }

    /// Fails transfers for matching keys that have not started (started ones fail through their
    /// task's cancellation) and drops their parked completions.
    func cancel(where matches: (String) -> Bool) {
        let (waiters, setups) = state.withLock { state -> ([Waiter], [Task<Void, Never>]) in
            state.completed = state.completed.filter { !matches($0.key) }
            var waiters: [Waiter] = []
            var setups: [Task<Void, Never>] = []
            for (key, transfer) in state.transfers where transfer.taskID == nil && matches(key) {
                state.transfers[key] = nil
                waiters += transfer.waiters.values
                if let setup = transfer.setup { setups.append(setup) }
            }
            return (waiters, setups)
        }
        for setup in setups { setup.cancel() }
        for waiter in waiters { waiter.resume(throwing: CancellationError()) }
    }

    /// Waiters on `key`'s in-flight transfer, for tests.
    func waiterCount(key: String) -> Int {
        state.withLock { $0.transfers[key]?.waiters.count ?? 0 }
    }

    private static func isCancellation(_ result: Result<Void, any Error>) -> Bool {
        guard case .failure(let error) = result else { return false }
        return error is CancellationError || (error as? URLError)?.code == .cancelled
    }
}
