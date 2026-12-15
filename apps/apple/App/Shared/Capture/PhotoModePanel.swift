import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhoto
import CubbyPhotoServices
import SwiftUI

/// Photo mode: stills from the shared camera through the Camera Capture Tray, or photos chosen
/// from the library picker behind the thumbnail. Shots stay in the tray until they are assigned
/// in the Assign sheet, so closing it or undoing an assignment never loses one.
struct PhotoModePanel: View {
    @Bindable var camera: CameraModel
    /// Opens the Assign sheet for the tray's shots.
    let onReview: () -> Void
    /// Attaches a photo to the location: the still the camera took, or one from the library.
    let onLocationPhoto: (CaptureModel.LocationOption, PhotoSelectionItem?) -> Void

    @State private var shutterCount = 0

    private var usesCamera: Bool { LiveCamera.isSupported }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if usesCamera {
                    HStack(alignment: .bottom, spacing: CubbyTokens.Space.sm) {
                        PhotoLibraryThumbnailButton { camera.showsLibrary = true }
                        CameraCaptureTrayView(
                            tag: $camera.captureTag,
                            shots: camera.trayShots,
                            isCapturing: camera.takingPhoto,
                            onShutter: {
                                shutterCount += 1
                                Task { await camera.addShot() }
                            },
                            onReview: onReview
                        )
                    }
                    .sensoryFeedback(.impact, trigger: shutterCount)
                } else {
                    Button("Choose photos", systemImage: CubbyIcon.photos.systemName) {
                        camera.showsLibrary = true
                    }
                    .buttonStyle(.cubbyPrimary)
                    .accessibilityIdentifier("camera.library")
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
