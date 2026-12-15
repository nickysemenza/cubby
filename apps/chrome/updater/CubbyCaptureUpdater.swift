import CryptoKit
import Darwin
import Foundation

// MARK: - Pinned Identity & Constants

enum UpdaterConfig {
    static let updaterVersion = 1
    static let hostName = "com.cubby.capture.updater"
    static let extensionId = "cpeohldannbiblflkbicnleahmbofmbk"
    static let expectedManifestKey =
        "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAn5IO+4xJ9d6VFCCZjdWAu6bvEzZGNeoAbI5JgZ8a5gLO2qHEq5TeFZUXciQEsH+8D81SxTlv3TpDBtSJ54DWnl3iqaYZZ2H7Aq34KJlraC5mrbU5F9MGJfxYTJz0bw+EUXVY6pGqRBYIhcipHhpoUsyGXBnUeYvP9AVH2iWfgfxpoJ0uDpJKNAWeIli20eiqM5GeLu2IMXMj2eFPFnpjiBlsiNeqzNnJLM22kxuDS6MsWJhfXiF+uvLfFgcmsNhHgETuciZo5QsGxQzq/vWD+x0mXyORj4gGc3rvhkBy96xZ5YPWVI/C5CDeq4BwRFISKBFntZ4H5FHbuo6x4Z5PawIDAQAB"
    static let releasePublicKeyBase64 = "g6fXx+d86BsnoXoSG+SnwLqA1dGtaz9JX9MxT4vISL0="
    static let releaseBaseURL =
        "https://github.com/nickysemenza/cubby/releases/download/chrome-latest"
    static let maxArchiveBytes = 25 * 1024 * 1024
    static let allowedDownloadHosts: Set<String> = [
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com",
    ]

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
    static var previousDir: URL { supportDir.appendingPathComponent("Previous", isDirectory: true) }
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

struct SignedReleaseEnvelope: Codable {
    let payload: String
    let signature: String
}

struct ReleasePayload: Codable {
    let version: String
    let commit: String
    let sha256: String
    let size: Int
    let assetName: String
    let minimumUpdaterVersion: Int
}

struct StagedCandidate: Codable {
    let source: String  // "release" | "dev"
    let version: String
    let buildId: String
    let sha256: String?
    let stagedAt: String
}

struct UpdaterState: Codable {
    var source: String  // "release" | "dev"
    var installedVersion: String
    var installedBuildId: String
    var releaseFloor: String
    var holdLocal: Bool
    var latestKnownRelease: String?
    var staged: StagedCandidate?
    var previousVersion: String?
    var previousSource: String?
    var previousBuildId: String?
    var lastCheckedAt: String?
    var lastActivatedAt: String?
}

struct NativeRequest: Codable {
    let cmd: String
    let hold: Bool?
    let expectedBuildId: String?
    let expectedSha256: String?
}

struct NativeResponse: Codable {
    var ok: Bool
    var updaterVersion: Int = UpdaterConfig.updaterVersion
    var status: String?
    var message: String?
    var installedVersion: String?
    var installedBuildId: String?
    var source: String?
    var releaseFloor: String?
    var holdLocal: Bool?
    var stagedVersion: String?
    var stagedSource: String?
    var stagedBuildId: String?
    var stagedSha256: String?
    var latestKnownRelease: String?
    var hasPrevious: Bool?
    var extensionPath: String?
}

struct ExtensionManifestCheck: Codable {
    let version: String
    let key: String?
}

struct BuildInfoCheck: Codable {
    let version: String
    let buildId: String
}

enum UpdaterError: Error, LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self {
        case .message(let text): return text
        }
    }
}

// MARK: - Version Comparison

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
    for i in 0..<4 {
        if va[i] < vb[i] { return -1 }
        if va[i] > vb[i] { return 1 }
    }
    return 0
}

func maxVersion(_ versions: [String]) -> String {
    versions.reduce("0.0.0.0") { acc, next in
        compareVersions(next, acc) > 0 ? next : acc
    }
}

func isoNow() -> String {
    ISO8601DateFormatter().string(from: Date())
}

// MARK: - File Locking & Safe Networking

