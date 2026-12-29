import CubbyKitCore
import Foundation

/// The `cubby://` URL scheme, as a value. Parsing and rendering are pure so intents, Spotlight
/// items, and the app shells all speak one dialect.
///
/// `cubby-mobile://` is a different string: it is the `Origin` Better Auth trusts for sign-in and
/// is never used as a link.
///
/// - `cubby://entity/<SHORTCODE>` opens any catalog entity; the kind comes from the prefix.
/// - `cubby://capture?location=LOC-…` opens Capture, optionally on a location.
/// - `cubby://audit?location=LOC-…` starts a walk, optionally scoped to a location.
/// - `cubby://camera?mode=<code|count|photo|identify>&location=LOC-…` opens Camera in that mode,
///   optionally on a location; Count with a location opens its guarded recount. A missing or
///   unknown mode, or a non-location scope, rejects the whole link.
/// - `cubby://today` opens Today.
/// - `cubby://wardrobe` opens Wardrobe.
/// - `cubby://calendar?period=<week|fortnight|4-weeks|month|quarter|year>&date=YYYY-MM-DD` opens the
///   calendar on that period and day; both are optional, and a malformed one rejects the link.
/// - `cubby://explore` opens Explore (optionally with saved-report query parameters).
/// - `cubby://search` opens global Search (home-screen quick action).
/// - `cubby://dev` opens the Dev screen.
/// - `cubby://ui` opens the Design System kitchen sink (`cubby://ui?layer=<name>` jumps to a layer).
/// - `cubby://activity` opens Activity; `cubby://activity/<IPR-…|RUN-…>` opens that Image job or
///   Run beside it (both are catalog entities; the prefix chooses the detail).
/// - `cubby://activity/research?entity=<kind>` opens Work Research, with an optional record type.
/// - `cubby://activity/local/<id>` opens one running device-local activity.
/// - `cubby://cli-auth?port=<port>&nonce=<nonce>` asks the app to hand its session to a waiting
///   `cubby auth login` loopback listener. The nonce authenticates that listener; the app
///   confirms with the user before sending anything.
/// - `cubby://settings/browser` opens Browser Companion settings (a Settings pane on Mac, a
///   sheet on iPhone and iPad).
///
/// A Universal Link also resolves: `https://<any host>/<SHORTCODE>` or
/// `https://<any host>/<anything>/<SHORTCODE>` (only the last path component is inspected) opens
/// that entity, provided the final segment is a valid shortcode. Host-agnostic because the app's
/// base URL is configurable while printed label QR codes always point at the prod host. Anything
/// else over http/https — a non-shortcode path, a bare host — returns nil.
public enum CubbyLink: Sendable, Hashable {
    case entity(EntityKey, id: String)
    case capture(location: LocationCode?)
    case audit(location: LocationCode?)
    case camera(mode: CameraMode, locationId: LocationCode?)
    case today
    case wardrobe
    case calendar(period: CalendarViewPeriod?, date: String?)
    case explore(query: [String: String] = [:])
    case photos
    case identify
    case search
    case dev
    case designSystem(layer: String?)
    case activity(run: String?)
    case workResearch(entity: EntityKey?)
    case localActivity(String)
    case cliAuth(port: UInt16, nonce: String)
    case browserSettings

    public static let scheme = AppleAppIdentity.current.callbackScheme

