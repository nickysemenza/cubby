import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import Foundation
import Observation
import SwiftUI

@MainActor @Observable
final class LocationPhotoPassModel {
    enum Phase: Equatable { case loading, ready, failed(String) }

    private enum ReadError: LocalizedError {
        case imagesUnavailable(String)
        case scopeUnavailable

        var errorDescription: String? {
            switch self {
            case .imagesUnavailable(let name):
                "Image evidence for \(name) is unavailable. Refresh and try again."
            case .scopeUnavailable:
                "The location for this photo pass is unavailable."
            }
        }
    }

    private struct SavedPass: Codable {
        let ids: [String]
        let cursor: Int
        let completed: Int
        let skipped: Int
        let scannedStop: String?
    }

    private(set) var phase: Phase = .loading
    private(set) var tree: LocationTree?
    private(set) var stops: [LocationCode] = []
    private(set) var cursor = 0
    private(set) var completed = 0
    private(set) var skipped = 0
    var scanCode = ""
    var scanError: String?
    private(set) var scannedStop: LocationCode?
    private(set) var visitID = UUID()

    private let client: CubbyClient
    private let scope: LocationCode?
    private let namespace: @MainActor () -> String?
    private var storageKey: String? {
        namespace().map { "\(CountDrafts.photoPassPrefix)\($0).\(scope?.rawValue ?? "house")" }
    }

    init(client: CubbyClient, scope: LocationCode?, namespace: @escaping @MainActor () -> String?) {
        self.client = client
        self.scope = scope
        self.namespace = namespace
    }

    var current: LocationTreeNode? {
        guard let tree else { return nil }
        if let scannedStop { return tree[scannedStop] }
        guard stops.indices.contains(cursor) else { return nil }
        return tree[stops[cursor]]
    }

    var remaining: Int { max(0, stops.count - cursor) }

    func load(restart: Bool = false) async {
        phase = .loading
        visitID = UUID()
        let visit = visitID
        do {
            let fresh = try await client.locationTree()
            guard visitID == visit, !Task.isCancelled else { return }
            let roots: [LocationTreeNode]
            if let scope {
                guard let root = fresh[scope] else { throw ReadError.scopeUnavailable }
                roots = [root]
            } else {
                roots = fresh.roots
            }
            tree = fresh
            let saved =
                restart
                ? nil
                : storageKey.flatMap { UserDefaults.standard.data(forKey: $0) }
                    .flatMap { try? JSONDecoder().decode(SavedPass.self, from: $0) }
            if let saved {
                func isAvailable(_ id: LocationCode) -> Bool {
                    guard fresh[id] != nil else { return false }
                    guard let scope else { return true }
                    return id == scope || fresh.breadcrumb(of: id).contains { $0.id == scope }
                }
                let finished = saved.ids.prefix(saved.cursor)
                    .map { LocationCode($0) }.filter(isAvailable)
                let pending = saved.ids.dropFirst(saved.cursor)
                    .map { LocationCode($0) }.filter(isAvailable)
                stops = finished + pending
                cursor = finished.count
                completed = saved.completed
                skipped = saved.skipped
                scannedStop = saved.scannedStop.map { LocationCode($0) }.flatMap {
                    fresh[$0] == nil ? nil : $0
                }
            } else {
                var queue: [LocationCode] = []
                func visit(_ node: LocationTreeNode) throws {
                    guard let images = node.locationImages else {
                        throw ReadError.imagesUnavailable(node.name)
                    }
                    if !images.contains(where: {
                        $0["status"]?.stringValue == "UPLOADED"
                            && $0["contentType"]?.stringValue?.hasPrefix("image/") == true
                    }) {
                        queue.append(node.id)
                    }
                    for child in node.childNodes { try visit(child) }
                }
                try roots.forEach(visit)
                stops = queue
                cursor = 0
                completed = 0
                skipped = 0
                save()
            }
            phase = .ready
        } catch {
            guard visitID == visit, !Task.isCancelled else { return }
            phase = .failed(error.userMessage)
            Diagnostics.report(error, context: "Location photo pass")
        }
    }

    func scan(_ raw: String) {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let label = CubbyLabel(value), label.key == .location,
            let tree, tree[LocationCode(label.code)] != nil
        else {
            scanError = "Scan a location label in this house."
            return
        }
        let scanned = LocationCode(label.code)
        if scannedStop != scanned { visitID = UUID() }
        scannedStop = scanned
        scanCode = ""
        scanError = nil
        save()
    }

    /// Settles `stop` once its photo is queued. The attach finishes asynchronously, so it only
    /// advances when that stop is still the one on screen; a late completion for a stop the
    /// member has since skipped or scanned past never moves the pass.
    func markPhotographed(_ stop: LocationCode, visit: UUID) {
        guard phase == .ready, visitID == visit, current?.id == stop else { return }
        advance(photoAdded: true)
    }