func withUpdateLock<T>(_ body: () throws -> T) throws -> T {
    try FileManager.default.createDirectory(
        at: UpdaterConfig.supportDir,
        withIntermediateDirectories: true
    )
    let fd = open(UpdaterConfig.lockFile.path, O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else {
        throw UpdaterError.message("Could not open update.lock (errno \(errno)).")
    }
    defer {
        flock(fd, LOCK_UN)
        close(fd)
    }
    guard flock(fd, LOCK_EX) == 0 else {
        throw UpdaterError.message("Could not lock update.lock (errno \(errno)).")
    }
    return try body()
}

final class PinnedRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let url = request.url,
              url.scheme == "https",
              let host = url.host?.lowercased(),
              UpdaterConfig.allowedDownloadHosts.contains(host)
        else {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }
}

func fetchBytes(from urlString: String, maxBytes: Int) throws -> Data {
    guard let url = URL(string: urlString),
          url.scheme == "https",
          let host = url.host?.lowercased(),
          UpdaterConfig.allowedDownloadHosts.contains(host)
    else {
        throw UpdaterError.message("Refused non-allowlisted download URL.")
    }
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForRequest = 20
    config.timeoutIntervalForResource = 60
    let delegate = PinnedRedirectDelegate()
    let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }

    var req = URLRequest(url: url)
    req.cachePolicy = .reloadIgnoringLocalCacheData
    req.setValue(
        "CubbyCaptureUpdater/\(UpdaterConfig.updaterVersion)",
        forHTTPHeaderField: "User-Agent"
    )

    let sem = DispatchSemaphore(value: 0)
    var resultData: Data?
    var resultResp: URLResponse?
    var resultErr: Error?

    let task = session.dataTask(with: req) { data, resp, err in
        resultData = data
        resultResp = resp
        resultErr = err
        sem.signal()
    }
    task.resume()
    sem.wait()

    if let err = resultErr {
        throw UpdaterError.message("Network error: \(err.localizedDescription)")
    }
    guard let http = resultResp as? HTTPURLResponse, (200...299).contains(http.statusCode),
          let data = resultData
    else {
        let code = (resultResp as? HTTPURLResponse)?.statusCode ?? 0
        throw UpdaterError.message("Download failed with HTTP \(code).")
    }
    guard data.count <= maxBytes else {
        throw UpdaterError.message("Download exceeded size limit.")
    }
    return data
}

// MARK: - Crypto & Archive Verification

func verifySignedRelease(_ rawJSON: Data) throws -> ReleasePayload {
    let envelope = try JSONDecoder().decode(SignedReleaseEnvelope.self, from: rawJSON)
    guard let pubBytes = Data(base64Encoded: UpdaterConfig.releasePublicKeyBase64),
          let sigBytes = Data(base64Encoded: envelope.signature)
    else {
        throw UpdaterError.message("Malformed Ed25519 key or signature.")
    }
    let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: pubBytes)
    let payloadData = Data(envelope.payload.utf8)
    guard publicKey.isValidSignature(sigBytes, for: payloadData) else {
        throw UpdaterError.message("Release signature verification failed.")
    }
    let payload = try JSONDecoder().decode(ReleasePayload.self, from: payloadData)
    guard parseChromeVersion(payload.version) != nil else {
        throw UpdaterError.message("Invalid release version: \(payload.version)")
    }
    guard payload.commit.count == 40, payload.commit.allSatisfy({ $0.isHexDigit }) else {
        throw UpdaterError.message("Invalid commit hash.")
    }
    guard payload.sha256.count == 64, payload.sha256.allSatisfy({ $0.isHexDigit }) else {
        throw UpdaterError.message("Invalid archive sha256.")
    }
    guard payload.size > 0, payload.size <= UpdaterConfig.maxArchiveBytes else {
        throw UpdaterError.message("Archive size out of bounds.")
    }
    guard payload.assetName == "cubby-capture-\(payload.sha256).zip" else {
        throw UpdaterError.message("Unexpected archive filename.")
    }
    guard payload.minimumUpdaterVersion <= UpdaterConfig.updaterVersion else {
        throw UpdaterError.message("A newer updater binary is required; re-run install.sh.")
    }
    return payload
}

