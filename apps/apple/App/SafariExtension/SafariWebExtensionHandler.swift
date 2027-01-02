import Foundation
import SafariServices

/// Use the app session without exposing its bearer token to JavaScript or trusting arbitrary Safari origins.
final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    private static let allowedMethods: Set<String> = ["GET", "POST", "DELETE"]
    private static let allowedHeaders: Set<String> = [
        "x-cubby-browser-instance",
        "x-cubby-browser-label",
        "x-cubby-browser-grant",
        "content-type",
        "if-none-match",
    ]
    // Match the largest capture endpoint (run screenshots).
    private static let maxBodyBytes = 6 * 1024 * 1024
    private static let noRedirectDelegate = NoRedirectSessionDelegate()

    private static let proxySession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        return URLSession(configuration: config, delegate: noRedirectDelegate, delegateQueue: nil)
    }()

    func beginRequest(with context: NSExtensionContext) {
        guard
            let item = context.inputItems.first as? NSExtensionItem,
            let userInfo = item.userInfo as? [String: Any],
            let message = userInfo[SFExtensionMessageKey] as? [String: Any],
            message["type"] as? String == "capture_fetch"
        else {
            Self.reply(["networkError": "Unsupported native message."], to: context)
            return
        }

        guard let requestSpec = Self.parseRequest(message) else {
            Self.reply(["networkError": "Invalid capture request."], to: context)
            return
        }

        guard let bearerToken = Self.loadBearerToken(for: requestSpec.hostKey) else {
            let unauthorizedBody =
                #"{"error":"unauthorized","message":"Sign in to the Cubby app to connect Safari."}"#
            Self.reply(["status": 401, "body": unauthorizedBody, "etag": ""], to: context)
            return
        }

        var urlRequest = requestSpec.request
        urlRequest.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        let contextBox = ExtensionContextBox(context)
        let task = Self.proxySession.dataTask(with: urlRequest) { data, response, error in
            if let error {
                // device-error-ok: the extension reads the transport text
                Self.reply(["networkError": error.localizedDescription], to: contextBox.context)
                return
            }
            guard let httpResponse = response as? HTTPURLResponse else {
                Self.reply(["networkError": "Invalid response from Cubby."], to: contextBox.context)
                return
            }
            if (300..<400).contains(httpResponse.statusCode), httpResponse.statusCode != 304 {
                Self.reply(["networkError": "Unexpected redirect from Cubby."], to: contextBox.context)
                return
            }
            let bodyText =
                if httpResponse.statusCode == 204 || httpResponse.statusCode == 304 {
                    ""
                } else {
                    data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                }
            Self.reply(
                [
                    "status": httpResponse.statusCode,
                    "body": bodyText,
                    "etag": httpResponse.value(forHTTPHeaderField: "ETag") ?? "",
                ],
                to: contextBox.context
            )
        }
        task.resume()
    }

    private static func parseRequest(_ message: [String: Any]) -> (request: URLRequest, hostKey: String)? {
        guard
            let originRaw = message["origin"] as? String,
            let pathRaw = message["path"] as? String,
            let methodRaw = message["method"] as? String
        else { return nil }

        let method = methodRaw.uppercased()
        guard allowedMethods.contains(method) else { return nil }

        guard
            let originURL = URL(string: originRaw),
            let scheme = originURL.scheme?.lowercased(),
            let host = originURL.host()?.lowercased(),
            !host.isEmpty,
            originURL.user == nil,
            originURL.password == nil,
            originURL.query == nil,
            originURL.fragment == nil,
            originURL.path.isEmpty || originURL.path == "/"
        else { return nil }

        let isLoopback = host == "localhost" || host == "127.0.0.1" || host == "::1"
        guard scheme == "https" || (scheme == "http" && isLoopback) else { return nil }

        let normalizedOrigin = originRaw.hasSuffix("/") ? String(originRaw.dropLast()) : originRaw
        guard isValidCapturePath(pathRaw) else { return nil }
        guard
            let url = URL(string: "\(normalizedOrigin)/api/capture/\(pathRaw)"),
            url.scheme?.lowercased() == scheme,
            url.host()?.lowercased() == host,
            url.port == originURL.port,
            url.query == nil,
            url.fragment == nil,
            url.standardized.path.hasPrefix("/api/capture/"),
            !url.standardized.pathComponents.contains("."),
            !url.standardized.pathComponents.contains("..")
        else { return nil }

        guard let hostKey = hostKey(of: originURL) else { return nil }

        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let timeoutMs = (message["timeoutMs"] as? NSNumber)?.doubleValue ?? 25_000
        request.timeoutInterval = min(max(timeoutMs, 5_000), 90_000) / 1_000
        if let rawHeaders = message["headers"] as? [String: Any] {
            for (rawKey, rawValue) in rawHeaders {
                let key = rawKey.lowercased()
                guard allowedHeaders.contains(key), let value = rawValue as? String else { continue }
                guard !value.contains("\r"), !value.contains("\n") else { return nil }
                request.setValue(value, forHTTPHeaderField: key)
            }
        }

        if let body = message["body"] as? String {
            guard body.utf8.count <= maxBodyBytes else { return nil }
            request.httpBody = Data(body.utf8)
        }
        return (request, hostKey)
    }

    private static func isValidCapturePath(_ path: String) -> Bool {
        let segments = path.split(separator: "/", omittingEmptySubsequences: false)
        guard !segments.isEmpty else { return false }
        return segments.allSatisfy { segment in
            guard segment.wholeMatch(of: /(?:[A-Za-z0-9._~\-]|%[0-9A-Fa-f]{2})+/) != nil,
                let decoded = String(segment).removingPercentEncoding
            else { return false }
            return !decoded.isEmpty && decoded != "." && decoded != ".."
                && !decoded.contains("/") && !decoded.contains("\\")
                && !decoded.contains("%") && !decoded.contains("\0")
        }
    }

    private static func hostKey(of url: URL) -> String? {
        guard let host = url.host(), !host.isEmpty else { return nil }
        let defaultPort: Int? =
            switch url.scheme?.lowercased() {
            case "https": 443
            case "http": 80
            default: nil
            }
        guard let port = url.port, port != defaultPort else { return host }
        return "\(host):\(port)"
    }

    private static func loadBearerToken(for host: String) -> String? {
        guard let service = Bundle.main.object(forInfoDictionaryKey: "CubbySessionService") as? String,
            let group = KeychainSessionTokenStore.sharedGroup
        else { return nil }
        let store = KeychainSessionTokenStore(service: service, group: group)
        guard case .bearer(let token) = try? store.load(for: host), !token.isEmpty else { return nil }
        return token
    }

    private static func reply(_ payload: [String: Any], to context: NSExtensionContext) {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: payload]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}

private final class ExtensionContextBox: @unchecked Sendable {
    let context: NSExtensionContext

    init(_ context: NSExtensionContext) {
        self.context = context
    }
}

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
