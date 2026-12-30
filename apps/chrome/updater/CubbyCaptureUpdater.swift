import CryptoKit
import Darwin
import Foundation

// MARK: - Constants

enum UpdaterConfig {
    static let hostName = "com.cubby.capture.updater"
    static let extensionId = "cpeohldannbiblflkbicnleahmbofmbk"
    static let expectedManifestKey =
        "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAn5IO+4xJ9d6VFCCZjdWAu6bvEzZGNeoAbI5JgZ8a5gLO2qHEq5TeFZUXciQEsH+8D81SxTlv3TpDBtSJ54DWnl3iqaYZZ2H7Aq34KJlraC5mrbU5F9MGJfxYTJz0bw+EUXVY6pGqRBYIhcipHhpoUsyGXBnUeYvP9AVH2iWfgfxpoJ0uDpJKNAWeIli20eiqM5GeLu2IMXMj2eFPFnpjiBlsiNeqzNnJLM22kxuDS6MsWJhfXiF+uvLfFgcmsNhHgETuciZo5QsGxQzq/vWD+x0mXyORj4gGc3rvhkBy96xZ5YPWVI/C5CDeq4BwRFISKBFntZ4H5FHbuo6x4Z5PawIDAQAB"
    static let releaseBaseURL =
        "https://github.com/nickysemenza/cubby/releases/download/chrome-latest"

    static var supportDir: URL {
        if let override = ProcessInfo.processInfo.environment["CUBBY_UPDATER_SUPPORT_DIR"],
           !override.isEmpty
        {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Cubby Capture", isDirectory: true)
    }

    static var extensionDir: URL { supportDir.appendingPathComponent("Extension", isDirectory: true) }
    static var stagingDir: URL { supportDir.appendingPathComponent("Staging", isDirectory: true) }
    static var stateFile: URL { supportDir.appendingPathComponent("state.json", isDirectory: false) }
    static var lockFile: URL { supportDir.appendingPathComponent("update.lock", isDirectory: false) }
    static var chromeHostManifest: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(
                "Library/Application Support/Google/Chrome/NativeMessagingHosts/\(hostName).json",
                isDirectory: false
            )
    }
}

// MARK: - Models

struct ReleasePayload: Codable {
    let version: String
    let commit: String
    let sha256: String
    let size: Int
    let assetName: String
}

struct UpdaterState: Codable {
    var source: String  // "release" | "dev"
    var installedVersion: String
    var releaseFloor: String
    var latestKnownRelease: String?
    var stagedVersion: String?
    var stagedSource: String?
    // Optional for state files written by earlier updater versions.
    var installRevision: UUID?
    var metadataRevision: UUID?
}

struct NativeRequest: Codable {
    let cmd: String
}

struct NativeResponse: Codable {
    var ok: Bool
    var status: String?
    var message: String?
    var installedVersion: String?
    var source: String?
    var releaseFloor: String?
    var stagedVersion: String?
    var latestKnownRelease: String?
    var extensionPath: String?
}

struct ExtensionManifest: Codable {
    let version: String
    let key: String?
}

struct UpdaterError: Error, LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

// MARK: - Helpers

func parseChromeVersion(_ raw: String) -> [Int]? {
    let parts = raw.split(separator: ".", omittingEmptySubsequences: false)
    guard (1...4).contains(parts.count) else { return nil }
    var out: [Int] = []
    for part in parts {
        guard !part.isEmpty, part.count <= 5, part.allSatisfy(\.isNumber),
              let n = Int(part), (0...65_535).contains(n)
        else { return nil }
        out.append(n)
    }
    while out.count < 4 { out.append(0) }
    return out
}

func compareVersions(_ a: String, _ b: String) -> Int {
    guard let va = parseChromeVersion(a), let vb = parseChromeVersion(b) else { return 0 }
    for i in 0..<4 where va[i] != vb[i] {
        return va[i] < vb[i] ? -1 : 1
    }
    return 0
}

func maxVersion(_ versions: [String]) -> String {
    versions.reduce("0.0.0.0") { compareVersions($1, $0) > 0 ? $1 : $0 }
}

func withUpdateLock<T>(_ body: () throws -> T) throws -> T {
    try FileManager.default.createDirectory(
        at: UpdaterConfig.supportDir,
        withIntermediateDirectories: true
    )
    let fd = open(UpdaterConfig.lockFile.path, O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else { throw UpdaterError(message: "Could not open update.lock (errno \(errno)).") }
    defer {
        flock(fd, LOCK_UN)
        close(fd)
    }
    guard flock(fd, LOCK_EX) == 0 else {
        throw UpdaterError(message: "Could not lock update.lock (errno \(errno)).")
    }
    return try body()
}

func runProcess(_ path: String, args: [String]) throws {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: path)
    proc.arguments = args
    let errPipe = Pipe()
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = errPipe
    try proc.run()
    let stderr = errPipe.fileHandleForReading.readDataToEndOfFile()
    proc.waitUntilExit()
    if proc.terminationStatus != 0 {
        let err = String(data: stderr, encoding: .utf8) ?? ""
        throw UpdaterError(message: "\(path) failed (\(proc.terminationStatus)): \(err.trimmingCharacters(in: .whitespacesAndNewlines))")
    }
}

