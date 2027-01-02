import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// The read for review is independent of both the saved baseline and the member’s draft.
package struct EditorConflictReview: View {
    let model: GenericEntityEditModel

    package init(model: GenericEntityEditModel) {
        self.model = model
    }

    package var body: some View {
        if model.editConflict {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Your edits are still here. Review the current values before saving again.")
                    .font(.subheadline)
                if let latest = model.latestRecord {
                    ForEach(model.changedFields, id: \.key) { field in
                        LabeledContent(field.label) {
                            Text(
                                EntityFieldValue.text(in: latest.raw, field: field, surface: "detail")
                                    ?? "No value"
                            )
                            .textSelection(.enabled)
                        }
                    }
                    if model.canResetConflictingPhotoEdits {
                        Text(
                            "Use the current photo order and clear your removals. Your new photos and other edits stay in the draft."
                        )
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        Button("Use current photos and keep editing") {
                            model.resetConflictingPhotoEditsOnLatest()
                        }
                    } else {
                        Button("Keep my edits on this version") { model.keepEditsOnLatest() }
                            .disabled(!model.canKeepEditsOnLatest)
                    }
                }
                if let error = model.latestReadError {
                    ActionFailureNotice(title: "Couldn’t load latest values", message: error)
                }
                if model.isReadingLatest {
                    LoadingIndicator(label: "Checking latest values")
                } else {
                    Button(model.latestRecord == nil ? "Review current values" : "Check for newer values") {
                        Task { await model.readLatestAfterConflict() }
                    }
                }
            }
            .accessibilityIdentifier("editor.conflict")
        }
    }
}
