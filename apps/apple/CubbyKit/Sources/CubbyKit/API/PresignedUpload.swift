import Foundation

/// The one request in the app that does not go through `NativeHTTPTransport`: a PUT to a
/// presigned R2 URL. The signature covers exactly the content type and length, so this sends only
/// `Content-Type` — an `Authorization` header or a cookie would break the signature, and the bytes
/// must be exactly the size that was presigned.
public enum PresignedUpload {
    public typealias Put = @Sendable (_ data: Data, _ url: URL, _ contentType: String) async throws -> Void
    public typealias FilePut =
        @Sendable (_ fileURL: URL, _ url: URL, _ contentType: String) async throws -> Void

    public struct FileTransfer: Sendable {
        public let id: String
        public let imageID: ImageCode
        public let url: URL
        public let file: PhotoFile

        public init(id: String, imageID: ImageCode, url: URL, file: PhotoFile) {
            self.id = id
            self.imageID = imageID
            self.url = url
            self.file = file
        }
    }

    public struct FileTransferResult: Sendable {
        public let id: String
        public let imageID: ImageCode
        public let outcome: Result<Void, any Error>

        public init(id: String, imageID: ImageCode, outcome: Result<Void, any Error>) {
            self.id = id
            self.imageID = imageID
            self.outcome = outcome
        }
    }

    public static func makeRequest(url: URL, contentType: String) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        return request
    }

    public static func validate(response: URLResponse?, body: Data) throws {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw CubbyAPIError.decode(status: status, operationID: "presigned.put", body: body)
        }
    }

    /// True when an AWS/R2 SigV4 presigned URL's `X-Amz-Date` + `X-Amz-Expires` window has elapsed.
    public static func isExpired(_ url: URL, now: Date = .now) -> Bool {
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard let dateText = query.first(where: { $0.name == "X-Amz-Date" })?.value,
            let secondsText = query.first(where: { $0.name == "X-Amz-Expires" })?.value,
            let seconds = TimeInterval(secondsText), seconds >= 0
        else { return false }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
        guard let signedAt = formatter.date(from: dateText) else { return false }
        return signedAt.addingTimeInterval(seconds) <= now
    }

    public static func put(
        _ data: Data,
        to url: URL,
        contentType: String,
        session: URLSession = .cubbyShared
    ) async throws {
        let (body, response) = try await session.upload(
            for: makeRequest(url: url, contentType: contentType), from: data)
        try validate(response: response, body: body)
    }

    public static func putFile(
        _ fileURL: URL,
        to url: URL,
        contentType: String,
        session: URLSession = .cubbyShared
    ) async throws {
        let (body, response) = try await session.upload(
            for: makeRequest(url: url, contentType: contentType), fromFile: fileURL)
        try validate(response: response, body: body)
    }

    /// Runs a bounded-concurrency batch of file PUTs while retaining each transfer's `PhotoFile`
    /// lease across the async upload. Returns results in the input array's order.
    public static func putFiles(
        _ transfers: [FileTransfer],
        maxConcurrency: Int,
        put: @escaping FilePut,
        beforeUpload: (@Sendable (FileTransfer) async throws -> Void)? = nil,
        onResult: (@Sendable (FileTransferResult) async -> Void)? = nil
    ) async -> [FileTransferResult] {
        guard !transfers.isEmpty else { return [] }
        let limit = max(1, maxConcurrency)
        return await withTaskGroup(
            of: (Int, FileTransferResult).self,
            returning: [FileTransferResult].self
        ) { group in
            var next = 0
            var results: [Int: FileTransferResult] = [:]

            func enqueue() {
                guard next < transfers.count else { return }
                let index = next
                let transfer = transfers[index]
                next += 1
                group.addTask {
                    do {
                        try Task.checkCancellation()
                        try await beforeUpload?(transfer)
                        defer { withExtendedLifetime(transfer.file) {} }
                        try await put(transfer.file.url, transfer.url, transfer.file.contentType)
                        return (
                            index,
                            FileTransferResult(
                                id: transfer.id, imageID: transfer.imageID, outcome: .success(()))
                        )
                    } catch {
                        return (
                            index,
                            FileTransferResult(
                                id: transfer.id, imageID: transfer.imageID, outcome: .failure(error))
                        )
                    }
                }
            }

            for _ in 0..<min(limit, transfers.count) { enqueue() }
            for await (index, result) in group {
                results[index] = result
                await onResult?(result)
                if !Task.isCancelled { enqueue() }
            }
            return results.keys.sorted().compactMap { results[$0] }
        }
    }
}
