import ArgumentParser
import CubbyKit
import Foundation

#if canImport(Darwin)
    import Darwin
#elseif canImport(Glibc)
    import Glibc
#endif

/// A CLI-local error with a plain-text message, printed as-is (no "HTTP ..." framing).
struct CLIError: Error, CustomStringConvertible {
    let description: String

    static func message(_ text: String) -> CLIError {
        CLIError(description: text)
    }
}

/// Shared plumbing for every subcommand's `run()`: uniform error formatting, JSON pretty-printing,
/// and the two stdin prompts `auth login` needs.
enum CLI {
    static func fixtureContext(baseURLString: String) async throws -> CLIContext {
        guard let baseURL = URL(string: baseURLString),
            baseURL.scheme == "http", baseURL.host() == "127.0.0.1",
            baseURL.port != nil, baseURL.user() == nil, baseURL.password() == nil,
            baseURL.path().isEmpty || baseURL.path() == "/"
        else { throw CLIError.message("Fixture commands require a loopback HTTP server") }
        let host = CubbyBaseURL.host(of: baseURL)
        let credentials = CredentialProvider(host: host, store: InMemorySessionTokenStore())
        let identity = ClientIdentity.currentApp(product: "cubby-cli", installationID: nil)
        let auth = AuthFlow(baseURL: baseURL, credentials: credentials, identity: identity)
        _ = try await auth.signIn(email: "sim@cubby.localhost", password: "cubby-sim-local-only")
        return CLIContext(
            baseURL: baseURL, host: host, credentials: credentials,
            identity: identity,
            client: CubbyClient(baseURL: baseURL, credentials: credentials, identity: identity), json: true,
            compact: false)
    }

    /// Runs `body`, translating `CubbyAPIError` into detailed response diagnostics on stderr
    /// and exit code 1. Any other error
    /// (a bad `--json-body`, for instance) is left for ArgumentParser's default reporting.
    static func run(
        isolation: isolated (any Actor)? = #isolation,
        _ body: () async throws -> Void
    ) async throws {
        do {
            try await body()
        } catch let error as CubbyAPIError {
            printError(apiErrorMessage(error))
            throw ExitCode.failure
        } catch let error as AuthError {
            if case .http(let status, let body) = error {
                printError("HTTP \(status): \(body)")
            } else {
                printError(error.message)
            }
            throw ExitCode.failure
        } catch let error as CLIError {
            printError(error.description)
            throw ExitCode.failure
        }
    }

    static func printError(_ message: String) {
        FileHandle.standardError.write(Data((message + "\n").utf8))
    }

    static func prettyJSON(_ value: JSONValue) throws -> String {
        try formatJSON(value, compact: false)
    }

    static func formatJSON(_ value: JSONValue, compact: Bool) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting =
            compact
            ? [.sortedKeys, .withoutEscapingSlashes] : [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return String(decoding: try encoder.encode(value), as: UTF8.self)
    }

    /// Prompts on stdout and reads one line from stdin. Used for `auth login`'s email prompt,
    /// which (unlike the password) should echo.
    static func readLine(prompt: String) throws -> String {
        print(prompt, terminator: "")
        guard
            let line = Swift.readLine(strippingNewline: true)?.trimmingCharacters(in: .whitespaces),
            !line.isEmpty
        else {
            throw CLIError.message("No input provided for: \(prompt)")
        }
        return line
    }

    /// Reads a password via `getpass(3)`, which disables terminal echo itself — never read a
    /// password with a plain `readLine()`.
    static func readPassword(prompt: String) throws -> String {
        guard let cString = getpass(prompt) else {
            throw CLIError.message("Could not read password.")
        }
        return String(cString: cString)
    }
}
