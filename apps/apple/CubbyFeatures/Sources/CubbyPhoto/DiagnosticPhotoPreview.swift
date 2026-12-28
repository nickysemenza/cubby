import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// Display-only images stay separate from fingerprint evidence: a CDN rendition is not hash input.
struct DiagnosticPhotoPreview: View {
    let photo: PhotoAttachment
    let caption: String

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            PhotoBatch(photos: [photo]).frame(maxWidth: 240)
            Text(caption).font(.caption).foregroundStyle(.secondary)
                .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct DiagnosticStoredPhotoPreview: View {
    let id: ImageCode
    @Environment(AppModel.self) private var appModel
    @State private var detail: ImageDetailOut?
    @State private var error: String?
    @State private var retry = 0

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if let detail, let url = detail.imageURL {
                DiagnosticPhotoPreview(
                    photo: .init(id: id.rawValue, filename: detail.filename, source: .remote(url)),
                    caption:
                        "Cubby display rendition · \(id.rawValue). Not the original bytes used for the stored fingerprint."
                )
            } else if let error {
                InlineLoadFailure(message: "Image preview unavailable: \(error)") { retry += 1 }
            } else {
                LoadingIndicator(label: "Loading \(id.rawValue) preview")
            }
        }
        .task(id: "\(appModel.host):\(id.rawValue):\(retry)") {
            detail = nil
            error = nil
            do {
                let result = try await appModel.client.imageDetail(id: id.rawValue)
                try Task.checkCancellation()
                detail = result
                if result.imageURL == nil { error = "No image URL is available." }
            } catch is CancellationError {
                // The containing row no longer needs the preview.
            } catch {
                guard !Task.isCancelled else { return }
                self.error = error.userMessage
                Diagnostics.report(error, context: "photos.diagnosticPreview")
            }
        }
    }
}
