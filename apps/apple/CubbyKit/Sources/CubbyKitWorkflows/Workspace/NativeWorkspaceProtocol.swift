import CoreFoundation
import CubbyKitCore
import Foundation

public enum NativeWorkspaceSurface: Sendable {
    case runEvidence(String, section: String = "evidence")
    case connections(entity: String?, id: String?)
    /// The Work queue, optionally opened to one group or question and narrowed to one domain.
    case work(cluster: String?, question: UUID? = nil, domain: NeedsYouDomainFilter? = nil)
    /// The shared web Explore workbench, optionally opened to a saved report or preset query.
    case explore(query: [String: String] = [:])
}

/// Only the selected server may authenticate or command the native record navigator.
public struct NativeWorkspacePolicy: Sendable {
    public let baseURL: URL
    public init(baseURL: URL) { self.baseURL = baseURL }

    public func workspaceURL(_ surface: NativeWorkspaceSurface) -> URL {
        switch surface {
        case .runEvidence(let id, let section): return evidenceURL(id: id, section: section)
        case .work(let cluster, let question, let domain):
            var parts = URLComponents(url: baseURL.appending(path: "work"), resolvingAgainstBaseURL: false)!
            parts.queryItems = [URLQueryItem(name: "nativeWorkspace", value: "work")]
            if let question {
                parts.queryItems?.append(
                    URLQueryItem(name: "question", value: question.uuidString.lowercased()))
            }
            if let cluster { parts.queryItems?.append(URLQueryItem(name: "cluster", value: cluster)) }
            if let domain {
                parts.queryItems?.append(URLQueryItem(name: "domain", value: domain.rawValue))
            }
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            return parts.url!
        case .connections(let entity, let id):
            var parts = URLComponents(
                url: baseURL.appending(path: "graph"), resolvingAgainstBaseURL: false)!
            var query = [URLQueryItem(name: "nativeWorkspace", value: "connections")]
            if let entity, let id {
                query += [URLQueryItem(name: "source", value: entity), URLQueryItem(name: "id", value: id)]
            }
            parts.queryItems = query
            return parts.url!
        case .explore(let query):
            var parts = URLComponents(
                url: baseURL.appending(path: "explore"), resolvingAgainstBaseURL: false)!
            var items = [URLQueryItem(name: "nativeWorkspace", value: "explore")]
            for (key, value) in query.sorted(by: { $0.key < $1.key }) where key != "nativeWorkspace" {
                items.append(URLQueryItem(name: key, value: value))
            }
            parts.queryItems = items
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            return parts.url!
        }
    }

    public func isWorkspaceDocument(_ url: URL, surface: NativeWorkspaceSurface) -> Bool {
        switch surface {
        case .runEvidence(let id, _): return isEvidenceDocument(url, id: id)
        case .work:
            return url.path == baseURL.appending(path: "work").path && hasMarker("work", in: url)
        case .connections:
            return url.path == baseURL.appending(path: "graph").path && hasMarker("connections", in: url)
        case .explore:
            return url.path == baseURL.appending(path: "explore").path && hasMarker("explore", in: url)
        }
    }

    private func hasMarker(_ marker: String, in url: URL) -> Bool {
        guard trusts(url),
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        else { return false }
        return query.filter { $0.name == "nativeWorkspace" } == [
            URLQueryItem(name: "nativeWorkspace", value: marker)
        ]
    }

    public func isWorkspaceEntry(_ url: URL, surface: NativeWorkspaceSurface) -> Bool {
        switch surface {
        case .runEvidence(let id, let section): return isEvidence(url, id: id, section: section)
        case .connections, .work, .explore: return isWorkspaceDocument(url, surface: surface)
        }
    }

    public func trusts(_ url: URL) -> Bool {
        func port(_ value: URL) -> Int { value.port ?? (value.scheme == "https" ? 443 : 80) }
        return ["http", "https"].contains(url.scheme?.lowercased() ?? "")
            && url.scheme?.lowercased() == baseURL.scheme?.lowercased()
            && url.host()?.lowercased() == baseURL.host()?.lowercased()
            && port(url) == port(baseURL) && url.user == nil && url.password == nil
    }