    public init?(url: URL, appIdentity: AppleAppIdentity = .current) {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
            let scheme = components.scheme?.lowercased()
        else { return nil }

        if scheme == "http" || scheme == "https" {
            guard let last = components.path.split(separator: "/").map(String.init).last,
                let label = CubbyLabel(last)
            else { return nil }
            self = .entity(label.key, id: label.code)
            return
        }

        guard scheme == appIdentity.callbackScheme, let host = components.host?.lowercased() else {
            return nil
        }
        let segments = components.path.split(separator: "/").map(String.init)
        let location = components.queryItems?.first { $0.name == "location" }?.value
        switch (host, segments.count) {
        case ("entity", 1):
            guard let label = CubbyLabel(segments[0]) else { return nil }
            self = .entity(label.key, id: label.code)
        case ("capture", 0):
            guard let scope = Self.locationScope(location) else { return nil }
            self = .capture(location: scope)
        case ("audit", 0):
            guard let scope = Self.locationScope(location) else { return nil }
            self = .audit(location: scope)
        case ("camera", 0):
            guard let rawMode = components.queryItems?.first(where: { $0.name == "mode" })?.value,
                let mode = CameraMode(rawValue: rawMode), let scope = Self.locationScope(location)
            else { return nil }
            self = .camera(mode: mode, locationId: scope)
        case ("photos", 0):
            self = .photos
        case ("identify", 0):
            self = .identify
        case ("today", 0):
            self = .today
        case ("wardrobe", 0):
            guard components.queryItems == nil, components.fragment == nil else { return nil }
            self = .wardrobe
        case ("calendar", 0):
            guard let request = Self.calendarRequest(components.queryItems) else { return nil }
            self = .calendar(period: request.period, date: request.date)
        case ("explore", 0):
            guard let query = Self.exploreQuery(components.queryItems) else { return nil }
            self = .explore(query: query)
        case ("search", 0):
            self = .search
        case ("dev", 0):
            self = .dev
        case ("ui", 0):
            guard let layer = Self.designSystemLayer(components.queryItems) else { return nil }
            self = .designSystem(layer: layer)
        case ("activity", 0):
            self = .activity(run: nil)
        case ("activity", 1) where segments[0] == "research":
            let query = components.queryItems ?? []
            guard components.fragment == nil else { return nil }
            if query.isEmpty {
                self = .workResearch(entity: nil)
            } else {
                guard query.count == 1, query[0].name == "entity",
                    let name = query[0].value, let entity = EntityKey(rawValue: name)
                else { return nil }
                self = .workResearch(entity: entity)
            }
        case ("activity", 1):
            guard let run = Self.activityRunID(segments[0]) else { return nil }
            self = .activity(run: run)
        case ("activity", 2):
            guard segments[0] == "local", let id = Self.localActivityID(segments[1]) else { return nil }
            self = .localActivity(id)
        case ("cli-auth", 0):
            guard let request = Self.cliAuthRequest(queryItems: components.queryItems) else { return nil }
            self = .cliAuth(port: request.port, nonce: request.nonce)
        case ("settings", 1):
            guard segments[0].lowercased() == "browser", components.queryItems == nil else { return nil }
            self = .browserSettings
        default:
            return nil
        }
    }

    /// At most one known period and one valid `YYYY-MM-DD` day; anything else rejects the link.
    private static func calendarRequest(_ queryItems: [URLQueryItem]?) -> (
        period: CalendarViewPeriod?, date: String?
    )? {
        let items = queryItems ?? []
        let periods = items.filter { $0.name == "period" }
        let dates = items.filter { $0.name == "date" }
        guard periods.count <= 1, dates.count <= 1 else { return nil }
        var period: CalendarViewPeriod?
        if let raw = periods.first {
            guard let value = raw.value.flatMap(CalendarViewPeriod.init(rawValue:)) else { return nil }
            period = value
        }
        var date: String?
        if let raw = dates.first {
            guard let value = raw.value, CalendarDays.epochDay(value) != nil else { return nil }
            date = value
        }
        return (period, date)
    }

    /// Single-valued saved-report query parameters for Explore; rejects duplicate or reserved keys.
    private static func exploreQuery(_ queryItems: [URLQueryItem]?) -> [String: String]? {
        var result: [String: String] = [:]
        for item in queryItems ?? [] {
            guard !item.name.isEmpty, item.name != "nativeWorkspace", let value = item.value,
                result[item.name] == nil
            else { return nil }
            result[item.name] = value
        }
        return result
    }