func download(url: String, to dest: URL) throws {
    try runProcess("/usr/bin/curl", args: ["-fsSL", "--max-time", "60", url, "-o", dest.path])
}

func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

func validateExtensionDir(_ dir: URL, expectedVersion: String? = nil) throws -> String {
    let fm = FileManager.default
    let manifestData = try Data(contentsOf: dir.appendingPathComponent("manifest.json"))
    let manifest = try JSONDecoder().decode(ExtensionManifest.self, from: manifestData)
    guard manifest.key == UpdaterConfig.expectedManifestKey else {
        throw UpdaterError(message: "Extension manifest key mismatch.")
    }
    guard parseChromeVersion(manifest.version) != nil else {
        throw UpdaterError(message: "Invalid manifest version.")
    }
    if let expected = expectedVersion, manifest.version != expected {
        throw UpdaterError(message: "Manifest version \(manifest.version) did not match \(expected).")
    }
    guard fm.fileExists(atPath: dir.appendingPathComponent("wasm/cubby_capture_bg.wasm").path) else {
        throw UpdaterError(message: "Missing packaged WASM module.")
    }
    return manifest.version
}

// MARK: - State

func readStateLocked() -> UpdaterState {
    let installed = try? validateExtensionDir(UpdaterConfig.extensionDir)
    if let data = try? Data(contentsOf: UpdaterConfig.stateFile),
       var existing = try? JSONDecoder().decode(UpdaterState.self, from: data)
    {
        if let installed { existing.installedVersion = installed }
        return existing
    }
    let ver = installed ?? "0.0.0.0"
    return UpdaterState(
        source: "release",
        installedVersion: ver,
        releaseFloor: ver,
        latestKnownRelease: nil,
        stagedVersion: nil,
        stagedSource: nil
    )
}

func writeStateLocked(_ state: UpdaterState) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(state).write(to: UpdaterConfig.stateFile, options: .atomic)
}

func statusResponse(_ state: UpdaterState, status: String, message: String? = nil) -> NativeResponse {
    NativeResponse(
        ok: true,
        status: status,
        message: message,
        installedVersion: state.installedVersion == "0.0.0.0" ? nil : state.installedVersion,
        source: state.source,
        releaseFloor: state.releaseFloor == "0.0.0.0" ? nil : state.releaseFloor,
        stagedVersion: state.stagedVersion,
        latestKnownRelease: state.latestKnownRelease,
        extensionPath: UpdaterConfig.extensionDir.path
    )
}

// MARK: - Core Operations

