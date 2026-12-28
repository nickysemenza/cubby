import CubbyKitCore
import Foundation

#if os(iOS)
    import UIKit
#elseif os(macOS)
    import AppKit
#endif

/// The one builder of web URLs on the configured server: Handoff, `ShareLink`, "Copy link" and
/// every `OpenOnWebButton` share it.
package struct WebHandoff {
    package enum Target: Equatable {
        /// A record's detail page, optionally at a generated web section key (the web hash).
        case record(key: EntityKey, id: String, section: RecordSectionKey? = nil)
        /// A web route (`/work/handled`), optionally with search parameters and a fragment.
        case route(path: String, query: [String: String] = [:], fragment: String? = nil)
        /// A live hosted-workspace URL stripped of `nativeWorkspace`, preserving its edited query
        /// parameters (including percent-encoding and repeated keys) and fragment on `baseURL`.
        case workspacePage(URL)

        /// A record's detail page at a generated section key; the section key carries its entity.
        package static func record(id: String, section: RecordSectionKey) -> Target {
            .record(key: section.entity, id: id, section: section)
        }
    }

    package let baseURL: URL

    package init(baseURL: URL) {
        self.baseURL = baseURL
    }

    package func url(_ target: Target) -> URL {
        switch target {
        case .record(let key, let id, let section):
            precondition(
                section == nil || section?.entity == key,
                "RecordSectionKey \(section?.rawValue ?? "") does not belong to \(key.rawValue).")
            // The web's `/$shortcode` route redirects to the record's detail page, so no
            // per-entity path is built. USDA foods have numeric FDC ids, not shortcodes, so their
            // canonical route names the entity.
            let page =
                key == .usdaFood
                ? baseURL.appending(path: "usda").appending(path: id) : baseURL.appending(path: id)
            guard let section else { return page }
            var components = URLComponents(url: page, resolvingAgainstBaseURL: false)
            components?.fragment = section.rawValue
            return components?.url ?? page
        case .route(let path, let query, let fragment):
            let page = URL(string: path, relativeTo: baseURL)?.absoluteURL ?? baseURL
            guard !query.isEmpty || fragment != nil else { return page }
            var components = URLComponents(url: page, resolvingAgainstBaseURL: false)
            if !query.isEmpty {
                // Sorted so the same target always spells the same URL.
                components?.queryItems = query.sorted { $0.key < $1.key }.map {
                    URLQueryItem(name: $0.key, value: $0.value)
                }
            }
            components?.fragment = fragment
            return components?.url ?? page
        case .workspacePage(let liveURL):
            guard let source = URLComponents(url: liveURL, resolvingAgainstBaseURL: false),
                var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
            else { return baseURL }
            components.percentEncodedPath =
                source.percentEncodedPath.isEmpty ? "/" : source.percentEncodedPath
            let items = (source.percentEncodedQueryItems ?? []).filter { item in
                (item.name.removingPercentEncoding ?? item.name) != "nativeWorkspace"
            }
            components.percentEncodedQueryItems = items.isEmpty ? nil : items
            components.percentEncodedFragment = source.percentEncodedFragment
            return components.url ?? baseURL
        }
    }
}

package extension NativeWebHandoff {
    /// Where this handoff opens for one record: its generated section key, or the record's page.
    func target(key: EntityKey, id: String) -> WebHandoff.Target {
        let sectionKey = section.flatMap { RecordSectionKey(entity: key, rawValue: $0) }
        return .record(key: key, id: id, section: sectionKey)
    }
}

/// One cross-platform string-to-pasteboard call, so "Copy link"/"Copy shortcode" on
/// `EntityDetailView` and `EntityListView` share a single implementation.
package enum Clipboard {
    package static func copy(_ string: String) {
        #if os(iOS)
            UIPasteboard.general.string = string
        #elseif os(macOS)
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(string, forType: .string)
        #endif
    }
}
