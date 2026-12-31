import CubbyKitCore
import Foundation

/// The one request in the app that does not go through `NativeHTTPTransport`: a PUT to a
/// presigned R2 URL. The signature covers exactly the content type and length, so this sends only
/// `Content-Type` — an `Authorization` header or a cookie would break the signature, and the bytes
/// must be exactly the size that was presigned.
public enum PresignedUpload {
    public typealias Put = @Sendable (_ data: Data, _ url: URL, _ contentType: String) async throws -> Void
    /// Bytes of one file sent so far.
    public typealias SentBytes = @Sendable (Int64) -> Void
    public typealias FilePut =
        @Sendable (
            _ fileURL: URL, _ url: URL, _ contentType: String, _ onSent: SentBytes?
        ) async throws -> Void

    public struct FileTransfer: Sendable {
        public let id: String
        public let imageID: ImageCode
        public let url: URL
        public let file: PhotoFile
    }

    public struct FileTransferResult: Sendable {
        public let id: String
        public let imageID: ImageCode
        public let outcome: Result<Void, any Error>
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

    /// True when a signed Worker upload grant's `exp` unix-epoch timestamp has elapsed.
    public static func isExpired(_ url: URL, now: Date = .now) -> Bool {
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard let expText = query.first(where: { $0.name == "exp" })?.value,
            let exp = TimeInterval(expText), exp > 0
        else { return false }
        return Date(timeIntervalSince1970: exp) <= now
    }

    public static func put(
        _ data: Data,
        to url: URL,
        contentType: String,
        session: URLSession = .cubbyShared
    ) async throws {
        let (body, response) = try await normalizingTransportCancellation {
            try await session.upload(
                for: makeRequest(url: url, contentType: contentType), from: data)
        }
        try validate(response: response, body: body)
    }

    public static func putFile(
        _ fileURL: URL,
        to url: URL,
        contentType: String,
        onSent: SentBytes? = nil,
        session: URLSession = .cubbyShared
    ) async throws {
        let (body, response) = try await normalizingTransportCancellation {
            try await session.upload(
                for: makeRequest(url: url, contentType: contentType), fromFile: fileURL,
                delegate: onSent.map(SentBytesDelegate.init))
        }
        try validate(response: response, body: body)
    }

    private final class SentBytesDelegate: NSObject, URLSessionTaskDelegate {
        private let onSent: SentBytes

        init(_ onSent: @escaping SentBytes) { self.onSent = onSent }

        func urlSession(
            _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
            totalBytesSent: Int64, totalBytesExpectedToSend: Int64
        ) {
            onSent(totalBytesSent)
        }
    }

    /// Runs a bounded-concurrency batch of file PUTs while retaining each transfer's `PhotoFile`
    /// lease across the async upload. Returns results in the input array's order.
    public static func putFiles(
        _ transfers: [FileTransfer],
        maxConcurrency: Int,
        put: @escaping FilePut,
        beforeUpload: (@Sendable (FileTransfer) async throws -> Void)? = nil,
        onSent: (@Sendable (FileTransfer, Int64) -> Void)? = nil,
        onResult: (@Sendable (FileTransferResult) async -> Void)? = nil
    ) async -> [FileTransferResult] {
        await transfers.concurrentMap(limit: maxConcurrency) {
            await onResult?($0)
        } _: { (transfer: FileTransfer) async -> FileTransferResult in
            let outcome: Result<Void, any Error>
            do {
                try Task.checkCancellation()
                try await beforeUpload?(transfer)
                defer { withExtendedLifetime(transfer.file) {} }
                var reportSent: SentBytes?
                if let onSent { reportSent = { onSent(transfer, $0) } }
                try await put(
                    transfer.file.url, transfer.url, transfer.file.contentType, reportSent)
                outcome = .success(())
            } catch {
                outcome = .failure(error)
            }
            return FileTransferResult(id: transfer.id, imageID: transfer.imageID, outcome: outcome)
        }
    }
}