func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

func runProcess(_ path: String, args: [String]) throws -> String {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: path)
    proc.arguments = args
    let out = Pipe()
    let err = Pipe()
    proc.standardOutput = out
    proc.standardError = err
    try proc.run()
    proc.waitUntilExit()
    let outStr =
        String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    if proc.terminationStatus != 0 {
        let errStr =
            String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        throw UpdaterError.message("Process \(path) failed (\(proc.terminationStatus)): \(errStr)")
    }
    return outStr
}

func verifyZipEntriesBeforeExtract(zipURL: URL) throws {
    let listing = try runProcess("/usr/bin/zipinfo", args: ["-l", zipURL.path])
    for line in listing.split(separator: "\n") {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("Archive:") || trimmed.hasPrefix("Zip file size:")
            || trimmed.hasSuffix("uncompressed")
        {
            continue
        }
        if trimmed.hasPrefix("l") {
            throw UpdaterError.message("Refused archive containing symlink entry.")
        }
    }
    let names = try runProcess("/usr/bin/zipinfo", args: ["-1", zipURL.path])
    for rawName in names.split(separator: "\n") {
        let name = String(rawName)
        if name.hasPrefix("/") || name.contains("..") || name.contains("\\") {
            throw UpdaterError.message("Refused unsafe path in archive: \(name)")
        }
    }
}

func validateExtensionTree(
    at dir: URL,
    expectedVersion: String?,
    expectedBuildId: String? = nil,
    requireReleaseBuild: Bool = false
) throws -> (version: String, buildId: String) {
    let fm = FileManager.default
    let canonicalRoot = dir.resolvingSymlinksInPath().path
    guard let enumerator = fm.enumerator(
        at: dir,
        includingPropertiesForKeys: [.isSymbolicLinkKey],
        options: []
    ) else {
        throw UpdaterError.message("Could not inspect extracted extension directory.")
    }
    for case let item as URL in enumerator {
        var st = stat()
        guard lstat(item.path, &st) == 0 else {
            throw UpdaterError.message("Could not stat extracted entry.")
        }
        if (st.st_mode & S_IFMT) == S_IFLNK {
            throw UpdaterError.message("Refused symlink inside extension directory.")
        }
        let resolved = item.resolvingSymlinksInPath().path
        if resolved != canonicalRoot && !resolved.hasPrefix(canonicalRoot + "/") {
            throw UpdaterError.message("Extracted file escaped staging directory.")
        }
    }

    let manifestData = try Data(contentsOf: dir.appendingPathComponent("manifest.json"))
    let manifest = try JSONDecoder().decode(ExtensionManifestCheck.self, from: manifestData)
    guard manifest.key == UpdaterConfig.expectedManifestKey else {
        throw UpdaterError.message("Extension manifest key mismatch.")
    }
    guard parseChromeVersion(manifest.version) != nil else {
        throw UpdaterError.message("Invalid manifest version.")
    }
    if let expected = expectedVersion, manifest.version != expected {
        throw UpdaterError.message(
            "Manifest version \(manifest.version) did not match signed \(expected)."
        )
    }
    let wasmPath = dir.appendingPathComponent("wasm/cubby_capture_bg.wasm")
    guard fm.fileExists(atPath: wasmPath.path) else {
        throw UpdaterError.message("Missing packaged WASM module.")
    }
    if requireReleaseBuild {
        let originsText = try String(
            contentsOf: dir.appendingPathComponent("capture-origins.js"),
            encoding: .utf8
        )
        guard originsText.contains("export const ALLOW_LOCAL_ORIGINS = false;"),
              originsText.contains("export const UPDATER_ENABLED = true;")
        else {
            throw UpdaterError.message("Staged directory is not a release build.")
        }
    }
    let buildInfoURL = dir.appendingPathComponent("build-info.json")
    let resolvedBuildId: String
    if let infoData = try? Data(contentsOf: buildInfoURL),
       let info = try? JSONDecoder().decode(BuildInfoCheck.self, from: infoData)
    {
        guard info.version == manifest.version, !info.buildId.isEmpty else {
            throw UpdaterError.message("Extension build-info.json does not match manifest.")
        }
        resolvedBuildId = info.buildId
    } else if requireReleaseBuild || expectedBuildId != nil {
        throw UpdaterError.message("Missing build-info.json in staged directory.")
    } else {
        resolvedBuildId = manifest.version
    }
    if let expectedBuildId, resolvedBuildId != expectedBuildId {
        throw UpdaterError.message(
            "Staged buildId \(resolvedBuildId) did not match expected \(expectedBuildId)."
        )
    }
    return (manifest.version, resolvedBuildId)
}

