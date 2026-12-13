import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhoto
import CubbyPhotoServices
import SwiftUI

/// Photo mode: stills from the shared camera through the Camera Capture Tray, or photos chosen
/// from the library, handed to the Stacked Photo Review Deck. Nothing is added until the member
/// confirms it in the import review.
struct PhotoModePanel: View {
    @Bindable var camera: CameraModel
    /// Opens the review deck for these photos, with the tag each was taken under.
    let onReview: ([PhotoSelectionItem], [String: CaptureTag]) -> Void
    /// Opens the add-photo sheet for the location, with a still when the camera took one.
    let onLocationPhoto: (CaptureModel.LocationOption, PhotoSelectionItem?) -> Void

    @State private var shutterCount = 0

    private var usesCamera: Bool { LiveCamera.isSupported && !camera.usingLibrary }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if usesCamera {
                    CameraCaptureTrayView(
                        tag: $camera.captureTag,
                        shots: camera.trayShots,
                        isCapturing: camera.takingPhoto,
                        onShutter: {
                            shutterCount += 1
                            Task { await camera.addShot() }
                        },
                        onReview: {
                            let tags = camera.shotTags
                            onReview(camera.takeShots(), tags)
                        }
                    )
                    .sensoryFeedback(.impact, trigger: shutterCount)
                } else {
                    PhotoSourceButtons(
                        maxSelectionCount: SharedConstants.photoRunImageLimit, reviewsUploads: false,
                        onSelection: { onReview($0, [:]) })
                }
                if let error = camera.photoError {
                    Text(error)
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    if let location = camera.capture.location {
                        Button("Add a photo of \(location.name)", systemImage: CubbyIcon.location.systemName)
                        {
                            Task {
                                if usesCamera {
                                    if let shot = await camera.takeStill() { onLocationPhoto(location, shot) }
                                } else {
                                    onLocationPhoto(location, nil)
                                }
                            }
                        }
                        .disabled(camera.takingPhoto)
                    }
                    NavigationLink(value: Route.locationPhotoPass(scope: camera.capture.location?.id)) {
                        Label("Location photo pass", icon: .camera)
                    }
                    if LiveCamera.isSupported {
                        // The library sources bring their own camera, so the live one stops first.
                        Button(
                            camera.usingLibrary ? "Back to the camera" : "Choose from the library",
                            systemImage: camera.usingLibrary
                                ? CubbyIcon.camera.systemName : CubbyIcon.photos.systemName
                        ) {
                            camera.usingLibrary.toggle()
                        }
                    }
                }
                .buttonStyle(.borderless)
                .tint(CubbyTokens.interaction)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.bottom, CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .cubbyScreen()
    }
}
