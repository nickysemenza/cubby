#if os(macOS)
    import CryptoKit
    import Foundation
    import Testing
    @testable import CubbyKit
    @testable import CubbyKitCore

    @Suite("ChatGPT local sign-in", .timeLimit(.minutes(1)))
    struct ChatGptSignInTests {
        private func host(
            hostId: String, clientId: String?, loginHint: String? = nil,
            permissionRecovery: Bool? = nil
        ) throws -> ChatGptAuthorizationHost {
            var payload: [String: JSONValue] = [
                "hostId": .string(hostId),
                "clientId": clientId.map(JSONValue.string) ?? .null,
            ]
            if let loginHint { payload["loginHint"] = .string(loginHint) }
            if let permissionRecovery { payload["permissionRecovery"] = .bool(permissionRecovery) }
            return try JSONValue.object(payload).decoded()
        }

        @Test("PKCE and registration survive the browser round trip")
        func registration() throws {
            let attempt = ChatGptAuthorizationAttempt(
                host: try host(hostId: "urn:uuid:example", clientId: nil))
            let redirect = URL(string: "http://127.0.0.1:12345/auth/callback")!
            let url = try attempt.authorizationURL(redirect: redirect)
            let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
            let items = try #require(components.queryItems)
            var query: [String: String] = [:]
            for item in items {
                #expect(query[item.name] == nil, "Duplicate query item \(item.name)")
                query[item.name] = try #require(item.value, "Missing value for \(item.name)")
            }
            #expect(query["client_id"] == "dynamic_agent_client")
            let expectedChallenge = Data(SHA256.hash(data: Data(attempt.verifier.utf8)))
                .base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
            #expect(query["code_challenge"] == expectedChallenge)
            #expect(query["resource"] == "https://api.openai.com/v1")
            let result = try attempt.authorization(
                callback: URL(
                    string: "\(redirect)?state=\(attempt.state)&code=example&client_id=oaiapp_example")!,
                redirect: redirect)
            #expect(result.clientId == "oaiapp_example")
            #expect(result.verifier == attempt.verifier)
            #expect(throws: ChatGptSignInError.self) {
                try attempt.authorization(
                    callback: URL(string: "\(redirect)?state=wrong&code=example&client_id=oaiapp_example")!,
                    redirect: redirect)
            }
            let returning = ChatGptAuthorizationAttempt(
                host: try host(hostId: "urn:uuid:example", clientId: "oaiapp_existing"))
            #expect(throws: ChatGptSignInError.self) {
                try returning.authorization(
                    callback: URL(
                        string: "\(redirect)?state=\(returning.state)&code=example&client_id=oaiapp_other")!,
                    redirect: redirect)
            }
        }

        // A forged denial is still an invalid callback; only a state-validated
        // user denial gets the distinct cancellation explanation.
        @Test("Reauthorization hints identity and distinguishes a declined grant")
        func reauthorization() throws {
            let attempt = ChatGptAuthorizationAttempt(
                host: try host(
                    hostId: "urn:uuid:example", clientId: "oaiapp_existing",
                    loginHint: "user@example.com"))
            let redirect = URL(string: "http://127.0.0.1:12345/auth/callback")!
            let url = try attempt.authorizationURL(redirect: redirect)
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!
            #expect(query.first { $0.name == "login_hint" }?.value == "user@example.com")
            #expect(!query.contains { $0.name == "id_token_hint" })
            #expect(throws: ChatGptSignInError.accessDenied) {
                try attempt.authorization(
                    callback: URL(string: "\(redirect)?state=\(attempt.state)&error=access_denied")!,
                    redirect: redirect)
            }
            #expect(throws: ChatGptSignInError.invalidCallback) {
                try attempt.authorization(
                    callback: URL(string: "\(redirect)?state=wrong&error=access_denied")!, redirect: redirect)
            }
        }

        // Consent must be requested only when the saved direct permission was removed.
        @Test("Only permission recovery requests consent", arguments: [false, true])
        func permissionRecovery(_ recovery: Bool) throws {
            let attempt = ChatGptAuthorizationAttempt(
                host: try host(
                    hostId: "urn:uuid:example", clientId: "oaiapp_example",
                    permissionRecovery: recovery))
            let url = try attempt.authorizationURL(
                redirect: URL(string: "http://127.0.0.1:12345/auth/callback")!)
            let prompt = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.first {
                $0.name == "prompt"
            }?.value
            #expect(prompt == (recovery ? "consent" : nil))
        }

        @Test("Forged state cannot consume the real loopback callback")
        @MainActor func callback() async throws {
            let listener = try ChatGptLoopbackCallback(state: "expected")
            defer { listener.close() }
            let redirect = try await listener.start()
            let (_, invalid) = try await URLSession.shared.data(
                from: URL(string: "\(redirect)?state=wrong&code=forged")!)
            #expect((invalid as? HTTPURLResponse)?.statusCode == 400)
            async let callback = listener.receive()
            let (_, valid) = try await URLSession.shared.data(
                from: URL(string: "\(redirect)?state=expected&code=example")!)
            #expect((valid as? HTTPURLResponse)?.statusCode == 200)
            #expect(try await callback.query?.contains("code=example") == true)
        }

        @Test("An abandoned sign-in has a bounded lifetime")
        @MainActor func timeout() async throws {
            let listener = try ChatGptLoopbackCallback(state: "expected")
            defer { listener.close() }
            _ = try await listener.start()
            await #expect(throws: ChatGptSignInError.timedOut) {
                // The sign-in's lifetime ends before any callback arrives.
                try await listener.receive(expiry: {})
            }
        }
    }
#endif