// MARK: - State Management

func readStateLocked() -> UpdaterState? {
    guard let data = try? Data(contentsOf: UpdaterConfig.stateFile) else { return nil }
    return try? JSONDecoder().decode(UpdaterState.self, from: data)
}

func writeStateLocked(_ state: UpdaterState) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try encoder.encode(state)
    try data.write(to: UpdaterConfig.stateFile, options: .atomic)
}

func currentInstalledInfo() -> (version: String, buildId: String)? {
    let dir = UpdaterConfig.extensionDir
    guard FileManager.default.fileExists(atPath: dir.appendingPathComponent("manifest.json").path)
    else {
        return nil
    }
    return try? validateExtensionTree(at: dir, expectedVersion: nil)
}

func ensureStateInitializedLocked() throws -> UpdaterState {
    let installed = currentInstalledInfo()
    if var existing = readStateLocked() {
        if let installed {
            existing.installedVersion = installed.version
            existing.installedBuildId = installed.buildId
        }
        return existing
    }
    if let installed {
        let state = UpdaterState(
            source: "release",
            installedVersion: installed.version,
            installedBuildId: installed.buildId,
            releaseFloor: installed.version,
            holdLocal: false,
            latestKnownRelease: nil,
            staged: nil,
            previousVersion: nil,
            lastCheckedAt: nil,
            lastActivatedAt: nil
        )
        try writeStateLocked(state)
        return state
    }
    return UpdaterState(
        source: "release",
        installedVersion: "0.0.0.0",
        installedBuildId: "",
        releaseFloor: "0.0.0.0",
        holdLocal: false,
        latestKnownRelease: nil,
        staged: nil,
        previousVersion: nil,
        lastCheckedAt: nil,
        lastActivatedAt: nil
    )
}

func statusResponse(_ state: UpdaterState, status: String, message: String? = nil) -> NativeResponse
{
    let hasPrev = FileManager.default.fileExists(
        atPath: UpdaterConfig.previousDir.appendingPathComponent("manifest.json").path
    )
    return NativeResponse(
        ok: true,
        status: status,
        message: message,
        installedVersion: state.installedVersion == "0.0.0.0" ? nil : state.installedVersion,
        installedBuildId: state.installedBuildId.isEmpty ? nil : state.installedBuildId,
        source: state.source,
        releaseFloor: state.releaseFloor == "0.0.0.0" ? nil : state.releaseFloor,
        holdLocal: state.holdLocal,
        stagedVersion: state.staged?.version,
        stagedSource: state.staged?.source,
        stagedBuildId: state.staged?.buildId,
        stagedSha256: state.staged?.sha256,
        latestKnownRelease: state.latestKnownRelease,
        hasPrevious: hasPrev,
        extensionPath: UpdaterConfig.extensionDir.path
    )
}

// MARK: - Core Operations