    /// An Image job (`IPR-…`) or Run (`RUN-…`) shortcode, uppercased; the Activity link accepts
    /// only these two entities, so it validates their prefixes directly.
    private static func activityRunID(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespaces).uppercased()
        for prefix in ["IPR-", "RUN-"] {
            guard value.hasPrefix(prefix) else { continue }
            let body = value.dropFirst(prefix.count)
            guard !body.isEmpty, body.allSatisfy({ $0.isASCII && ($0.isNumber || $0.isUppercase) })
            else { return nil }
            return value
        }
        return nil
    }

    private static func localActivityID(_ raw: String) -> String? {
        guard !raw.isEmpty, raw.count <= 100,
            raw.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") })
        else { return nil }
        return raw
    }

    /// Absent → `.some(nil)` (all layers); a safe ASCII layer token → `.some(layer)`; malformed → `nil`.
    private static func designSystemLayer(_ queryItems: [URLQueryItem]?) -> String?? {
        let matches = (queryItems ?? []).filter { $0.name == "layer" }
        if matches.isEmpty { return .some(nil) }
        guard matches.count == 1, let raw = matches[0].value, !raw.isEmpty, raw.count <= 40,
            raw.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
        else { return nil }
        return .some(raw)
    }

    /// A `cli-auth` link carries exactly one numeric port and one nonce. Anything else is a
    /// malformed link, not a partial handoff request.
    static func cliAuthRequest(queryItems: [URLQueryItem]?) -> CliAuthRequest? {
        func singleValue(_ name: String) -> String? {
            let matches = (queryItems ?? []).filter { $0.name == name }
            return matches.count == 1 ? matches[0].value : nil
        }
        guard let portRaw = singleValue("port"), let port = UInt16(portRaw), port != 0,
            let nonce = singleValue("nonce"), CliAuthRequest.isValidNonce(nonce)
        else { return nil }
        return CliAuthRequest(port: port, nonce: nonce)
    }

    public var url: URL {
        url(appIdentity: .current)
    }

    public func url(appIdentity: AppleAppIdentity) -> URL {
        var components = URLComponents()
        components.scheme = appIdentity.callbackScheme
        switch self {
        case .entity(_, let id):
            components.host = "entity"
            components.path = "/\(id)"
        case .capture(let location):
            components.host = "capture"
            components.queryItems = location.map { [URLQueryItem(name: "location", value: $0.rawValue)] }
        case .audit(let location):
            components.host = "audit"
            components.queryItems = location.map { [URLQueryItem(name: "location", value: $0.rawValue)] }
        case .camera(let mode, let location):
            components.host = "camera"
            components.queryItems =
                [URLQueryItem(name: "mode", value: mode.rawValue)]
                + (location.map { [URLQueryItem(name: "location", value: $0.rawValue)] } ?? [])
        case .photos:
            components.host = "photos"
        case .identify:
            components.host = "identify"
        case .today:
            components.host = "today"
        case .wardrobe:
            components.host = "wardrobe"
        case .calendar(let period, let date):
            components.host = "calendar"
            let items =
                (period.map { [URLQueryItem(name: "period", value: $0.rawValue)] } ?? [])
                + (date.map { [URLQueryItem(name: "date", value: $0)] } ?? [])
            components.queryItems = items.isEmpty ? nil : items
        case .explore(let query):
            components.host = "explore"
            let items = query.sorted { $0.key < $1.key }.map {
                URLQueryItem(name: $0.key, value: $0.value)
            }
            components.queryItems = items.isEmpty ? nil : items
        case .search:
            components.host = "search"
        case .dev:
            components.host = "dev"
        case .designSystem(let layer):
            components.host = "ui"
            components.queryItems = layer.map { [URLQueryItem(name: "layer", value: $0)] }
        case .activity(let run):
            components.host = "activity"
            components.path = run.map { "/\($0)" } ?? ""
        case .workResearch(let entity):
            components.host = "activity"
            components.path = "/research"
            components.queryItems = entity.map { [URLQueryItem(name: "entity", value: $0.rawValue)] }
        case .localActivity(let id):
            components.host = "activity"
            components.path = "/local/\(id)"
        case .cliAuth(let port, let nonce):
            components.host = "cli-auth"
            components.queryItems = [
                URLQueryItem(name: "port", value: String(port)),
                URLQueryItem(name: "nonce", value: nonce),
            ]
        case .browserSettings:
            components.host = "settings"
            components.path = "/browser"
        }
        // Every component above is scheme-safe ASCII, so this cannot fail.
        return components.url!
    }

    /// Absent → `.some(nil)` (unscoped); a location shortcode → `.some(code)`; anything else →
    /// `nil`, so the whole link is rejected rather than silently dropping the scope.
    private static func locationScope(_ raw: String?) -> LocationCode?? {
        guard let raw else { return .some(nil) }
        guard let label = CubbyLabel(raw), label.key == .location else { return nil }
        return .some(LocationCode(label.code))
    }
}
