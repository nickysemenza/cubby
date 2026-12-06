import CubbyKit
import SwiftUI

/// One window per record, keyed by entity and id, so two products or two purchases sit side by
/// side. SwiftUI restores these windows from their `RecordSelection` value at relaunch; each
/// waits for the restored session the way the Connections window does.
struct RecordWindowScene: Scene {
    static let id = "record"
    let model: AppModel

    var body: some Scene {
        WindowGroup("Record", id: Self.id, for: RecordSelection.self) { selection in
            if let record = selection.wrappedValue {
                RecordWindow(record: record)
                    .environment(model)
                    .tint(FieldGuideTokens.interaction)
            }
        }
        .defaultSize(width: 760, height: 860)
    }
}

struct RecordWindow: View {
    let record: RecordSelection
    @Environment(AppModel.self) private var model
    @Environment(\.openWindow) private var openWindow
    @State private var creating: NewRecordRequest?
    /// The detail's refresh controls join this window's View › Refresh (⌘R), as in the main window.
    @State private var refresh = SceneRefresh()

    var body: some View {
        Group {
            if model.phase == .signedIn {
                NavigationStack {
                    RouteDestinationView(route: .entityDetail(record.key, id: record.id))
                        .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
                }
                .toolbar {
                    ToolbarItem {
                        Button("Refresh", systemImage: "arrow.clockwise") { refresh.refresh() }
                            .disabled(!refresh.isEnabled)
                            .help("Refresh (⌘R)")
                    }
                }
                .environment(\.sceneRefresh, refresh)
                .focusedSceneValue(\.nativeRefresh, refresh.action)
                .focusedSceneValue(
                    \.sceneCommands,
                    SceneCommandActions(
                        target: .record(record), create: { creating = NewRecordRequest(key: $0) })
                )
                .sheet(item: $creating) { request in
                    EntityEditorSheet(key: request.key, mode: .create(prefill: [:])) { id in
                        openWindow(id: RecordWindowScene.id, value: RecordSelection(key: request.key, id: id))
                    }
                    .environment(model)
                }
            } else if model.phase == .restoring {
                LoadingIndicator.screen(label: "Checking sign-in")
            } else {
                ContentUnavailableView {
                    Label("Sign in to Cubby", systemImage: "person.crop.circle")
                } actions: {
                    Button("Open Cubby") { openWindow(id: "main") }
                }
            }
        }
        .frame(minWidth: 480, minHeight: 480)
    }
}

/// A record row's first context-menu item on Mac.
struct OpenInNewWindowButton: View {
    let record: RecordSelection
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Button("Open in New Window", systemImage: "macwindow.badge.plus") {
            openWindow(id: RecordWindowScene.id, value: record)
        }
    }
}

/// Opens the ⌘K palette in the focused main window.
struct CommandPaletteAction {
    let open: () -> Void
}

extension FocusedValues {
    @Entry var commandPalette: CommandPaletteAction?
}

/// File › Open in New Window (⇧⌘O) for the record in front of the member, and the ⌘K palette.
struct MacRecordCommands: Commands {
    @FocusedValue(\.sceneCommands) private var scene
    @FocusedValue(\.commandPalette) private var palette
    @Environment(\.openWindow) private var openWindow

    var body: some Commands {
        CommandGroup(after: .newItem) {
            Button("Open in New Window") {
                if case .record(let record) = scene?.target {
                    openWindow(id: RecordWindowScene.id, value: record)
                }
            }
            .keyboardShortcut("o", modifiers: [.shift, .command])
            .disabled(focusedRecord == nil)
            Button("Go to…") { palette?.open() }
                .keyboardShortcut("k", modifiers: .command)
                .disabled(palette == nil)
        }
    }

    private var focusedRecord: RecordSelection? {
        if case .record(let record) = scene?.target { return record }
        return nil
    }
}
