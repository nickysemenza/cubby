import CubbyKit
import Foundation

#if DEBUG
    /// Debug-only server overrides from launch arguments (`--cubby-e2e-server`,
    /// `--cubby-dev-server`), read by `CubbyApp.init` and the macOS import fixture's identity.
    package enum DebugLaunch {
        package static var e2eServerURL: URL? {
            serverURL(argument: "--cubby-e2e-server")
        }

        #if os(macOS)
            package static var isMacImportFixture: Bool {
                Bundle.main.bundleIdentifier == AppleAppIdentity.e2eBundleIdentifier
                    && e2eServerURL != nil
            }
        #endif

        package static func serverURL(argument: String) -> URL? {
            let arguments = ProcessInfo.processInfo.arguments
            guard let index = arguments.firstIndex(of: argument),
                arguments.indices.contains(index + 1)
            else { return nil }
            return localServerURL(arguments[index + 1])
        }

        package static func localServerURL(_ value: String) -> URL? {
            guard let url = URL(string: value),
                url.scheme == "http",
                ["localhost", "127.0.0.1"].contains(url.host ?? ""),
                url.port != nil,
                url.user == nil, url.password == nil,
                url.path.isEmpty || url.path == "/",
                url.query == nil,
                url.fragment == nil
            else { return nil }
            return url
        }
    }
#endif