func fetchAndStageRelease(ignoreDevOverride: Bool) throws -> NativeResponse {
    let manifestData = try fetchBytes(
        from: "\(UpdaterConfig.releaseBaseURL)/latest.json",
        maxBytes: 64 * 1024
    )
    let release = try verifySignedRelease(manifestData)

    let preCheck: (shouldDownload: Bool, state: UpdaterState, status: String) = try withUpdateLock {
        var state = try ensureStateInitializedLocked()
        state.latestKnownRelease = release.version
        state.lastCheckedAt = isoNow()

        if !ignoreDevOverride && state.source == "dev" {
            if state.holdLocal || compareVersions(release.version, state.releaseFloor) <= 0 {
                try writeStateLocked(state)
                return (false, state, "held_local")
            }
        }

        if !ignoreDevOverride && state.source == "release" {
            let floor = maxVersion([state.installedVersion, state.releaseFloor])
            if compareVersions(release.version, floor) <= 0 && floor != "0.0.0.0" {
                if state.staged?.source == "release"
                    && compareVersions(state.staged!.version, floor) <= 0
                {
                    state.staged = nil
                }
                try writeStateLocked(state)
                return (false, state, "up_to_date")
            }
        }

        if !ignoreDevOverride, let existingStaged = state.staged,
           existingStaged.source == "release",
           compareVersions(release.version, existingStaged.version) < 0
        {
            try writeStateLocked(state)
            return (false, state, "staged")
        }

        if let existingStaged = state.staged,
           existingStaged.source == "release",
           existingStaged.sha256 == release.sha256,
           (try? validateExtensionTree(
               at: UpdaterConfig.stagingDir,
               expectedVersion: release.version,
               expectedBuildId: existingStaged.buildId,
               requireReleaseBuild: true
           )) != nil
        {
            try writeStateLocked(state)
            return (false, state, "staged")
        }

        try writeStateLocked(state)
        return (true, state, "downloading")
    }

    if !preCheck.shouldDownload {
        return statusResponse(preCheck.state, status: preCheck.status)
    }

    let archiveBytes = try fetchBytes(
        from: "\(UpdaterConfig.releaseBaseURL)/\(release.assetName)",
        maxBytes: UpdaterConfig.maxArchiveBytes
    )
    guard archiveBytes.count == release.size else {
        throw UpdaterError.message("Downloaded archive size mismatch.")
    }
    guard sha256Hex(archiveBytes) == release.sha256 else {
        throw UpdaterError.message("Downloaded archive SHA-256 mismatch.")
    }

    let fm = FileManager.default
    let tmpBase = UpdaterConfig.supportDir.appendingPathComponent(
        "tmp-\(UUID().uuidString)",
        isDirectory: true
    )
    try fm.createDirectory(at: tmpBase, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmpBase) }

    let zipURL = tmpBase.appendingPathComponent(release.assetName)
    let extractDir = tmpBase.appendingPathComponent("extracted", isDirectory: true)
    try archiveBytes.write(to: zipURL, options: .atomic)
    try verifyZipEntriesBeforeExtract(zipURL: zipURL)
    try fm.createDirectory(at: extractDir, withIntermediateDirectories: true)
    _ = try runProcess("/usr/bin/ditto", args: ["-xk", "--noqtn", zipURL.path, extractDir.path])

    let validated = try validateExtensionTree(
        at: extractDir,
        expectedVersion: release.version,
        requireReleaseBuild: true
    )

    return try withUpdateLock {
        var state = try ensureStateInitializedLocked()
        if !ignoreDevOverride {
            if state.source == "dev" {
                if state.holdLocal || compareVersions(release.version, state.releaseFloor) <= 0 {
                    return statusResponse(state, status: "held_local")
                }
            } else {
                let floor = maxVersion([state.installedVersion, state.releaseFloor])
                if compareVersions(release.version, floor) <= 0 && floor != "0.0.0.0" {
                    return statusResponse(state, status: "up_to_date")
                }
            }
            if let existingStaged = state.staged,
               existingStaged.source == "release",
               compareVersions(release.version, existingStaged.version) < 0
            {
                return statusResponse(state, status: "staged")
            }
        }
        // Invalidate previous staged metadata BEFORE mutating Staging/ so an
        // interruption can never leave stale metadata pointing at a new tree.
        state.staged = nil
        try writeStateLocked(state)
        try? fm.removeItem(at: UpdaterConfig.stagingDir)
        try fm.moveItem(at: extractDir, to: UpdaterConfig.stagingDir)
        state.staged = StagedCandidate(
            source: "release",
            version: validated.version,
            buildId: validated.buildId,
            sha256: release.sha256,
            stagedAt: isoNow()
        )
        state.latestKnownRelease = release.version
        try writeStateLocked(state)
        return statusResponse(state, status: "staged")
    }
}

