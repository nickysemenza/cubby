import CubbyKit
import SwiftUI

/// Photo mode: stills from the shared camera, or photos chosen from the library, handed to the
/// existing review. Nothing is added until the member confirms it there.
struct PhotoModePanel: View {
    @Bindable var camera: CameraModel
    /// Opens the batch review for these photos.
    let onReview: ([PhotoSelectionItem]) -> Void
    /// Opens the add-photo sheet for the location, with a still when the camera took one.
    let onLocationPhoto: (CaptureModel.LocationOption, PhotoSelectionItem?) -> Void

    private var usesCamera: Bool { LiveCamera.isSupported && !camera.usingLibrary }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: FieldGuideTokens.Space.md) {
                if usesCamera {
                    shots
                } else {
                    PhotoSourceButtons(
                        maxSelectionCount: SharedConstants.photoRunImageLimit, reviewsUploads: false,
                        onSelection: onReview)
                }
                if let error = camera.photoError {
                    Text(error)
                        .font(.fieldGuideLabel)
                        .foregroundStyle(FieldGuideTokens.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                }
                VStack(alignment: .leading, spacing: FieldGuideTokens.Space.sm) {
                    if let location = camera.capture.location {
                        Button("Add a photo of \(location.name)", systemImage: "mappin.and.ellipse") {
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
                        Label("Location photo pass", systemImage: "camera.on.rectangle")
                    }
                    if LiveCamera.isSupported {
                        // The library sources bring their own camera, so the live one stops first.
                        Button(
                            camera.usingLibrary ? "Back to the camera" : "Choose from the library",
                            systemImage: camera.usingLibrary ? "camera" : "photo.on.rectangle"
                        ) {
                            camera.usingLibrary.toggle()
                        }
                    }
                }
                .buttonStyle(.borderless)
                .tint(FieldGuideTokens.interaction)
            }
            .padding(.horizontal, FieldGuideTokens.Space.lg)
            .padding(.bottom, FieldGuideTokens.Space.lg)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fieldGuideScreen()
    }

    @ViewBuilder
    private var shots: some View {
        if camera.shots.isEmpty {
            Text("Take a photo of each thing to add. You review every photo before anything is added.")
                .font(.fieldGuideLabel)
                .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        } else {
            ScrollView(.horizontal) {
                HStack(spacing: FieldGuideTokens.Space.sm) {
                    ForEach(camera.shots) { shot in
                        Image(decorative: shot.preview, scale: 1)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 56, height: 56)
                            .clipShape(RoundedRectangle(cornerRadius: FieldGuideTokens.radiusControl))
                    }
                }
            }
            .scrollIndicators(.hidden)
            .accessibilityLabel("\(camera.shots.count) photos taken")
            Button {
                onReview(camera.takeShots())
            } label: {
                Text(camera.shots.count == 1 ? "Review 1 photo" : "Review \(camera.shots.count) photos")
                    .font(.fieldGuideTitle)
                    .frame(maxWidth: .infinity, minHeight: FieldGuideTokens.touchTarget - 14)
            }
            .buttonStyle(.borderedProminent)
            .tint(FieldGuideTokens.interaction)
            .accessibilityIdentifier("camera.photo.review")
        }
    }
}

#Preview {
    @Previewable @State var appModel = PreviewFixtures.signedInModel()
    NavigationStack {
        PhotoModePanel(
            camera: CameraModel(
                client: appModel.client, featurePrints: appModel.featurePrints, host: "preview",
                credentialKey: "preview")
        ) { _ in
        } onLocationPhoto: { _, _ in
        }
    }
    .environment(appModel)
}