    func advance(photoAdded: Bool) {
        visitID = UUID()
        if scannedStop != nil {
            if photoAdded { completed += 1 }
            self.scannedStop = nil
            save()
            return
        }
        guard cursor < stops.count else { return }
        cursor += 1
        if photoAdded { completed += 1 } else { skipped += 1 }
        save()
    }

    func restart() async {
        if let storageKey { UserDefaults.standard.removeObject(forKey: storageKey) }
        scannedStop = nil
        await load(restart: true)
    }

    private func save() {
        guard let storageKey,
            let data = try? JSONEncoder().encode(
                SavedPass(
                    ids: stops.map(\.rawValue), cursor: cursor, completed: completed,
                    skipped: skipped, scannedStop: scannedStop?.rawValue))
        else { return }
        UserDefaults.standard.set(data, forKey: storageKey)
    }
}

package struct LocationPhotoPassView: View {
    package let scope: LocationCode?
    @Environment(AppModel.self) private var appModel
    @State private var pass: LocationPhotoPassModel?
    @State private var picker: PhotoPickerRequest?
    @State private var confirmingRestart = false

    package init(scope: LocationCode?) {
        self.scope = scope
    }

    private var taskKey: String { "\(appModel.sessionGeneration).\(scope?.rawValue ?? "house")" }

    package var body: some View {
        Group {
            if let pass {
                content(pass)
            } else {
                LoadingIndicator.screen(label: "Loading photo pass")
            }
        }
        .cubbyScreen()
        .navigationTitle("Location photo pass")
        .task(id: taskKey) {
            let pass = LocationPhotoPassModel(
                client: appModel.client, scope: scope, namespace: appModel.sessionDraftNamespace)
            self.pass = pass
            await pass.load()
        }
        .sheet(item: $picker) { request in
            CubbyPhotoPickerSheet(mode: request.mode)
        }
    }

    @ViewBuilder
    private func content(_ pass: LocationPhotoPassModel) -> some View {
        switch pass.phase {
        case .loading:
            LoadingIndicator.screen(label: "Loading photo pass")
        case .failed(let message):
            LoadFailureView(title: "locations", message: message) { await pass.load() }
        case .ready:
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    Text(
                        "\(pass.remaining) stops left · \(pass.completed) photographed · \(pass.skipped) skipped"
                    )
                    .font(.cubbyData)
                    HStack(spacing: CubbyTokens.Space.sm) {
                        TextField(
                            "Scan a location label",
                            text: Binding(
                                get: { pass.scanCode }, set: { pass.scanCode = $0 })
                        )
                        #if os(iOS)
                            .textInputAutocapitalization(.characters)
                        #endif
                        .onSubmit { pass.scan(pass.scanCode) }
                        .cubbyField()
                        Button("Go") { pass.scan(pass.scanCode) }
                            .buttonStyle(.cubbySecondary)
                    }
                    #if os(iOS)
                        ScannerSlot(onRead: { pass.scan($0) }, annotate: { _ in nil })
                            .frame(minHeight: 180)
                            .clipShape(
                                RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
                    #endif
                    if let scanError = pass.scanError {
                        ActionFailureNotice(title: "Invalid location label", message: scanError)
                    }
                    if let stop = pass.current {
                        SheetCard {
                            Text(pass.scannedStop == nil ? "Next stop" : "Scanned stop").cubbyEyebrow()
                            Text(stop.name).font(.cubbyTitle)
                            if let tree = pass.tree {
                                Text(tree.breadcrumb(of: stop.id).map(\.name).joined(separator: " / "))
                                    .font(.cubbyLabel)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                            NavigationLink(value: Route.entityDetail(.location, id: stop.id.rawValue)) {
                                Label("Open location", icon: .externalLink)
                            }
                        }
                        Button("Add photo", systemImage: CubbyIcon.addPhoto.systemName) {
                            let stopID = stop.id
                            let visit = pass.visitID
                            picker = PhotoPickerRequest(
                                mode: .attach(
                                    to: EntityRef(entity: .location, id: stopID.rawValue), title: stop.name,
                                    referenceDate: nil, limit: 20,
                                    onAttach: { _ in pass.markPhotographed(stopID, visit: visit) }))
                        }
                        .buttonStyle(.cubbyPrimary)
                        .accessibilityIdentifier("photoPass.addPhoto")
                        Button("Skip this stop") { pass.advance(photoAdded: false) }
                            .buttonStyle(.cubbyQuiet)
                    } else {
                        SheetCard { Text("Photo pass complete").font(.cubbyTitle) }
                    }
                    Button("Start this pass over") { confirmingRestart = true }
                        .buttonStyle(.cubbyQuiet)
                        .confirmationDialog(
                            "Start this pass over?",
                            isPresented: $confirmingRestart,
                            titleVisibility: .visible
                        ) {
                            Button("Start over", role: .destructive) {
                                Task { await pass.restart() }
                            }
                            Button("Cancel", role: .cancel) {}
                        } message: {
                            Text("Your saved progress for this photo pass will be cleared.")
                        }
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: CubbyTokens.readingWidth, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
        }
    }
}