func fetchRelease(
    reset: Bool,
    downloadRelease: (String, URL) throws -> Void = download
) throws -> NativeResponse {
    let fm = FileManager.default
    // Downloads leave the lock free for other checks, local stages and activation.
    let start = try withUpdateLock { readStateLocked() }
    let tmpBase = UpdaterConfig.supportDir.appendingPathComponent("tmp-\(UUID().uuidString)", isDirectory: true)
    try fm.createDirectory(at: tmpBase, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmpBase) }

    let metaURL = tmpBase.appendingPathComponent("latest.json")
    // GitHub can cache a redirect to the previous asset after latest.json is replaced.
    // Refresh the moving pointer only. Archives are addressed by their SHA-256.
    let checkTime = Int(Date().timeIntervalSince1970)
    try downloadRelease("\(UpdaterConfig.releaseBaseURL)/latest.json?check=\(checkTime)", metaURL)
    let release = try JSONDecoder().decode(ReleasePayload.self, from: Data(contentsOf: metaURL))
    guard parseChromeVersion(release.version) != nil else {
        throw UpdaterError(message: "Invalid release version: \(release.version)")
    }

    let early: NativeResponse? = try withUpdateLock {
        var state = readStateLocked()
        try requireInstallRevision(start.installRevision, in: state)
        // A slower check must not lower a release version observed while it was downloading.
        if state.metadataRevision == start.metadataRevision ||
            compareVersions(release.version, state.latestKnownRelease ?? "0.0.0.0") > 0
        {
            state.latestKnownRelease = release.version
            state.metadataRevision = UUID()
            try writeStateLocked(state)
        }

        if !reset {
            let floor = state.source == "dev"
                ? state.releaseFloor
                : maxVersion([state.installedVersion, state.releaseFloor])
            if floor != "0.0.0.0", compareVersions(release.version, floor) <= 0 {
                return statusResponse(state, status: state.source == "dev" ? "held_local" : "up_to_date")
            }
            if state.stagedSource == "release",
               let stagedVersion = state.stagedVersion,
               compareVersions(stagedVersion, release.version) >= 0,
               (try? validateExtensionDir(UpdaterConfig.stagingDir, expectedVersion: stagedVersion)) != nil
            {
                return statusResponse(state, status: "staged")
            }
        }
        return nil
    }
    if let early { return early }

    let zipURL = tmpBase.appendingPathComponent(release.assetName)
    let extractDir = tmpBase.appendingPathComponent("extracted", isDirectory: true)
    try downloadRelease("\(UpdaterConfig.releaseBaseURL)/\(release.assetName)", zipURL)

    let archiveBytes = try Data(contentsOf: zipURL)
    guard archiveBytes.count == release.size, sha256Hex(archiveBytes) == release.sha256 else {
        throw UpdaterError(message: "Downloaded archive failed integrity check.")
    }
    try fm.createDirectory(at: extractDir, withIntermediateDirectories: true)
    try runProcess("/usr/bin/ditto", args: ["-xk", "--noqtn", zipURL.path, extractDir.path])
    let version = try validateExtensionDir(extractDir, expectedVersion: release.version)

    return try withUpdateLock {
        var state = readStateLocked()
        try requireInstallRevision(start.installRevision, in: state)
        state.installRevision = UUID()
        if reset {
            state.source = "release"
            state.installedVersion = version
            state.releaseFloor = version
            state.stagedVersion = nil
            state.stagedSource = nil
            try replaceDirectoryLocked(UpdaterConfig.extensionDir, with: extractDir, saving: state)
            try? fm.removeItem(at: UpdaterConfig.stagingDir)
            return statusResponse(state, status: "activated")
        }
        state.stagedVersion = version
        state.stagedSource = "release"
        try replaceDirectoryLocked(UpdaterConfig.stagingDir, with: extractDir, saving: state)
        return statusResponse(state, status: "staged")
    }
}

func requireInstallRevision(_ revision: UUID?, in state: UpdaterState) throws {
    guard state.installRevision == revision else {
        throw UpdaterError(message: "An update changed while checking for a release. Retry to use the current state.")
    }
}

func replaceDirectoryLocked(_ destination: URL, with incoming: URL, saving state: UpdaterState) throws {
    let fm = FileManager.default
    let replacing = fm.fileExists(atPath: destination.path)
    func swapDirectories() throws {
        let rc = renameatx_np(AT_FDCWD, incoming.path, AT_FDCWD, destination.path, UInt32(RENAME_SWAP))
        guard rc == 0 else {
            throw UpdaterError(message: "Atomic directory swap failed (errno \(errno)).")
        }
    }
    if replacing {
        try swapDirectories()
    } else {
        try fm.moveItem(at: incoming, to: destination)
    }
    do {
        try writeStateLocked(state)
    } catch {
        // Restore the previous contents if the state file could not be committed.
        if replacing {
            try swapDirectories()
        } else {
            try fm.moveItem(at: destination, to: incoming)
        }
        throw error
    }
    if replacing { try? fm.removeItem(at: incoming) }
}

func activateStagedLocked() throws -> NativeResponse {
    let fm = FileManager.default
    var state = readStateLocked()
    guard let stagedVer = state.stagedVersion,
          let stagedSource = state.stagedSource,
          fm.fileExists(atPath: UpdaterConfig.stagingDir.appendingPathComponent("manifest.json").path)
    else {
        state.stagedVersion = nil
        state.stagedSource = nil
        try writeStateLocked(state)
        return statusResponse(state, status: "nothing_staged")
    }

    let version = try validateExtensionDir(UpdaterConfig.stagingDir, expectedVersion: stagedVer)
    state.source = stagedSource
    state.installedVersion = version
    state.releaseFloor = stagedSource == "release"
        ? maxVersion([state.releaseFloor, version])
        : maxVersion([state.releaseFloor, version, state.latestKnownRelease ?? "0.0.0.0"])
    state.stagedVersion = nil
    state.stagedSource = nil
    state.installRevision = UUID()
    try replaceDirectoryLocked(UpdaterConfig.extensionDir, with: UpdaterConfig.stagingDir, saving: state)
    return statusResponse(state, status: "activated")
}

