import CubbyKitCore
import Foundation
import Synchronization

/// OS-owned file transfers continue while the iOS process is suspended. Each transfer is keyed by
/// its upload id (the presigned object path) plus the journal-owned file path, so reopening
/// attaches to the same transfer instead of duplicating it, and two waiters uploading the same
/// file to different staged images never consume each other's completion.
/// Delegate state is mutex protected; URLSession calls delegates on its own queue.
public final class PhotoImportBackgroundUpload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    public static let shared = PhotoImportBackgroundUpload()
    public static let identifier = "com.cubby.photo-import.uploads"
    private struct State {
        var waiters: [Int: CheckedContinuation<Void, any Error>] = [:]
        var completed: [String: Result<Void, any Error>] = [:]
        var bodies: [Int: Data] = [:]
        var eventsFinished: (@Sendable () -> Void)?
        var finishedBeforeHandler = false
    }
    private let state = Mutex(State())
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

    public func put(
        file: URL, to url: URL, contentType: String, policy: PhotoImportConditions.Policy = .background
    ) async throws {
        try Task.checkCancellation()
        let key = Self.transferKey(file: file, uploadURL: url)
        if let completed = state.withLock({ $0.completed.removeValue(forKey: key) }) {
            return try completed.get()
        }
        let existing = await session.allTasks.first { $0.taskDescription == key }
        if let completed = state.withLock({ $0.completed.removeValue(forKey: key) }) {
            return try completed.get()
        }
        if existing == nil { try await PhotoImportConditions.shared.wait(policy: policy) }
        try Task.checkCancellation()
        let request = PresignedUpload.makeRequest(url: url, contentType: contentType)
        let task = existing ?? session.uploadTask(with: request, fromFile: file)
        task.taskDescription = key
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let completed = state.withLock { state -> Result<Void, any Error>? in
                    if let completed = state.completed.removeValue(forKey: key) { return completed }
                    state.waiters[task.taskIdentifier] = continuation
                    return nil
                }
                if let completed {
                    continuation.resume(with: completed)
                } else if Task.isCancelled {
                    task.cancel()
                } else {
                    task.resume()
                }
            }
        } onCancel: {
            let waiter = self.state.withLock { $0.waiters.removeValue(forKey: task.taskIdentifier) }
            waiter?.resume(throwing: CancellationError())
        }
    }

    public func cancel(files: [URL]) async {
        let paths = Set(files.map(\.path))
        for task in await session.allTasks {
            guard let key = task.taskDescription, let path = Self.filePath(fromTransferKey: key),
                paths.contains(path)
            else { continue }
            task.cancel()
        }
        // Drop completions nobody will wait for, so a later transfer cannot consume them.
        state.withLock { state in
            state.completed = state.completed.filter { key, _ in
                Self.filePath(fromTransferKey: key).map { !paths.contains($0) } ?? true
            }
        }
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
        let waiter = state.withLock { state -> CheckedContinuation<Void, any Error>? in
            if let waiter = state.waiters.removeValue(forKey: task.taskIdentifier) { return waiter }
            if let key = task.taskDescription { state.completed[key] = result }
            return nil
        }
        waiter?.resume(with: result)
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