func activateStagedLocked(
    forceResetToRelease: Bool,
    expectedBuildId: String? = nil,
    expectedSha256: String? = nil
) throws -> NativeResponse {
    let fm = FileManager.default
    var state = try ensureStateInitializedLocked()
    guard let staged = state.staged else {
        return statusResponse(state, status: "nothing_staged")
    }
    guard fm.fileExists(atPath: UpdaterConfig.stagingDir.appendingPathComponent("manifest.json").path)
    else {
        state.staged = nil
        try writeStateLocked(state)
        return statusResponse(state, status: "nothing_staged")
    }

    if let expectedBuildId, staged.buildId != expectedBuildId {
        return statusResponse(
            state,
            status: "stale_staged",
            message: "Staged build changed before activation."
        )
    }
    if forceResetToRelease {
        guard staged.source == "release",
              let expectedBuildId, !expectedBuildId.isEmpty, staged.buildId == expectedBuildId,
              let expectedSha256, !expectedSha256.isEmpty, staged.sha256 == expectedSha256
        else {
            return statusResponse(
                state,
                status: "stale_staged",
                message: "Forced reset refused: staged directory does not match verified release."
            )
        }
    } else if let expectedSha256, staged.sha256 != expectedSha256 {
        return statusResponse(
            state,
            status: "stale_staged",
            message: "Staged release digest changed before activation."
        )
    }

    if !forceResetToRelease && staged.source == "release" {
        if state.source == "dev" {
            if state.holdLocal || compareVersions(staged.version, state.releaseFloor) <= 0 {
                return statusResponse(state, status: "held_local")
            }
        } else {
            let floor = maxVersion([state.installedVersion, state.releaseFloor])
            if compareVersions(staged.version, floor) <= 0 && floor != "0.0.0.0" {
                state.staged = nil
                try writeStateLocked(state)
                return statusResponse(state, status: "up_to_date")
            }
        }
    }

    let validated = try validateExtensionTree(
        at: UpdaterConfig.stagingDir,
        expectedVersion: staged.version,
        expectedBuildId: staged.buildId,
        requireReleaseBuild: staged.source == "release"
    )

    let extExists = fm.fileExists(atPath: UpdaterConfig.extensionDir.path)
    let prevVersion = state.installedVersion == "0.0.0.0" ? nil : state.installedVersion
    let prevSource = extExists ? state.source : nil
    let prevBuildId = extExists && !state.installedBuildId.isEmpty ? state.installedBuildId : nil
    if extExists {
        let rc = renameatx_np(
            AT_FDCWD,
            UpdaterConfig.stagingDir.path,
            AT_FDCWD,
            UpdaterConfig.extensionDir.path,
            UInt32(RENAME_SWAP)
        )
        guard rc == 0 else {
            throw UpdaterError.message("Atomic directory swap failed (errno \(errno)).")
        }
        try? fm.removeItem(at: UpdaterConfig.previousDir)
        try fm.moveItem(at: UpdaterConfig.stagingDir, to: UpdaterConfig.previousDir)
    } else {
        try fm.moveItem(at: UpdaterConfig.stagingDir, to: UpdaterConfig.extensionDir)
    }

    state.source = staged.source
    state.installedVersion = validated.version
    state.installedBuildId = validated.buildId
    state.previousVersion = prevVersion
    state.previousSource = prevSource
    state.previousBuildId = prevBuildId
    if staged.source == "release" {
        state.releaseFloor = forceResetToRelease
            ? validated.version
            : maxVersion([state.releaseFloor, validated.version])
        state.holdLocal = false
    } else {
        state.releaseFloor = maxVersion([
            state.releaseFloor,
            validated.version,
            state.latestKnownRelease ?? "0.0.0.0",
        ])
    }
    state.staged = nil
    state.lastActivatedAt = isoNow()
    try writeStateLocked(state)
    return statusResponse(state, status: "activated")
}

