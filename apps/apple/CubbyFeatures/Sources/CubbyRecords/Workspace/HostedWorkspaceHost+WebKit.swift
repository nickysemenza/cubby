import CubbyAppCore
import CubbyKit
import Foundation
import WebKit

extension HostedWorkspaceHost: WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        let defaultPort = baseURL.scheme == "https" ? 443 : 80
        guard current, documentCommitted, responseFailureStatus == nil, message.frameInfo.isMainFrame,
            origin.protocol == baseURL.scheme, origin.host == baseURL.host(),
            (origin.port == 0 ? defaultPort : origin.port) == (baseURL.port ?? defaultPort),
            let url = message.frameInfo.request.url, policy.isWorkspaceDocument(url, surface: surface),
            let body = message.body as? [String: Any]
        else { return }
        let attempt = attempt
        do {
            let event = try NativeWorkspaceMessage.decode(body)
            Task { [weak self] in
                guard let self, await authorized(attempt) else { return }
                await handle(event)
            }
        } catch {
            let failure = error
            Task { [weak self] in
                guard let self, await authorized(attempt) else { return }
                if case NativeWorkspaceError.incompatibleBridge = failure {
                    requireUpdate()
                } else {
                    fail(failure)
                }
            }
        }
    }
}

extension HostedWorkspaceHost: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async
        -> WKNavigationActionPolicy
    {
        guard await authorized(attempt), let url = action.request.url,
            action.targetFrame?.isMainFrame != false
        else { return .cancel }
        if !policy.trusts(url) {
            if ["https", "http", "mailto", "tel"].contains(url.scheme ?? "") { handlers.externalURL(url) }
            return .cancel
        }
        if url.path == "/auth" || url.path.hasPrefix("/auth/") { await reauthenticate(); return .cancel }
        // Each hosted record screen shows one page: its own document and that page's reloads.
        let staysOnPage =
            !isHostedRecord || !documentCommitted || HostedRecordPath(path: url.path) == requested
        if policy.isWorkspaceEntry(url, surface: surface), staysOnPage {
            if action.targetFrame == nil { webView.load(URLRequest(url: url)); return .cancel }
            return .allow
        }
        if case .entity(let entity, let id) = CubbyLink(url: url) {
            handlers.navigate(.init(key: entity, id: id), false)
        } else if url.path.hasPrefix("/usda/"), !url.lastPathComponent.isEmpty,
            url.lastPathComponent.allSatisfy({ $0.isASCII && $0.isNumber })
        {
            handlers.navigate(.init(key: .usdaFood, id: url.lastPathComponent), false)
        } else if isHostedRecord {
            // An ordinary web page links to lists and tools the app does not host.
            handlers.externalURL(url)
        } else {
            fail(
                URLError(
                    .unsupportedURL,
                    userInfo: [
                        NSLocalizedDescriptionKey: "Unexpected hosted workspace route: \(url.absoluteString)"
                    ]))
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async
        -> WKNavigationResponsePolicy
    {
        guard await authorized(attempt), response.isForMainFrame,
            let url = response.response.url, policy.isWorkspaceDocument(url, surface: surface)
        else { return .cancel }
        if let http = response.response as? HTTPURLResponse {
            if http.statusCode == 401 { await reauthenticate(); return .cancel }
            if http.statusCode == 426 { requireUpdate(); return .cancel }
            if http.statusCode >= 400 { responseFailureStatus = http.statusCode }
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let status = responseFailureStatus else {
            recordCurrentURL(webView.url)
            return
        }
        let attempt = attempt
        Task { [weak self] in
            guard let self, await authorized(attempt) else { return }
            do {
                let body = try await webView.evaluateJavaScript("document.body.innerText")
                guard await authorized(attempt) else { return }
                fail(NativeWorkspaceError.bootstrap(status, body as? String ?? "Empty response body"))
            } catch {
                guard await authorized(attempt) else { return }
                fail(error)
            }
        }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        documentCommitted = current
        recordCurrentURL(webView.url)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        navigationFailed(error)
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: any Error
    ) {
        navigationFailed(error)
    }

    private func navigationFailed(_ error: any Error) {
        guard current, documentRequested, self.error == nil,
            (error as NSError).code != NSURLErrorCancelled
        else { return }
        fail(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { processTerminated() }
}

// Hosted pages own their confirmations. JavaScript dialogs cannot create an unowned UI flow.
extension HostedWorkspaceHost: WKUIDelegate {
    func webView(
        _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void
    ) { completionHandler() }

    func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
    ) { completionHandler(false) }

    func webView(
        _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable (String?) -> Void
    ) { completionHandler(nil) }
}
