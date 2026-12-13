import Foundation

/// The Browser Companion's member-session routes (`/api/capture/grants`, `/settings`,
/// `/handoffs`). They are REST, not operations, so they bypass the operation catalog but share
/// its credential, identity and response hooks.
extension CubbyClient {
    public func fetchBrowserCompanionOverview() async throws -> BrowserCompanionOverview {
        try await captureREST("GET", "api/capture/grants", name: "capture.grants.list")
    }

    /// Issues a grant for one Chrome installation and its one-time connection code.
    public func createBrowserCompanionGrant(deviceLabel: String) async throws
        -> CreateBrowserCompanionGrantResult
    {
        struct Body: Encodable, Sendable { let deviceLabel: String }
        return try await captureREST(
            "POST", "api/capture/grants", name: "capture.grants.create",
            body: Body(deviceLabel: deviceLabel))
    }

    /// Revokes a grant; that browser's next request is refused.
    public func revokeBrowserCompanionGrant(id: String) async throws {
        let path = try "api/capture/grants/\(Self.capturePathID(id))"
        _ = try await nativeTransport.sendREST(
            method: "DELETE", path: path, body: nil, operationName: "capture.grants.revoke")
    }

    /// Writes the set fields; the server answers with every default as it now stands.
    public func updateBrowserCompanionSettings(_ patch: BrowserCompanionSettingsPatch) async throws
        -> BrowserCompanionSettingsState
    {
        try await captureREST("PUT", "api/capture/settings", name: "capture.settings.update", body: patch)
    }

    /// The member's paused `needs_human` captures, oldest first as the server orders them.
    public func fetchBrowserCaptureHandoffs() async throws -> [BrowserCaptureHandoff] {
        let list: BrowserCaptureHandoffList = try await captureREST(
            "GET", "api/capture/handoffs", name: "capture.handoffs.list")
        return list.handoffs
    }

    /// Clears the pause so the extension retries the target on its next pass. A handoff that is
    /// no longer open is refused with 404.
    @discardableResult
    public func resumeBrowserCaptureHandoff(id: String) async throws -> Bool {
        struct Empty: Encodable, Sendable {}
        let path = try "api/capture/handoffs/\(Self.capturePathID(id))/resume"
        let result: BrowserCaptureHandoffResumeResult = try await captureREST(
            "POST", path, name: "capture.handoffs.resume", body: Empty())
        return result.resumed
    }

    /// A server id interpolated into a path: a bounded ASCII token, so it can never add a
    /// segment or query.
    static func capturePathID(_ id: String) throws -> String {
        guard !id.isEmpty, id.count <= 100,
            id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
        else { throw URLError(.badURL) }
        return id
    }

    nonisolated private func captureREST<Output: Decodable & Sendable>(
        _ method: String, _ path: String, name: String
    ) async throws -> Output {
        let data = try await nativeTransport.sendREST(
            method: method, path: path, body: nil, operationName: name)
        return try NativeHTTPTransport.decoder.decode(Output.self, from: data)
    }

    nonisolated private func captureREST<Body: Encodable & Sendable, Output: Decodable & Sendable>(
        _ method: String, _ path: String, name: String, body: Body
    ) async throws -> Output {
        let data = try await nativeTransport.sendREST(
            method: method, path: path, body: JSONEncoder.cubby().encode(body), operationName: name)
        return try NativeHTTPTransport.decoder.decode(Output.self, from: data)
    }
}