func stageLocalDirectory(_ dirPath: String) throws -> NativeResponse {
    let fm = FileManager.default
    let srcURL = URL(fileURLWithPath: dirPath, isDirectory: true)
    let validated = try validateExtensionTree(at: srcURL, expectedVersion: nil)

    return try withUpdateLock {
        var state = try ensureStateInitializedLocked()
        let tmpCopy = UpdaterConfig.supportDir.appendingPathComponent(
            "tmp-dev-\(UUID().uuidString)",
            isDirectory: true
        )
        defer { try? fm.removeItem(at: tmpCopy) }
        try fm.copyItem(at: srcURL, to: tmpCopy)
        // Clear any prior staged release metadata BEFORE mutating Staging/.
        state.staged = nil
        try writeStateLocked(state)
        try? fm.removeItem(at: UpdaterConfig.stagingDir)
        try fm.moveItem(at: tmpCopy, to: UpdaterConfig.stagingDir)

        state.releaseFloor = maxVersion([
            state.releaseFloor,
            validated.version,
            state.installedVersion,
            state.latestKnownRelease ?? "0.0.0.0",
        ])
        state.staged = StagedCandidate(
            source: "dev",
            version: validated.version,
            buildId: validated.buildId,
            sha256: nil,
            stagedAt: isoNow()
        )
        try writeStateLocked(state)
        return statusResponse(state, status: "staged")
    }
}

func restorePreviousLocked() throws -> NativeResponse {
    let fm = FileManager.default
    guard fm.fileExists(
        atPath: UpdaterConfig.previousDir.appendingPathComponent("manifest.json").path
    ) else {
        throw UpdaterError.message("No previous extension backup is available.")
    }
    let validated = try validateExtensionTree(at: UpdaterConfig.previousDir, expectedVersion: nil)
    var state = try ensureStateInitializedLocked()
    let failedVersion = state.installedVersion
    let failedSource = state.source
    let failedBuildId = state.installedBuildId
    let restoredSource = state.previousSource ?? "release"

    if fm.fileExists(atPath: UpdaterConfig.extensionDir.path) {
        let rc = renameatx_np(
            AT_FDCWD,
            UpdaterConfig.previousDir.path,
            AT_FDCWD,
            UpdaterConfig.extensionDir.path,
            UInt32(RENAME_SWAP)
        )
        guard rc == 0 else {
            throw UpdaterError.message("Atomic restore swap failed (errno \(errno)).")
        }
    } else {
        try fm.moveItem(at: UpdaterConfig.previousDir, to: UpdaterConfig.extensionDir)
    }

    state.source = restoredSource
    state.installedVersion = validated.version
    state.installedBuildId = validated.buildId
    state.previousVersion = failedVersion == "0.0.0.0" ? nil : failedVersion
    state.previousSource = failedSource
    state.previousBuildId = failedBuildId.isEmpty ? nil : failedBuildId
    // Pin releaseFloor at or above the failed version so auto-update never
    // immediately reinstalls the broken version that was just rolled back.
    state.releaseFloor = maxVersion([state.releaseFloor, failedVersion, validated.version])
    state.holdLocal = restoredSource == "dev"
    state.staged = nil
    state.lastActivatedAt = isoNow()
    try writeStateLocked(state)
    return statusResponse(state, status: "restored")
}

func handleCommand(_ req: NativeRequest) -> NativeResponse {
    do {
        switch req.cmd {
        case "status":
            return try withUpdateLock {
                let state = try ensureStateInitializedLocked()
                return statusResponse(state, status: "ok")
            }
        case "check":
            return try fetchAndStageRelease(ignoreDevOverride: false)
        case "stage_release_force":
            return try fetchAndStageRelease(ignoreDevOverride: true)
        case "activate":
            return try withUpdateLock {
                try activateStagedLocked(
                    forceResetToRelease: false,
                    expectedBuildId: req.expectedBuildId,
                    expectedSha256: req.expectedSha256
                )
            }
        case "activate_force":
            return try withUpdateLock {
                try activateStagedLocked(
                    forceResetToRelease: true,
                    expectedBuildId: req.expectedBuildId,
                    expectedSha256: req.expectedSha256
                )
            }
        case "set_hold":
            return try withUpdateLock {
                var state = try ensureStateInitializedLocked()
                state.holdLocal = req.hold ?? false
                try writeStateLocked(state)
                return statusResponse(state, status: "ok")
            }
        case "reset_to_release":
            let stagedRes = try fetchAndStageRelease(ignoreDevOverride: true)
            guard stagedRes.ok,
                  let targetBuildId = stagedRes.stagedBuildId,
                  let targetSha256 = stagedRes.stagedSha256
            else {
                return stagedRes
            }
            return try withUpdateLock {
                try activateStagedLocked(
                    forceResetToRelease: true,
                    expectedBuildId: targetBuildId,
                    expectedSha256: targetSha256
                )
            }
        case "restore_previous":
            return try withUpdateLock {
                try restorePreviousLocked()
            }
        default:
            return NativeResponse(ok: false, message: "Unknown command: \(req.cmd)")
        }
    } catch {
        return NativeResponse(ok: false, message: error.localizedDescription)
    }
}

