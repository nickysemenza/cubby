import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

#if os(macOS)
    import AppKit
#endif

package struct ConnectionsWorkspaceSelection: Codable, Hashable {
    package var entity: String? = nil
    package var recordID: String? = nil
    /// The record's display title for the window subtitle; restored windows without it fall back
    /// to `recordID`.
    package var recordTitle: String? = nil

    package init(entity: String? = nil, recordID: String? = nil, recordTitle: String? = nil) {
        self.entity = entity
        self.recordID = recordID
        self.recordTitle = recordTitle
    }
}

package struct ConnectionsWorkspaceLink: View {
    package var entity: String?
    package var recordID: String?
    package var title = "Open connections"
    package var recordTitle: String? = nil
    #if os(macOS)
        @Environment(\.openWindow) private var openWindow
    #else
        @State private var showing = false
    #endif

    package init(
        entity: String? = nil,
        recordID: String? = nil,
        title: String = "Open connections",
        recordTitle: String? = nil
    ) {
        self.entity = entity
        self.recordID = recordID
        self.title = title
        self.recordTitle = recordTitle
    }

    package var body: some View {
        Button(title, systemImage: "arrow.up.left.and.arrow.down.right") {
            #if os(macOS)
                openWindow(
                    id: "connections",
                    value: ConnectionsWorkspaceSelection(
                        entity: entity, recordID: recordID, recordTitle: recordTitle))
            #else
                showing = true
            #endif
        }
        #if os(iOS)
            .fullScreenCover(isPresented: $showing) {
                NavigationStack {
                    HostedWorkspaceView(
                        surface: .connections(entity: entity, id: recordID), title: "Connections",
                        context: recordTitle)
                }
            }
        #endif
    }
}

#if os(macOS)
    package struct ConnectionsWorkspaceWindow: View {
        package let selection: ConnectionsWorkspaceSelection
        @Environment(AppModel.self) private var model
        @Environment(\.openWindow) private var openWindow

        package init(selection: ConnectionsWorkspaceSelection) {
            self.selection = selection
        }

        package var body: some View {
            Group {
                if model.phase == .signedIn {
                    workspace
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
            .task {
                if model.phase == .restoring { openWindow(id: "main") }
            }
        }
        private var workspace: some View {
            NavigationStack {
                HostedWorkspaceView(
                    surface: .connections(entity: selection.entity, id: selection.recordID),
                    title: "Connections", context: selection.recordTitle
                )
                .toolbar {
                    Button("Toggle full screen", systemImage: "arrow.up.left.and.arrow.down.right") {
                        NSApp.keyWindow?.toggleFullScreen(nil)
                    }
                }
            }
        }
    }
#endif
