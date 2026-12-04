import ArgumentParser
import CubbyKit
import Foundation

/// Calls any operation in the generated catalog by id — the escape hatch for anything the
/// typed `CubbyClient` doesn't wrap.
struct Call: AsyncParsableCommand {
    static let configuration = CommandConfiguration(abstract: "Call any operation by id.")

    @OptionGroup var global: GlobalOptions

    @Argument(help: "Operation id, e.g. entity.list, upc.lookup.")
    var operationID: String = ""

    @Flag(name: .customLong("list"), help: "Print every operation id and exit.")
    var listOperations = false

    @Option(name: .customLong("json-body"), help: "JSON request body, e.g. '{\"upc\":\"012345678905\"}'.")
    var jsonBodyString: String?

    @Option(name: .customLong("idempotency-key"), help: "Optional Idempotency-Key header for a write.")
    var idempotencyKey: String?

    @Flag(
        name: .customLong("batch"),
        help:
            "Read NDJSON {operation, input?, idempotencyKey?} lines from stdin and write compact NDJSON results."
    )
    var batch = false

    func validate() throws {
        if batch {
            guard !listOperations, operationID.isEmpty, jsonBodyString == nil, idempotencyKey == nil else {
                throw ValidationError(
                    "--batch reads every call from stdin; it takes no operation id, --list, --json-body or --idempotency-key."
                )
            }
        } else if let idempotencyKey, !CubbyDebugClient.isValidIdempotencyKey(idempotencyKey) {
            throw ValidationError(
                "--idempotency-key must be 1 to 200 printable ASCII characters with no control characters."
            )
        }
    }

    func run() async throws {
        if listOperations {
            for id in OperationCatalog.all.sorted() {
                print(id)
            }
            return
        }
        if batch {
            var lines: [String] = []
            while let line = readLine(strippingNewline: true) { lines.append(line) }
            try await CLI.run {
                let calls = try CallBatch.parse(lines)
                let succeeded = try await CallBatch.run(calls, client: try debugClient()) { print($0) }
                if !succeeded { throw ExitCode.failure }
            }
            return
        }
        guard OperationCatalog.all.contains(operationID) else {
            CLI.printError("Unknown operationId: \(operationID) (use --list to print every id)")
            throw ExitCode.failure
        }

        try await CLI.run {
            let body = try Self.parseBody(jsonBodyString)
            let data = try await debugClient().call(
                operationID: operationID,
                input: body,
                nullInput: body == nil && OperationCatalog.nullInput.contains(operationID),
                idempotencyKey: idempotencyKey)
            if global.compact {
                print(String(decoding: data, as: UTF8.self).trimmingCharacters(in: .newlines))
            } else if let json = try? JSONDecoder().decode(JSONValue.self, from: data) {
                print(try CLI.prettyJSON(json))
            } else {
                print(String(decoding: data, as: UTF8.self))
            }
        }
    }

    /// `CubbyClient` wraps every operation the app needs; `CubbyDebugClient` is the loosely-typed
    /// escape hatch this command exists for — it shares the same credential provider and
    /// `CubbyAPIError` handling, so the two behave identically on failure.
    private func debugClient() throws -> CubbyDebugClient {
        let context = try CLIContext.make(from: global)
        return CubbyDebugClient(
            baseURL: context.baseURL, credentials: context.credentials, identity: context.identity)
    }

    private static func parseBody(_ jsonBodyString: String?) throws -> Data? {
        guard let jsonBodyString else { return nil }
        guard let data = jsonBodyString.data(using: .utf8) else {
            throw CLIError.message("--json-body is not valid UTF-8.")
        }
        do {
            // Validated, not decoded: `CubbyDebugClient.call` sends the raw bytes on.
            _ = try JSONDecoder().decode(JSONValue.self, from: data)
        } catch {
            throw CLIError.message("--json-body is not valid JSON: \(error)")
        }
        return data
    }
}

/// `cubby call --batch`: one stdin line per call, one compact NDJSON result line per call in
/// input order. Consecutive keyless queries share `batch~` requests; every other call runs alone,
/// in order, over the same client.
enum CallBatch {
    struct Entry: Equatable {
        let operationID: String
        let input: Data?
        let nullInput: Bool
        let idempotencyKey: String?

        var isBatchable: Bool { idempotencyKey == nil && OperationCatalog.queries.contains(operationID) }
    }

    enum Step: Equatable {
        case queries(Range<Int>)
        case single(Int)
    }

