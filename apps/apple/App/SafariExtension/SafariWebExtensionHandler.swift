import Foundation
import SafariServices
import Security

/// Native messaging handler for the Cubby Capture Safari Web Extension.
///
/// Proxies `/api/capture/*` requests from the extension's JavaScript layer through
/// `URLSession` using the containing Cubby app's Better Auth bearer session token
/// stored in the shared Keychain access group (`CubbySharedKeychainGroup`).
///
/// Why native proxy instead of browser `fetch`:
/// 1. Safari MV3 `fetch(..., { credentials: "include" })` drops `SameSite=Lax`
///    cookies under default tracking prevention (WebKit bug 260676).
/// 2. Authenticating with the containing app's Keychain credential eliminates any
///    need for wildcard `safari-web-extension://<uuid>` CORS on the server.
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

        var urlRequest = URLRequest(url: requestSpec.url)
        urlRequest.httpMethod = requestSpec.method
        urlRequest.timeoutInterval = requestSpec.timeoutSeconds
        urlRequest.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        urlRequest.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        for (name, value) in requestSpec.headers {
            urlRequest.setValue(value, forHTTPHeaderField: name)
        }
        urlRequest.httpBody = requestSpec.body

        let contextBox = ExtensionContextBox(context)
        let task = Self.proxySession.dataTask(with: urlRequest) { data, response, error in
            if let error {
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

    // MARK: Request parsing & validation

    private struct CaptureFetchRequest {
        let url: URL
        let hostKey: String
        let method: String
        let headers: [String: String]
        let body: Data?
        let timeoutSeconds: TimeInterval
    }

    private static func parseRequest(_ message: [String: Any]) -> CaptureFetchRequest? {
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

        guard isValidCapturePath(pathRaw) else { return nil }
        guard
            let url = URL(string: "\(originRaw)/api/capture/\(pathRaw)"),
            url.scheme?.lowercased() == scheme,
            url.host()?.lowercased() == host,
            url.port == originURL.port,
            url.query == nil,
            url.fragment == nil,
            url.standardized.path.hasPrefix("/api/capture/")
        else { return nil }

        guard let hostKey = hostKey(of: originURL) else { return nil }

        var sanitizedHeaders: [String: String] = [:]
        if let rawHeaders = message["headers"] as? [String: Any] {
            for (rawKey, rawValue) in rawHeaders {
                let key = rawKey.lowercased()
                guard allowedHeaders.contains(key), let value = rawValue as? String else { continue }
                guard !value.contains("\r"), !value.contains("\n") else { return nil }
                sanitizedHeaders[key] = value
            }
        }

        var bodyData: Data?
        if let bodyString = message["body"] as? String {
            let encoded = Data(bodyString.utf8)
            guard encoded.count <= maxBodyBytes else { return nil }
            bodyData = encoded
        }

        let timeoutMs: Double =
            if let num = message["timeoutMs"] as? NSNumber {
                num.doubleValue
            } else {
                25_000
            }
        let clampedMs = min(max(timeoutMs, 5_000), 90_000)

        return CaptureFetchRequest(
            url: url,
            hostKey: hostKey,
            method: method,
            headers: sanitizedHeaders,
            body: bodyData,
            timeoutSeconds: clampedMs / 1_000
        )
    }

    private static func isValidCapturePath(_ path: String) -> Bool {
        guard !path.isEmpty, !path.hasPrefix("/"), !path.contains("?"), !path.contains("#") else {
            return false
        }
        guard !path.contains("\\"), !path.contains("\r"), !path.contains("\n") else {
            return false
        }
        let segments = path.split(separator: "/", omittingEmptySubsequences: false)
        guard !segments.isEmpty else { return false }
        for segment in segments {
            if segment.isEmpty || segment == "." || segment == ".." {
                return false
            }
        }
        return path.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 0x30 && v <= 0x39)
                || (v >= 0x41 && v <= 0x5A)
                || (v >= 0x61 && v <= 0x7A)
                || v == 0x2D || v == 0x2E || v == 0x2F || v == 0x5F || v == 0x7E || v == 0x25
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

    // MARK: Shared Keychain lookup

    private static var parentAppBundleIdentifier: String {
        let bundleID = Bundle.main.bundleIdentifier ?? "com.nickysemenza.cubby.SafariExtension"
        if bundleID.hasSuffix(".SafariExtension") {
            return String(bundleID.dropLast(".SafariExtension".count))
        }
        return bundleID
    }

    private static var sharedKeychainGroup: String? {
        guard
            let group = Bundle.main.object(forInfoDictionaryKey: "CubbySharedKeychainGroup") as? String,
            !group.isEmpty,
            !group.hasPrefix("$(")
        else { return nil }
        return group
    }

    private static func loadBearerToken(for host: String) -> String? {
        guard let accessGroup = sharedKeychainGroup else { return nil }
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "\(parentAppBundleIdentifier).session",
            kSecAttrAccount as String: host,
            kSecAttrAccessGroup as String: accessGroup,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        #if os(macOS)
            query[kSecUseDataProtectionKeychain as String] = true
        #endif

        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
            let data = result as? Data
        else {
            return nil
        }

        if let state = try? JSONDecoder().decode(StoredAuthState.self, from: data),
            case .bearer(let token) = state.credential,
            !token.isEmpty
        {
            return token
        }
        if let legacy = try? JSONDecoder().decode(StoredCredential.self, from: data),
            case .bearer(let token) = legacy,
            !token.isEmpty
        {
            return token
        }
        return nil
    }

    private static func reply(_ payload: [String: Any], to context: NSExtensionContext) {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: payload]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}

private struct StoredAuthState: Decodable {
    let version: Int
    let credential: StoredCredential
}

private enum StoredCredential: Decodable {
    case bearer(String)
    case apiKey(String)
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