    public func evidenceURL(id: String, section: String = "evidence") -> URL {
        var parts = URLComponents(url: baseURL.appending(path: id), resolvingAgainstBaseURL: false)!
        parts.queryItems = [URLQueryItem(name: "nativeWorkspace", value: "run-evidence")]
        parts.fragment = section
        return parts.url!
    }

    public func isEvidence(_ url: URL, id: String, section: String = "evidence") -> Bool {
        url.fragment == section && isEvidenceDocument(url, id: id)
    }

    public func isEvidenceDocument(_ url: URL, id: String) -> Bool {
        let entryPath = evidenceURL(id: id).path
        let canonicalPath = baseURL.appending(path: "runs").appending(path: id).path
        guard trusts(url), [entryPath, canonicalPath].contains(url.path),
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        else { return false }
        return query == [URLQueryItem(name: "nativeWorkspace", value: "run-evidence")]
    }

    public func accepts(_ cookie: HTTPCookie) -> Bool {
        let domain = cookie.domain.hasPrefix(".") ? String(cookie.domain.dropFirst()) : cookie.domain
        return domain.lowercased() == baseURL.host()?.lowercased()
            && cookie.isHTTPOnly && cookie.path == "/"
            && (baseURL.scheme != "https" || cookie.isSecure)
            && (cookie.expiresDate.map { $0 > Date() } ?? true)
    }
}

public struct NativeWorkspaceMessage: Sendable {
    public struct Record: Sendable, Equatable {
        public let entity: EntityKey
        public let id: String
    }
    public enum Kind: String, Sendable {
        case ready, navigate, changed, authRequired, updateRequired
    }
    public let kind: Kind
    public let record: Record?
    public let replace: Bool
    /// What a `changed` write affected; nil when unknown, which means everything.
    public let entities: Set<EntityKey>?

    public static func decode(_ body: [String: Any]) throws -> Self {
        guard let number = body["version"] as? NSNumber,
            CFGetTypeID(number) != CFBooleanGetTypeID(),
            let version = body["version"] as? Int, version == 1
        else {
            throw NativeWorkspaceError.incompatibleBridge
        }
        guard let type = body["type"] as? String, let kind = Kind(rawValue: type) else {
            throw NativeWorkspaceError.invalidMessage
        }
        var record: Record?
        if kind == .navigate {
            guard let raw = body["entity"] as? String, let key = EntityKey(rawValue: raw),
                let id = body["id"] as? String, validRecord(entity: key, id: id)
            else { throw NativeWorkspaceError.invalidMessage }
            record = Record(entity: key, id: id)
        }
        var entities: Set<EntityKey>?
        if let values = body["entities"] {
            guard let values = values as? [String] else { throw NativeWorkspaceError.invalidMessage }
            let keys = values.compactMap(EntityKey.init(rawValue:))
            // A newer web build may name an entity this app predates: refresh everything instead.
            entities = keys.count == values.count ? Set(keys) : nil
        }
        return Self(
            kind: kind, record: record, replace: body["replace"] as? Bool ?? false, entities: entities)
    }

    fileprivate static func validRecord(entity: EntityKey, id: String) -> Bool {
        if entity == .usdaFood {
            return !id.isEmpty && id.allSatisfy { $0.isASCII && $0.isNumber }
        }
        guard !id.isEmpty, id.count <= 100,
            id.allSatisfy({ $0.isASCII && ($0.isUppercase || $0.isNumber || $0 == "-") })
        else { return false }
        return CubbyLabel(id).map { $0.key == entity && $0.code == id } ?? false
    }
}

public enum NativeWorkspaceError: LocalizedError {
    case incompatibleBridge, invalidMessage, missingCookie, bootstrap(Int, String)
    public var errorDescription: String? {
        switch self {
        case .incompatibleBridge: "The hosted workspace bridge is incompatible. Update Cubby."
        case .invalidMessage: "Invalid hosted workspace navigation message."
        case .missingCookie: "The workspace session response did not contain a trusted session cookie."
        case .bootstrap(let status, let body): "Workspace session HTTP \(status): \(body)"
        }
    }

    /// True when loading or bootstrapping failed because the device could not reach the server.
    public static func isOfflineError(_ error: any Error) -> Bool {
        guard let urlError = error as? URLError else { return false }
        switch urlError.code {
        case .notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost,
            .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff:
            return true
        default:
            return false
        }
    }
}
