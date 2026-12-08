import CryptoKit
import CubbyKit
import Foundation
import Observation

#if os(iOS)
    import VisionKit
#endif

/// Whether this device can run the live scanner. False on the simulator and on Mac, where every
/// mode keeps a typed-code or chosen-photo path.
enum LiveCamera {
    static var isSupported: Bool {
        #if os(iOS)
            DataScannerViewController.isSupported
        #else
            false
        #endif
    }
}

/// The running scanner's still capture, handed to the modes that take a photo.
@Observable
final class CameraShutter {
    enum Failure: LocalizedError {
        case notRunning, encoding

        var errorDescription: String? {
            switch self {
            case .notRunning: "The camera is not running yet. Try again."
            case .encoding: "The camera image could not be encoded. Retake the photo."
            }
        }
    }

    /// Set by the scanner while it is on screen; nil without a camera.
    @ObservationIgnored var take: (() async throws -> Data)?
}

/// Screen state for Camera: the mode, the location every mode shares, and the per-mode owners.
/// Code and Identify only read. Count keeps its two writers apart: `capture.session` is the sweep
/// and `recount` the staged walk, each with its own guards and commit.
@Observable
final class CameraModel {
    var mode: CameraMode {
        didSet {
            guard mode != oldValue else { return }
            mode.remember()
            // The camera only feeds a sweep the member started in Count.
            if mode != .count { sweeping = false }
            usingLibrary = false
        }
    }
    var countWrite: CountWrite = .sweep {
        didSet { if countWrite != .sweep { sweeping = false } }
    }
    /// Camera reads are submitted to the sweep only while this is on. It starts off on every
    /// launch, so a saved location is never written to before the member starts.
    var sweeping = false
    /// Photo and Identify show the library sources instead of the live camera.
    var usingLibrary = false

    let capture: CaptureModel
    private(set) var recount: RecountSession
    let identify: IdentifyModel
    let shutter = CameraShutter()

    // Code
    var codeEntry = ""
    private(set) var resolving = false
    private(set) var outcome: LookupOutcome?
    private(set) var codeError: String?
    private(set) var creatingProduct = false
    /// When each raw value was last accepted, per code: the scanner reports every code in frame.
    private var recentReads: [String: Date] = [:]
    private static let repeatWindow: TimeInterval = 1.5

    // Photo
    private(set) var shots: [PhotoSelectionItem] = []
    /// The Capture Tray tag each still was taken under, by shot id.
    private(set) var shotTags: [String: CaptureTag] = [:]
    /// The tag the next still is taken under.
    var captureTag: CaptureTag = .receipt
    private(set) var takingPhoto = false
    var photoError: String?
    private let preparation = CameraPhotoPreparation()

    private let client: CubbyClient
    private let recountNamespace: String

    init(client: CubbyClient, featurePrints: FeaturePrintIndex, host: String, credentialKey: String) {
        self.client = client
        mode = CameraMode.remembered()
        capture = CaptureModel(client: client)
        identify = IdentifyModel(client: client, index: featurePrints)
        let digest = SHA256.hash(data: Data(credentialKey.utf8))
            .map { String(format: "%02x", $0) }.joined()
        recountNamespace = "\(host).\(digest)"
        recount = RecountSession(service: client, persistenceNamespace: recountNamespace)
    }

    // MARK: Camera feed

    /// Every code the camera or a typed field reads lands here and goes to the current mode only.
    func read(_ raw: String) {
        switch mode {
        case .code: lookup(raw)
        case .count:
            switch countWrite {
            case .sweep: if sweeping { capture.submit(raw) }
            case .recount: if recount.phase == .bin { recount.submit(raw) }
            }
        case .photo, .identify: break
        }
    }

    func annotation(forScanned raw: String) -> ShelfAnnotation? {
        guard mode == .count else { return nil }
        switch countWrite {
        case .sweep: return sweeping ? capture.session.annotation(forScanned: raw) : nil
        case .recount: return recount.phase == .bin ? recount.annotation(forScanned: raw) : nil
        }
    }

    // MARK: Code

