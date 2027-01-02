import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// Reopen Assign against the original bytes. A fresh manifest runs the same analysis and
/// candidate lookups as the picker, while cancelling leaves the image and its owners alone.
struct ImageAssignmentButton: View {
    @Environment(AppModel.self) private var appModel
    let detail: ImageDetailOut
    let onChanged: () -> Void
    @State private var batch: PhotoSelectionBatch?
    @State private var preparing = false
    @State private var failure: String?

    var body: some View {
        if let url = detail.originalImageURL, detail.contentType.hasPrefix("image/"),
            detail.status == .pending || detail.status == .uploaded
        {
            Button(detail.status == .pending ? "Resume assignment" : "Assign") {
                preparing = true
            }
            .disabled(preparing)
            .accessibilityHint("Refresh suggestions and choose a record for this photo")
            .accessibilityIdentifier("image.assign")
            .task(id: preparing) {
                guard preparing else { return }
                defer { preparing = false }
                failure = nil
                do {
                    let item = try await Self.selection(detail, url: url)
                    try Task.checkCancellation()
                    let selection = PhotoSelectionBatch(items: [item], appModel: appModel)
                    await selection.manifest.resumeImage(
                        detail.id, uploaded: detail.status == .uploaded, client: appModel.client)
                    try Task.checkCancellation()
                    batch = selection
                } catch {
                    guard !Task.isCancelled else { return }
                    Diagnostics.report(error, context: "photos.resumeAssignment")
                    failure = "Couldn’t open the original photo. \(error.userMessage)"
                }
            }
            .sheet(item: $batch) { selection in
                PhotoAssignSheet(manifest: selection.manifest, onConfirmed: { _ in onChanged() })
            }
            if preparing { LoadingIndicator(label: "Loading original photo…") }
            if let failure {
                InlineLoadFailure(message: failure, isRetrying: preparing) { preparing = true }
            }
        }
    }

    @concurrent private static func selection(_ detail: ImageDetailOut, url: URL) async throws
        -> PhotoSelectionItem
    {
        let (data, response) = try await URLSession.shared.data(from: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        let file = try PhotoFile.materialize(
            data: data, filename: detail.filename, contentType: detail.contentType,
            capturedAt: detail.capturedAt)
        var item = PhotoSelectionItem(file: file, preview: try file.thumbnail())
        item.existingImageID = detail.id
        return item
    }
}
