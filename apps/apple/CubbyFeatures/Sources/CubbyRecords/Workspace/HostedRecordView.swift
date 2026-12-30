import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import SwiftUI

/// A web list or record page as a native screen. Native owns the title, Back, the stack and this
/// toolbar; the page keeps its own Edit and actions.
package struct HostedRecordView: View {
    package let path: HostedRecordPath
    /// The Mac Browse list: choosing a record fills the detail column instead of pushing.
    private let selectsInBrowse: Bool

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.recordStack) private var stack
    @State private var slot = HostedRecordSlot()
    /// A record that replaced this one in a stack `Navigator` cannot see.
    @State private var replacement: HostedRecordPath?
    @State private var opened: RecordSelection?
    @State private var attachingPhotos: PhotoPickerRequest?

    package init(path: HostedRecordPath, selectsInBrowse: Bool = false) {
        self.path = path
        self.selectsInBrowse = selectsInBrowse
    }

    private var shown: HostedRecordPath { replacement ?? path }
    private var descriptor: EntityDescriptor { EntityCatalog[shown.entity] }
    private var kind: String { shown.id == nil ? descriptor.plural : descriptor.singular }
    private var webTarget: WebHandoff.Target {
        let resolved = slot.host?.canonicalPath ?? shown
        return resolved.id.map { .record(key: resolved.entity, id: $0) } ?? .route(path: resolved.path)
    }

    package var body: some View {
        ZStack {
            if let host = slot.host {
                HostedWorkspaceWebView(host: host)
                    .id(ObjectIdentifier(host))
                    // WebKit insets its own page for the keyboard; SwiftUI resizing too would double it.
                    .ignoresSafeArea(.keyboard, edges: .bottom)
                if let error = host.error {
                    LoadFailureView(title: "Couldn’t load \(kind)", message: error) { host.retry() }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(CubbyTokens.canvas)
                } else if !host.ready {
                    loading
                }
            } else {
                loading
            }
        }
        .cubbyScreen()
        .navigationTitle(slot.host?.title ?? kind)
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #else
            .navigationSubtitle(shown.id == nil || slot.host?.title == nil ? "" : kind)
            .refreshControl { slot.host?.refreshAll() }
        #endif
        .toolbar { toolbar }
        .onAppear {
            slot.isOnScreen = true
            show()
        }
        .onDisappear {
            slot.isOnScreen = false
            HostedRecords.shared.hide(owner: slot.id)
            slot.host = nil
        }
        .onChange(of: model.nativeWorkspaces.identityGeneration) { _, _ in show() }
        .onChange(of: shown) { _, _ in show() }
        .navigationDestination(item: $opened) { record in
            RouteDestinationView(route: .entityDetail(record.key, id: record.id))
        }
        .sheet(item: $attachingPhotos) { AppHooks.photoPicker($0.mode) }
        .accessibilityIdentifier("hosted.\(shown.entity.rawValue).\(shown.id == nil ? "list" : "detail")")
    }

    private var loading: some View {
        LoadingIndicator.screen(label: "Loading \(kind)")
            .background(CubbyTokens.canvas)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if let host = slot.host, host.error != nil {
            ToolbarItem {
                Button("Reload", systemImage: CubbyIcon.refresh.systemName) { host.retry() }
            }
        }
        // The Mac list shares its window with a record that has its own; File has both for the list.
        if !selectsInBrowse {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    ShareLink(item: model.webHandoff.url(webTarget)) { Label("Share", icon: .share) }
                    OpenOnWebButton(target: webTarget) { Label("Open on web", icon: .openInBrowser) }
                } label: {
                    Label("More", icon: .more)
                }
            }
        }
    }

    private func show() {
        // A covered screen can still see changes; it opens its page when it returns.
        guard slot.isOnScreen, model.phase == .signedIn else { return }
        slot.host = HostedRecords.shared.show(
            shown, owner: slot.id, model: model,
            handlers: .init(
                externalURL: { openURL($0) }, navigate: navigate,
                pickPhotos: { record in Task { await pickPhotos(for: record) } }, close: close))
    }

    private func navigate(to record: RecordSelection, replace: Bool) {
        if selectsInBrowse {
            model.navigator.open(record, from: .column(.browse, compactDestination: $opened))
        } else if stack == .navigator {
            if replace {
                model.navigator.replaceCurrentRecord(with: record)
            } else {
                model.navigator.openRecord(record)
            }
        } else if replace, let path = HostedRecordPath(entity: record.key, id: record.id) {
            replacement = path
        } else {
            model.navigator.open(record, from: .stack($opened))
        }
    }

    /// The page's record is gone, or it wants the list behind it.
    private func close() {
        if stack == .navigator, let id = shown.id {
            model.navigator.closeRecord(RecordSelection(key: shown.entity, id: id))
        } else {
            // Pops a pushed screen; at a record window's root, closes the window.
            dismiss()
        }
    }

    /// Cubby's picker in attach mode, as on the native record. The page refreshes when the upload
    /// commits, through `AppModel.recordEntityMutation`.
    private func pickPhotos(for record: RecordSelection) async {
        let descriptor = EntityCatalog[record.key]
        let detail = GenericEntityDetailModel(descriptor: descriptor, client: model.client)
        await detail.loadInitial(id: record.id)
        if let row = detail.row {
            attachingPhotos = PhotoPickerRequest(mode: .attach(descriptor: descriptor, row: row))
        } else if let message = detail.initialError {
            model.presentDiagnostic(.from(message: message))
        }
    }
}

/// A screen's claim on its web view. It lasts as long as the screen is in the stack, which
/// `onDisappear` cannot tell apart from being covered.
@Observable
private final class HostedRecordSlot {
    @ObservationIgnored let id = UUID()
    @ObservationIgnored var isOnScreen = false
    var host: HostedWorkspaceHost?

    isolated deinit { HostedRecords.shared.release(owner: id) }
}