    func lookup(_ raw: String) {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        let now = Date.now
        if let last = recentReads[value], now.timeIntervalSince(last) < Self.repeatWindow { return }
        recentReads[value] = now
        // One lookup at a time: a second read racing the first would swap the result the
        // panel's buttons act on.
        guard !resolving else { return }
        Task { await resolve(value) }
    }

    func submitCodeEntry() {
        let value = codeEntry
        codeEntry = ""
        lookup(value)
    }

    func clearOutcome() {
        outcome = nil
        codeError = nil
    }

    private func resolve(_ value: String) async {
        resolving = true
        codeError = nil
        defer { resolving = false }
        do {
            let result = try await CodeLookup(service: client).resolve(value)
            // A shelf label in frame moves the location pill; it writes nothing.
            if case .link(.entity(.location, let id)) = result { capture.select(id: LocationCode(id)) }
            outcome = result
        } catch {
            codeError = error.userMessage
            Diagnostics.report(error, context: "camera.code.resolve")
        }
    }

    /// Creates the product for an unknown code; returns its id so the caller can open it.
    func createProduct(code: String) async -> String? {
        creatingProduct = true
        defer { creatingProduct = false }
        do {
            let found = try await client.findOrCreateProduct(raw: code)
            return found.product.id.rawValue
        } catch {
            codeError = error.userMessage
            Diagnostics.report(error, context: "camera.code.createProduct")
            return nil
        }
    }

    /// Hands a code to the sweep's field. It is never submitted here: stocking stays one more tap.
    func stockHere(code: String) {
        mode = .count
        countWrite = .sweep
        capture.manualEntry = code
    }

    // MARK: Recount

    /// Loads the tree and resumes a saved walk for the pill's location, as opening the recount
    /// always has. Starting a new walk stays a tap.
    func prepareRecount() async {
        // `openRecount` may already be loading this session; a second load would reset it.
        guard recount.tree == nil, recount.phase != .loading else { return }
        let session = recount
        await session.loadTree()
        // A link may have replaced the session while it loaded; that one owns the resume.
        guard recount === session else { return }
        if await session.resumePending(scope: capture.location?.id) { adoptRecountScope() }
    }

    /// A link or intent asked for the recount: a fresh session resumes the saved walk for
    /// `scope` (or the latest one) and otherwise starts at `scope`. Both only read.
    func openRecount(scope: LocationCode?) async {
        mode = .count
        countWrite = .recount
        // A bin in progress for this scope keeps its strays, adoptions and chips.
        if recount.phase == .bin, scope == nil || recount.scope?.id == scope { return }
        recount = RecountSession(service: client, persistenceNamespace: recountNamespace)
        await recount.loadTree()
        if await recount.resumePending(scope: scope) {
            adoptRecountScope()
        } else if let scope {
            await recount.start(scope: scope)
        }
    }

    func startRecount() async {
        guard let location = capture.location else { return }
        await recount.start(scope: location.id)
    }

    private func adoptRecountScope() {
        if let scope = recount.scope { capture.select(id: scope.id) }
    }

    // MARK: Photo

    /// One still from the shared camera, prepared the way every other photo source is.
    func takeStill() async -> PhotoSelectionItem? {
        guard let take = shutter.take, !takingPhoto else { return nil }
        takingPhoto = true
        photoError = nil
        defer { takingPhoto = false }
        do {
            return try await preparation.prepare(try await take())
        } catch {
            photoError = error.localizedDescription
            Diagnostics.report(error, context: "camera.photo.capture")
            return nil
        }
    }

    func addShot() async {
        guard let shot = await takeStill() else { return }
        shotTags[shot.id] = captureTag
        shots.append(shot)
    }

    /// The burst as the Capture Tray draws it.
    var trayShots: [CaptureTrayShot] {
        shots.map { CaptureTrayShot(id: $0.id, preview: $0.preview, tag: shotTags[$0.id] ?? captureTag) }
    }

    func takeShots() -> [PhotoSelectionItem] {
        defer {
            shots = []
            shotTags = [:]
        }
        return shots
    }

    func identifyStill() async {
        if let shot = await takeStill() { await identify.identify(shot.preview) }
    }
}
