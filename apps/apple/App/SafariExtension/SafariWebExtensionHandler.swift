import Foundation
import SafariServices

/// Entry point for the Cubby Capture Safari Web Extension.
///
/// The extension communicates directly with Cubby over HTTPS using its own
/// pairing token; native app messaging is not used, so any unexpected request
/// completes cleanly with an empty response.
final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: [String: String]()]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}
