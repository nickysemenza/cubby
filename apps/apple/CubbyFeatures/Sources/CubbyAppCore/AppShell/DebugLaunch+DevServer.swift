import CubbyAppServices
import Foundation

#if DEBUG
    extension DebugLaunch {
        package static var devServerURL: URL? {
            let key = "cubby.devServerURL"
            if let url = serverURL(argument: "--cubby-dev-server") {
                AppModel.persistBaseURL(url)
                UserDefaults.standard.set(url.absoluteString, forKey: key)
                return url
            }
            // Settings remains authoritative when the user switches servers.
            guard let saved = UserDefaults.standard.string(forKey: key),
                let url = localServerURL(saved), url == AppModel.persistedBaseURL
            else { return nil }
            return url
        }
    }
#endif
