import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Global Create menu available from every root on iPhone, iPad, and Mac. Leads with the quick
/// household capture paths (Log meal, Add expense, New task, Capture photo), followed by every
/// native-creatable record grouped by domain.
package struct GlobalCreateMenu: View {
    @Environment(AppModel.self) private var model

    package init() {}

    package var body: some View {
        Menu {
            Button("Log meal", systemImage: CubbyIcon.food.systemName) {
                model.navigator.creatingRecord = NewRecordRequest(key: .meal)
            }
            if EntityKey.expense.nativeActions.contains(.create) {
                Button("Add expense", systemImage: CubbyIcon.expense.systemName) {
                    model.navigator.creatingRecord = NewRecordRequest(key: .expense)
                }
            }
            Button("New task", systemImage: CubbyIcon.task.systemName) {
                model.navigator.creatingRecord = .taskDueToday()
            }
            Button("Capture photo", systemImage: CubbyIcon.camera.systemName) {
                model.navigator.openCamera(mode: .photo)
            }
            Divider()
            Menu("New record", systemImage: CubbyIcon.add.systemName) {
                ForEach(NewRecordMenu.groups, id: \.domain) { group in
                    Section(group.domain.title) {
                        ForEach(group.descriptors, id: \.key) { descriptor in
                            Button(descriptor.singular, systemImage: descriptor.icon.systemName) {
                                model.navigator.creatingRecord = NewRecordRequest(key: descriptor.key)
                            }
                        }
                    }
                }
            }
        } label: {
            Label("Create", icon: .add)
        }
        .accessibilityLabel("Create")
        .accessibilityIdentifier("global.create")
    }
}
