import CubbyKitCore
import SwiftUI

#if os(macOS)
    /// A record row's first context-menu item on Mac.
    package struct OpenInNewWindowButton: View {
        package let record: RecordSelection
        @Environment(\.openWindow) private var openWindow

        package init(record: RecordSelection) {
            self.record = record
        }

        package var body: some View {
            Button("Open in New Window", systemImage: CubbyIcon.newWindow.systemName) {
                openWindow(id: RecordSelection.windowID, value: record)
            }
        }
    }
#endif