func installNativeHostManifest(binaryPath: String) throws {
    let fm = FileManager.default
    let manifestURL = UpdaterConfig.chromeHostManifest
    try fm.createDirectory(
        at: manifestURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
    )
    let manifest: [String: Any] = [
        "name": UpdaterConfig.hostName,
        "description": "Cubby Capture signed extension updater",
        "path": binaryPath,
        "type": "stdio",
        "allowed_origins": ["chrome-extension://\(UpdaterConfig.extensionId)/"],
    ]
    let data = try JSONSerialization.data(
        withJSONObject: manifest,
        options: [.prettyPrinted, .sortedKeys]
    )
    try data.write(to: manifestURL, options: .atomic)
}

// MARK: - Native Messaging Protocol (Chrome stdin/stdout)

func runNativeMessagingHost() {
    let stdin = FileHandle.standardInput
    let stdout = FileHandle.standardOutput

    guard let lenData = try? stdin.read(upToCount: 4), lenData.count == 4 else { return }
    let msgLen = lenData.withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
    guard msgLen > 0, msgLen <= 64 * 1024,
          let payload = try? stdin.read(upToCount: Int(msgLen)),
          payload.count == Int(msgLen)
    else { return }

    let response: NativeResponse
    if let req = try? JSONDecoder().decode(NativeRequest.self, from: payload) {
        response = handleCommand(req)
    } else {
        response = NativeResponse(ok: false, message: "Invalid native request JSON.")
    }

    guard let outBytes = try? JSONEncoder().encode(response) else { return }
    var outLen = UInt32(outBytes.count).littleEndian
    let header = Data(bytes: &outLen, count: 4)
    stdout.write(header)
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

// MARK: - Entrypoint

let args = Array(CommandLine.arguments.dropFirst())
if args.contains("--native-host")
    || args.contains(where: { $0.hasPrefix("chrome-extension://") })
{
    runNativeMessagingHost()
} else if let idx = args.firstIndex(of: "--stage-local"), idx + 1 < args.count {
    do {
        let res = try stageLocalDirectory(args[idx + 1])
        if args.contains("--activate") {
            let act = try withUpdateLock { try activateStagedLocked(forceResetToRelease: false) }
            printResponseAndExit(act)
        }
        printResponseAndExit(res)
    } catch {
        printResponseAndExit(NativeResponse(ok: false, message: error.localizedDescription))
    }
} else if args.contains("--install-host") {
    let binary = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().path
    do {
        try installNativeHostManifest(binaryPath: binary)
        printResponseAndExit(
            NativeResponse(
                ok: true,
                status: "installed",
                extensionPath: UpdaterConfig.extensionDir.path
            )
        )
    } catch {
        printResponseAndExit(NativeResponse(ok: false, message: error.localizedDescription))
    }
} else if let cliIdx = args.firstIndex(of: "--cli"), cliIdx + 1 < args.count {
    let cmd = args[cliIdx + 1]
    let hold: Bool? =
        args.contains("--hold") ? true : (args.contains("--unhold") ? false : nil)
    printResponseAndExit(
        handleCommand(
            NativeRequest(cmd: cmd, hold: hold, expectedBuildId: nil, expectedSha256: nil)
        )
    )
} else {
    fputs(
        """
        Usage: cubby-capture-updater [--install-host | --cli <status|check|activate|reset_to_release|restore_previous|set_hold> | --stage-local <dir> [--activate]]
        """,
        stderr
    )
    exit(2)
}
