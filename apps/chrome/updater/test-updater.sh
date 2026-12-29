#!/usr/bin/env bash
set -euo pipefail

DIR="$(dirname "$(realpath "$0")")"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Compile the real updater operations with a synthetic entrypoint and no host install.
sed '/^let args = Array(CommandLine.arguments.dropFirst())/,$d' \
  "${1:-$DIR/CubbyCaptureUpdater.swift}" > "$TMP/main.swift"
cat >> "$TMP/main.swift" <<'SWIFT'

func expect(_ condition: Bool, _ message: String) throws {
    if !condition { throw UpdaterError(message: message) }
}

func makeExtension(_ name: String, version: String) throws -> URL {
    let directory = UpdaterConfig.supportDir.appendingPathComponent(name)
    let wasm = directory.appendingPathComponent("wasm")
    try FileManager.default.createDirectory(at: wasm, withIntermediateDirectories: true)
    let manifest = ExtensionManifest(version: version, key: UpdaterConfig.expectedManifestKey)
    try JSONEncoder().encode(manifest).write(to: directory.appendingPathComponent("manifest.json"))
    try Data([1]).write(to: wasm.appendingPathComponent("cubby_capture_bg.wasm"))
    return directory
}

func fetchSyntheticRelease(
    _ version: String,
    force: Bool = false,
    duringMetadata: () throws -> Void = {},
    duringArchive: () throws -> Void = {}
) throws -> NativeResponse {
    let directory = try makeExtension("fixture-" + version, version: version)
    let zip = directory.appendingPathExtension("zip")
    try runProcess("/usr/bin/ditto", args: ["-ck", directory.path, zip.path])
    let archive = try Data(contentsOf: zip)
    let metadata = try JSONEncoder().encode(
        ReleasePayload(version: version, commit: "synthetic", sha256: sha256Hex(archive),
                       size: archive.count, assetName: "synthetic.zip")
    )
    return try fetchRelease(reset: force) { url, destination in
        if url.contains("/latest.json?") {
            try duringMetadata()
            try metadata.write(to: destination)
        } else {
            try duringArchive()
            try archive.write(to: destination)
        }
    }
}

func expectStale(_ fetch: () throws -> NativeResponse) throws {
    do {
        _ = try fetch()
    } catch let error as UpdaterError where error.message.contains("changed while checking") {
        return
    }
    throw UpdaterError(message: "A stale download was allowed to replace the stage.")
}

func checkStage(_ version: String, source: String) throws {
    let state = readStateLocked()
    let staged = try validateExtensionDir(UpdaterConfig.stagingDir)
    try expect(staged == version && state.stagedVersion == version && state.stagedSource == source,
               "Expected staged \(source) version \(version), found \(staged).")
}

do {
    switch CommandLine.arguments[1] {
    case "intervening-local":
        let local = try makeExtension("dev", version: "4")
        try expectStale {
            try fetchSyntheticRelease("5", duringArchive: {
                _ = try stageLocalDirectory(local.path)
            })
        }
        try checkStage("4", source: "dev")
    case "intervening-reset":
        _ = try fetchSyntheticRelease("2")
        let installed = handleCommand("activate")
        try expect(installed.status == "activated", "Could not activate the starting release.")
        let local = try makeExtension("dev", version: "4")
        try expectStale {
            try fetchSyntheticRelease("5", force: true, duringArchive: {
                _ = try stageLocalDirectory(local.path)
            })
        }
        try checkStage("4", source: "dev")
        let reset = try fetchSyntheticRelease("3", force: true)
        let version = try validateExtensionDir(UpdaterConfig.extensionDir)
        try expect(reset.status == "activated" && reset.source == "release" && reset.releaseFloor == "3"
                   && reset.latestKnownRelease == "3" && reset.stagedVersion == nil && version == "3",
                   "Explicit reset did not activate the downloaded release.")
        try expect(!FileManager.default.fileExists(atPath: UpdaterConfig.stagingDir.path),
                   "A successful reset left a stale stage on disk.")
    case "intervening-release":
        try expectStale {
            try fetchSyntheticRelease("5", duringArchive: {
                _ = try fetchSyntheticRelease("6")
            })
        }
        try checkStage("6", source: "release")
        _ = try fetchSyntheticRelease("4", duringArchive: {
            throw UpdaterError(message: "Downloaded a release older than the current stage.")
        })
        try checkStage("6", source: "release")
        _ = try fetchSyntheticRelease("7")
        try checkStage("7", source: "release")
    case "stale-metadata":
        let local = try makeExtension("dev", version: "7")
        _ = try stageLocalDirectory(local.path, activate: true)
        let older = try fetchSyntheticRelease("5", duringMetadata: {
            let newer = try fetchSyntheticRelease("6")
            try expect(newer.latestKnownRelease == "6", "Did not record the newer check.")
        })
        try expect(older.latestKnownRelease == "6", "The stale metadata regressed the latest known release.")
        let sequential = try fetchSyntheticRelease("4")
        try expect(sequential.latestKnownRelease == "4", "A fresh check missed a change in the release pointer.")
    case "reset-with-newer-metadata":
        let local = try makeExtension("dev", version: "7")
        _ = try stageLocalDirectory(local.path, activate: true)
        let reset = try fetchSyntheticRelease("5", force: true, duringArchive: {
            let checked = try fetchSyntheticRelease("6")
            try expect(checked.status == "held_local" && checked.latestKnownRelease == "6",
                       "Concurrent check did not record the newer release.")
        })
        let version = try validateExtensionDir(UpdaterConfig.extensionDir)
        try expect(reset.status == "activated" && reset.source == "release" && reset.releaseFloor == "5"
                   && reset.stagedVersion == nil && version == "5",
                   "Explicit reset did not install its selected release and reset the floor.")
        try expect(reset.latestKnownRelease == "6" && readStateLocked().latestKnownRelease == "6",
                   "The reset regressed the release metadata recorded by the concurrent check.")
    case "failed-stage-publish":
        let local = try makeExtension("dev", version: "4")
        _ = try stageLocalDirectory(local.path)
        let next = try makeExtension("next", version: "5")
        // Block the atomic state-file write after the replacement is prepared.
        let fm = FileManager.default
        try fm.removeItem(at: UpdaterConfig.stateFile)
        try fm.createDirectory(atPath: UpdaterConfig.stateFile.path, withIntermediateDirectories: false)
        let attempted = try? stageLocalDirectory(next.path)
        try expect(attempted == nil, "Staging succeeded with a blocked state file.")
        let remaining = try validateExtensionDir(UpdaterConfig.stagingDir)
        try expect(remaining == "4", "A failed stage write discarded the previous local build.")
    default:
        throw UpdaterError(message: "Unknown test case.")
    }
    print("PASS \(CommandLine.arguments[1])")
} catch {
    fputs("FAIL \(CommandLine.arguments[1]): \(error.localizedDescription)\n", stderr)
    exit(1)
}
SWIFT

swiftc "$TMP/main.swift" -o "$TMP/test-updater"
result=0
for scenario in intervening-local intervening-reset intervening-release stale-metadata reset-with-newer-metadata failed-stage-publish; do
  CUBBY_UPDATER_SUPPORT_DIR="$TMP/$scenario" "$TMP/test-updater" "$scenario" || result=1
done
exit "$result"
