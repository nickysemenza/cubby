import CubbyKit
import Foundation
import Testing

@testable import cubby

@Suite("cubby call --batch")
struct CallBatchTests {
    private static func entry(_ operation: String, key: String? = nil) throws -> CallBatch.Entry {
        var object: [String: Any] = ["operation": operation]
        object["idempotencyKey"] = key
        let line = String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
        return try CallBatch.parse(line, lineNumber: 1)
    }

    @Test func plannerChunksConsecutiveQueriesAndRunsWritesAlone() throws {
        let query = try Self.entry("entity.list")
        let entries =
            Array(repeating: query, count: 22) + [
                try Self.entry("entity.mutate"),
                try Self.entry("entity.detail", key: "synthetic-key"),
                query,
            ]
        #expect(
            CallBatch.plan(entries) == [
                .queries(0..<20), .queries(20..<22), .single(22), .single(23), .queries(24..<25),
            ])
    }

    @Test func parseResolvesNullInputAndRejectsBadLines() throws {
        let explicitNull = try CallBatch.parse(#"{"operation":"entity.list","input":null}"#, lineNumber: 1)
        #expect(explicitNull.nullInput && explicitNull.input == nil)
        let body = try CallBatch.parse(
            #"{"operation":"entity.list","input":{"entity":"product"}}"#, lineNumber: 1)
        #expect(!body.nullInput)
        #expect(
            try JSONSerialization.jsonObject(with: try #require(body.input)) as? [String: String] == [
                "entity": "product"
            ])
        #expect(throws: CLIError.self) { _ = try CallBatch.parse("not json", lineNumber: 2) }
        #expect(throws: CLIError.self) {
            _ = try CallBatch.parse(#"{"operation":"synthetic.unknown"}"#, lineNumber: 3)
        }
        #expect(throws: CLIError.self) {
            _ = try CallBatch.parse(
                #"{"operation":"entity.mutate","idempotencyKey":"bad\nkey"}"#, lineNumber: 4)
        }
    }

    @Test func outputLinesAreCompactNDJSON() {
        #expect(
            CallBatch.outputLine(index: 0, outcome: .success(Data(#"{"a":[1,null]}"#.utf8)))
                == #"{"index":0,"ok":true,"data":{"a":[1,null]}}"#)
        #expect(
            CallBatch.outputLine(index: 1, outcome: .success(Data("null".utf8)))
                == #"{"index":1,"ok":true,"data":null}"#)
        let refused = CubbyAPIError.decode(
            status: 409, operationID: "entity.mutate",
            body: Data(#"{"code":"CONFLICT","message":"Stale row","reason":"STALE"}"#.utf8))
        #expect(
            CallBatch.outputLine(index: 2, outcome: .failure(refused))
                == #"{"index":2,"ok":false,"error":{"code":"CONFLICT","message":"Stale row","reason":"STALE","status":409}}"#
        )
        let rawFailure = CubbyAPIError.decode(
            status: 502, operationID: "entity.list",
            body: Data("synthetic-raw-sibling-body".utf8))
        let line = CallBatch.outputLine(index: 3, outcome: .failure(rawFailure))
        #expect(!line.contains("synthetic-raw-sibling-body"))
        #expect(line.contains("HTTP 502 request failed"))
    }
}

@Suite("cubby entity list options")
struct EntityCommandTests {
    @Test func filtersGroupRepeatedKeysAndSplitOnTheFirstEquals() throws {
        let state = try Entity.filterState(["status=open", "status=done", "q=a=b"])
        #expect(state["status"] == ["open", "done"])
        #expect(state["q"] == ["a=b"])
        #expect(throws: (any Error).self) { _ = try Entity.filterState(["status"]) }
        #expect(throws: (any Error).self) { _ = try Entity.filterState(["=open"]) }
        #expect(try Entity.fieldKeys(" name, ,code ") == ["name", "code"])
    }
}