    /// Validates every line before any call is sent.
    static func parse(_ lines: [String]) throws -> [Entry] {
        try lines.enumerated().compactMap { offset, line in
            line.trimmingCharacters(in: .whitespaces).isEmpty ? nil : try parse(line, lineNumber: offset + 1)
        }
    }

    static func parse(_ line: String, lineNumber: Int) throws -> Entry {
        guard
            let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any]
        else { throw CLIError.message("stdin line \(lineNumber): expected a JSON object") }
        guard let operationID = object["operation"] as? String else {
            throw CLIError.message("stdin line \(lineNumber): \"operation\" must be a string")
        }
        guard OperationCatalog.all.contains(operationID) else {
            throw CLIError.message(
                "stdin line \(lineNumber): unknown operationId \(operationID) (use --list to print every id)")
        }
        let idempotencyKey = object["idempotencyKey"]
        guard idempotencyKey == nil || idempotencyKey is String else {
            throw CLIError.message("stdin line \(lineNumber): \"idempotencyKey\" must be a string")
        }
        if let key = idempotencyKey as? String, !CubbyDebugClient.isValidIdempotencyKey(key) {
            throw CLIError.message(
                "stdin line \(lineNumber): \"idempotencyKey\" must be 1 to 200 printable ASCII characters with no control characters"
            )
        }
        var input: Data?
        var nullInput = false
        if let value = object["input"] {
            if value is NSNull {
                nullInput = true
            } else {
                input = try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
            }
        } else {
            nullInput = OperationCatalog.nullInput.contains(operationID)
        }
        return Entry(
            operationID: operationID, input: input, nullInput: nullInput,
            idempotencyKey: idempotencyKey as? String)
    }

    static func plan(_ calls: [Entry]) -> [Step] {
        var steps: [Step] = []
        var index = calls.startIndex
        while index < calls.endIndex {
            guard calls[index].isBatchable else {
                steps.append(.single(index))
                index += 1
                continue
            }
            var end = index + 1
            while end < calls.endIndex, end - index < CubbyDebugClient.maxBatchSize, calls[end].isBatchable {
                end += 1
            }
            steps.append(.queries(index..<end))
            index = end
        }
        return steps
    }

    /// Writes each result line as its step settles and returns whether every call succeeded.
    /// A refused HTTP request fails each call it carried; other transport errors stop the run.
    static func run(
        _ calls: [Entry], client: CubbyDebugClient, write: (String) -> Void
    ) async throws -> Bool {
        var succeeded = true
        for step in plan(calls) {
            let outcomes: [OperationBatchOutcome]
            let indices: Range<Int>
            switch step {
            case .queries(let range):
                indices = range
                do {
                    outcomes = try await client.callBatch(
                        calls[range].map {
                            OperationBatchItem(
                                operationID: $0.operationID, input: $0.input, nullInput: $0.nullInput)
                        })
                } catch let error as CubbyAPIError {
                    outcomes = Array(repeating: .failure(error), count: range.count)
                }
            case .single(let index):
                indices = index..<(index + 1)
                let call = calls[index]
                do {
                    outcomes = [
                        .success(
                            try await client.call(
                                operationID: call.operationID, input: call.input, nullInput: call.nullInput,
                                idempotencyKey: call.idempotencyKey))
                    ]
                } catch let error as CubbyAPIError {
                    outcomes = [.failure(error)]
                }
            }
            for (index, outcome) in zip(indices, outcomes) {
                if case .failure = outcome { succeeded = false }
                write(outputLine(index: index, outcome: outcome))
            }
        }
        return succeeded
    }

    /// Success embeds the response bytes as-is; a failure carries only scrubbed structured fields.
    static func outputLine(index: Int, outcome: OperationBatchOutcome) -> String {
        switch outcome {
        case .success(let data):
            let json = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            return #"{"index":\#(index),"ok":true,"data":\#(json)}"#
        case .failure(let error):
            var fields: [String: Any] = [
                "status": error.status,
                "code": error.detail?.code ?? "HTTP_ERROR",
                "message": CLI.scrubDiagnosticText(
                    error.detail?.message ?? "HTTP \(error.status) request failed"),
            ]
            fields["reason"] = error.detail?.reason
            let body =
                (try? JSONSerialization.data(
                    withJSONObject: fields, options: [.sortedKeys, .withoutEscapingSlashes]))
                .map { String(decoding: $0, as: UTF8.self) } ?? "{}"
            return #"{"index":\#(index),"ok":false,"error":\#(body)}"#
        }
    }
}