func stageLocalDirectory(_ dirPath: String, activate: Bool = false) throws -> NativeResponse {
    let fm = FileManager.default
    let srcURL = URL(fileURLWithPath: dirPath, isDirectory: true)
    let version = try validateExtensionDir(srcURL)

    return try withUpdateLock {
        var state = readStateLocked()
        let tmpCopy = UpdaterConfig.supportDir.appendingPathComponent("tmp-dev-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: tmpCopy) }
        try fm.copyItem(at: srcURL, to: tmpCopy)

        state.releaseFloor = maxVersion([
            state.releaseFloor,
            version,
            state.installedVersion,
            state.latestKnownRelease ?? "0.0.0.0",
        ])
        state.stagedVersion = version
        state.stagedSource = "dev"
        state.installRevision = UUID()
        try replaceDirectoryLocked(UpdaterConfig.stagingDir, with: tmpCopy, saving: state)
        if activate { return try activateStagedLocked() }
        return statusResponse(state, status: "staged")
    }
}

func handleCommand(_ cmd: String) -> NativeResponse {
    do {
        switch cmd {
        case "status":
            return try withUpdateLock { statusResponse(readStateLocked(), status: "ok") }
        case "check":
            return try fetchRelease(reset: false)
        case "activate":
            return try withUpdateLock { try activateStagedLocked() }
        case "reset_to_release":
            return try fetchRelease(reset: true)
        default:
            return NativeResponse(ok: false, message: "Unknown command: \(cmd)")
        }
    } catch {
        return NativeResponse(ok: false, message: error.localizedDescription)
    }
}

func installNativeHostManifest(binaryPath: String) throws {
    let manifestURL = UpdaterConfig.chromeHostManifest
    try FileManager.default.createDirectory(
        at: manifestURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
    )
    let manifest: [String: Any] = [
        "name": UpdaterConfig.hostName,
        "description": "Cubby Capture extension updater",
        "path": binaryPath,
        "type": "stdio",
        "allowed_origins": ["chrome-extension://\(UpdaterConfig.extensionId)/"],
    ]
    let data = try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys])
    try data.write(to: manifestURL, options: .atomic)
}

// MARK: - Native Messaging & CLI Entrypoint

func readExactly(_ count: Int, from handle: FileHandle) throws -> Data? {
    var data = Data()
    while data.count < count {
        guard let chunk = try handle.read(upToCount: count - data.count), !chunk.isEmpty else {
            return nil
        }
        data.append(chunk)
    }
    return data
}

func runNativeMessagingHost() {
    let stdin = FileHandle.standardInput
    let stdout = FileHandle.standardOutput
    guard let lenData = try? readExactly(4, from: stdin) else { return }
    let msgLen = lenData.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self).littleEndian }
    guard msgLen > 0, msgLen <= 64 * 1024,
          let payload = try? readExactly(Int(msgLen), from: stdin)
    else { return }

    let response: NativeResponse
    if let req = try? JSONDecoder().decode(NativeRequest.self, from: payload) {
        response = handleCommand(req.cmd)
    } else {
        response = NativeResponse(ok: false, message: "Invalid native request JSON.")
    }

    guard let outBytes = try? JSONEncoder().encode(response) else { return }
    var outLen = UInt32(outBytes.count).littleEndian
    stdout.write(Data(bytes: &outLen, count: 4))
    stdout.write(outBytes)
}

func printResponseAndExit(_ res: NativeResponse) -> Never {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    if let data = try? encoder.encode(res), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
    exit(res.ok ? 0 : 1)
}

let args = Array(CommandLine.arguments.dropFirst())
if args.contains("--native-host") || args.contains(where: { $0.hasPrefix("chrome-extension://") }) {
    runNativeMessagingHost()
} else if let idx = args.firstIndex(of: "--stage-local"), idx + 1 < args.count {
    do {
        printResponseAndExit(try stageLocalDirectory(args[idx + 1], activate: args.contains("--activate")))
    } catch {
        printResponseAndExit(NativeResponse(ok: false, message: error.localizedDescription))
    }
} else if args.contains("--install-host") {
    let binary = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().path
    do {
        try installNativeHostManifest(binaryPath: binary)
        printResponseAndExit(NativeResponse(ok: true, status: "installed", extensionPath: UpdaterConfig.extensionDir.path))
    } catch {
        printResponseAndExit(NativeResponse(ok: false, message: error.localizedDescription))
    }
} else if let cliIdx = args.firstIndex(of: "--cli"), cliIdx + 1 < args.count {
    printResponseAndExit(handleCommand(args[cliIdx + 1]))
} else {
    fputs("Usage: cubby-capture-updater [--install-host | --cli <status|check|activate|reset_to_release> | --stage-local <dir> [--activate]]\n", stderr)
    exit(2)
}
