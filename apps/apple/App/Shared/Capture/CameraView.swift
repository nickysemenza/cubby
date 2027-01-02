import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhoto
import CubbyPhotoServices
import SwiftUI

/// Camera: one shared scanner under four modes (Code, Count, Photo, Identify) and one location.
/// On a device with a camera the scanner fills the screen and the mode's panel floats over it; on
/// the simulator and on Mac the same panels run on typed codes and chosen photos.
struct CameraView: View {
    @Environment(AppModel.self) private var model
    @State private var camera: CameraModel?
    @State private var loaded = false

    var wardrobeCapture = false

    var body: some View {
        Group {
            if let camera {
                CameraSurface(camera: camera)
            } else {
                LoadingIndicator.screen(label: "Loading Camera")
            }
        }
        .cubbyScreen()
        // Camera runs in a full-screen cover on iPhone: Undo for its photos shows here.
        .photoCommitToast()
        .navigationTitle(AppSection.capture.title)
        .toolbar {
            if let camera {
                ToolbarItem(placement: .primaryAction) {
                    Button("Photos", systemImage: CubbyIcon.photos.systemName) {
                        camera.showsLibrary = true
                    }
                    .accessibilityHint("Opens your photo library to assign or import photos")
                    .accessibilityIdentifier("capture.photos")
                }
            }
        }
        .task(id: model.sessionGeneration) {
            loaded = false
            let camera = CameraModel(
                client: model.client, featurePrints: model.featurePrints,
                recountNamespace: model.sessionDraftNamespace,
                initialMode: wardrobeCapture ? .photo : nil)
            if wardrobeCapture { camera.captureTag = .wardrobe }
            self.camera = camera
            await camera.capture.loadLocations()
            guard !Task.isCancelled, self.camera === camera else { return }
            loaded = true
            await applyPending()
        }
        .onChange(of: model.navigator.pendingCamera) { Task { await applyPending() } }
        .onChange(of: model.navigator.pendingCaptureCode) { applyPendingCode() }
    }

    /// A request only applies once the locations have loaded, so one that arrives first waits for
    /// the load above. Opening a mode never writes: a recount resumes or loads its first bin, and
    /// a sweep still waits for the member to start it.
    private func applyPending() async {
        guard let camera, loaded, !wardrobeCapture else { return }
        if let request = model.navigator.takeCameraRequest() {
            if let location = request.location { camera.capture.select(id: location) }
            if request.mode == .count, request.count == .recount {
                await camera.openRecount(scope: request.location)
            } else {
                if let mode = request.mode { camera.mode = mode }
                if let count = request.count { camera.countWrite = count }
            }
        }
        applyPendingCode()
    }

    /// A code found elsewhere (Search) only ever seeds the sweep's field. It is never submitted
    /// for the caller: inventory must never change without an explicit tap.
    private func applyPendingCode() {
        guard let camera, loaded, !wardrobeCapture else { return }
        if let code = model.navigator.takeCaptureCode() { camera.stockHere(code: code) }
    }
}

private struct CameraSurface: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Bindable var camera: CameraModel
    @State private var pickingLocation = false
    @State private var expanded = false
    @State private var visible = false
    /// The tray's shots in the Assign sheet. Shots leave the tray only once assigned.
    @State private var photoBatch: PhotoSelectionBatch?
    /// The attach picker for the Location, where no live camera can take the still.
    @State private var locationPicker: PhotoPickerRequest?
    @State private var locationAttachTask: Task<Void, Never>?
    @State private var shutterCount = 0

    /// The glass panel's corner radius; trays inside draw concentric corners against it.
    private static let panelRadius: CGFloat = 28

    var body: some View {
        layout
            .onAppear {
                visible = true
                #if os(iOS)
                    if camera.recount.scope != nil { CountLiveActivity.shared.track(camera.recount) }
                #endif
            }
            .onDisappear {
                visible = false
                locationAttachTask?.cancel()
                locationAttachTask = nil
                #if os(iOS)
                    CountLiveActivity.shared.end()
                #endif
            }
            #if os(iOS)
                // The Count Live Activity follows the recount once it has a scope; the activity
                // itself waits until the session has bins.
                .onChange(of: camera.recount.scope?.id, initial: true) { _, scope in
                    if scope != nil { CountLiveActivity.shared.track(camera.recount) }
                }
                .onAppActivation { CountLiveActivity.shared.refresh() }
            #endif
            .onChange(of: camera.capture.location?.id) { _, selected in
                if case .link(.entity(.location, let id)) = camera.codes.outcome,
                    LocationCode(id) != selected
                {
                    camera.codes.clear()
                }
            }
            .sheet(isPresented: $pickingLocation) { LocationPickerSheet(capture: camera.capture) }
            .sheet(item: $photoBatch) { batch in
                PhotoAssignSheet(
                    manifest: batch.manifest,
                    onAssigned: { camera.markAssigned($0) },
                    onReturned: { camera.restoreAssigned($0) },
                    onConfirmed: { camera.confirmAssigned($0) })
            }
            .sheet(isPresented: $camera.showsLibrary) {
                CubbyPhotoPickerSheet(mode: .library(limit: SharedConstants.photoRunImageLimit))
            }
            .sheet(item: $locationPicker) { request in
                CubbyPhotoPickerSheet(mode: request.mode)
            }
            // Trigger feedback from whichever chip ID actually transitions to a settled status.
            .scanFeedback(for: camera.capture.session.chips)
    }

    private func reviewShots() {
        let shots = camera.shots
        guard !shots.isEmpty else { return }
        photoBatch = PhotoSelectionBatch(
            items: shots, appModel: appModel, captureContext: camera.reviewContext)
    }

    /// A still of the Location attaches straight away, with Undo; without a live camera the
    /// attach picker opens on the Location instead.
    private func attachLocationPhoto(_ location: CaptureModel.LocationOption, shot: PhotoSelectionItem?) {
        let target = EntityRef(entity: .location, id: location.id.rawValue)
        guard let shot else {
            locationPicker = PhotoPickerRequest(
                mode: .attach(
                    to: target, title: location.name, referenceDate: nil, limit: 20, onAttach: { _ in }))
            return
        }
        camera.holdDirectShot(shot, locationID: location.id.rawValue)
        let batch = PhotoSelectionBatch(
            items: [shot], appModel: appModel,
            captureContext: PhotoCaptureContext(locationID: location.id.rawValue))
        locationAttachTask?.cancel()
        locationAttachTask = Task {
            let outcome = await batch.manifest.resolveAttach(
                to: target, title: location.name, client: appModel.client)
            guard !Task.isCancelled else {
                camera.restoreAssigned([shot.id])
                return
            }
            switch outcome {
            case .ready:
                appModel.photoCommits.attach(
                    manifest: batch.manifest, target: target, title: location.name, makeCover: false,
                    onReturned: { camera.restoreAssigned($0) },
                    onConfirmed: { camera.confirmAssigned($0.photoIDs) })
            case .unavailable(let message):
                camera.restoreAssigned([shot.id])
                camera.photoError = message
            case .cancelled:
                camera.restoreAssigned([shot.id])
            case .needsDecision, .singleImageOnly:
                camera.restoreAssigned([shot.id])
                photoBatch = batch
            }
        }
    }

    @ViewBuilder
    private var layout: some View {
        #if os(iOS)
            if LiveCamera.isSupported { overCamera } else { plain }
        #else
            plain
        #endif
    }

    /// The scanner runs only while Camera is the visible screen and no other photo source or
    /// review sheet is up, so it never holds the camera behind another tab or a second capture.
    private var cameraLive: Bool {
        visible && !camera.showsLibrary && camera.identifyPicker == nil && photoBatch == nil
            && locationPicker == nil && !pickingLocation
    }

    private var showsShutter: Bool {
        // Photo mode's shutter lives in the Capture Tray.
        camera.mode == .identify && cameraLive
    }

    private var hint: String {
        let place = camera.capture.location?.name
        switch camera.mode {
        case .code: return "Point at a barcode, a Cubby code or a shelf label"
        case .count:
            switch camera.countWrite {
            case .sweep:
                guard let place else { return "Choose a location to sweep" }
                return camera.sweeping
                    ? "Each code is stocked or confirmed at \(place)"
                    : "Start the sweep to scan into \(place)"
            case .recount:
                return "Finish a bin to save count decisions. Moving found items saves immediately."
            }
        case .photo: return "Shots wait in the tray until you choose where they go"
        case .identify: return "Hold steady on one item"
        }
    }

    #if os(iOS)
        private var overCamera: some View {
            GeometryReader { proxy in
                let panelHeight =
                    expanded
                    ? proxy.size.height * 0.74 : min(max(proxy.size.height * 0.38, 220), 360)
                ZStack(alignment: .bottom) {
                    Color.black.ignoresSafeArea()
                    if cameraLive {
                        ScannerSlot(
                            onRead: { if cameraLive { camera.read($0) } },
                            annotate: { camera.annotation(forScanned: $0) },
                            shutter: camera.shutter,
                            messageInsets: EdgeInsets(
                                top: 72, leading: 0, bottom: panelHeight + 72, trailing: 0)
                        )
                        .ignoresSafeArea()
                    }
                    VStack(spacing: CubbyTokens.Space.sm) {
                        LocationPill(location: camera.capture.location, overCamera: true) {
                            pickingLocation = true
                        }
                        Text(hint)
                            .font(.footnote)
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, CubbyTokens.Space.md)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            // token-ok: dark contrast scrim over live camera video
                            .background(Color.black.opacity(0.55), in: Capsule())
                        Spacer(minLength: 0)
                        if showsShutter { shutter }
                        panel
                            .frame(height: panelHeight)
                            .glassEffect(.regular, in: .rect(cornerRadius: Self.panelRadius))
                            .clipShape(.rect(cornerRadius: Self.panelRadius))
                            // Trays inside draw concentric corners against the panel.
                            .containerShape(.rect(cornerRadius: Self.panelRadius))
                        CameraModeSwitcher(mode: $camera.mode, overCamera: true)
                    }
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.bottom, CubbyTokens.Space.sm)
                }
            }
            // Controls sit on a live picture, so they keep the dark appearance in either theme.
            // Presented sheets restore the root appearance through `NativeSheetPresentation`.
            .darkChromeOverMedia()
            // The cover's Close button lives in the navigation bar.
            .toolbarBackground(.hidden, for: .navigationBar)
        }

        private var shutter: some View {
            Button {
                shutterCount += 1
                Task { await camera.identifyStill() }
            } label: {
                Circle()
                    .fill(.white)
                    .frame(width: 58, height: 58)
                    .padding(CubbyTokens.Space.xs)
                    .overlay(Circle().strokeBorder(.white, lineWidth: 3))
                    .opacity(camera.takingPhoto ? 0.5 : 1)
            }
            .buttonStyle(.plain)
            .disabled(camera.takingPhoto || !camera.identify.canIdentify)
            .accessibilityLabel("Identify this item")
            .accessibilityIdentifier("camera.shutter")
            .sensoryFeedback(.impact, trigger: shutterCount)
        }
    #endif

    private var plain: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                LocationPill(location: camera.capture.location, overCamera: false) {
                    pickingLocation = true
                }
                CameraModeSwitcher(mode: $camera.mode, overCamera: false)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.top, CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
            modeContent
        }
        .frame(maxWidth: CubbyTokens.readingWidth)
        .frame(maxWidth: .infinity)
    }

    /// The floating panel: a grabber that grows it, then the mode's own scrolling content.
    private var panel: some View {
        VStack(spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy) { expanded.toggle() }
            } label: {
                Capsule()
                    .fill(.secondary)
                    .frame(width: 36, height: 5)
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(expanded ? "Shrink panel" : "Expand panel")
            modeContent
        }
    }

    @ViewBuilder
    private var modeContent: some View {
        VStack(spacing: 0) {
            if let error = camera.capture.locationError {
                InlineLoadFailure(message: error, isRetrying: camera.capture.loadingLocations) {
                    await camera.capture.loadLocations()
                }
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.sm)
            }
            switch camera.mode {
            case .code:
                CodeModePanel(camera: camera)
            case .count:
                CountModePanel(camera: camera) { pickingLocation = true }
            case .photo:
                PhotoModePanel(camera: camera, onReview: reviewShots, onLocationPhoto: attachLocationPhoto)
            case .identify:
                IdentifyModePanel(camera: camera)
            }
        }
    }
}

/// The place Count and Photo apply to, and where Code's "Stock here" lands.
private struct LocationPill: View {
    let location: CaptureModel.LocationOption?
    let overCamera: Bool
    let pick: () -> Void

    var body: some View {
        Button(action: pick) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Image(.location)
                if let path = location?.path, !path.isEmpty {
                    Text("\(path) ›").foregroundStyle(.secondary).lineLimit(1)
                }
                Text(location?.name ?? "Choose a location").lineLimit(1)
                Image(.chevronDown).font(.caption.weight(.semibold))
            }
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, CubbyTokens.Space.md)
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Capsule())
        }
        .pillStyle(overCamera: overCamera)
        .accessibilityLabel(location.map { "Location: \($0.name)" } ?? "Choose a location")
        .accessibilityHint("Sets where counts and photos apply")
        .accessibilityIdentifier("camera.location")
    }
}

/// Code, Count, Photo, Identify. One control in both layouts so each mode keeps one identifier.
private struct CameraModeSwitcher: View {
    @Binding var mode: CameraMode
    let overCamera: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                ScrollView(.horizontal, showsIndicators: false) {
                    buttons
                }
            } else {
                buttons
            }
        }
        .padding(CubbyTokens.Space.xs)
        .modifier(SwitcherSurface(overCamera: overCamera))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Camera mode")
    }

    private var buttons: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            ForEach(CameraMode.allCases) { candidate in
                let selected = candidate == mode
                Button {
                    mode = candidate
                } label: {
                    Text(candidate.title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                        .fixedSize(horizontal: dynamicTypeSize.isAccessibilitySize, vertical: false)
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .frame(
                            maxWidth: overCamera || dynamicTypeSize.isAccessibilitySize ? nil : .infinity,
                            minHeight: CubbyTokens.touchTarget
                        )
                        .foregroundStyle(selected ? CubbyTokens.onInteraction : Color.primary)
                        .background(selected ? CubbyTokens.interaction : .clear, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("camera.mode.\(candidate.rawValue)")
            }
        }
    }
}

private struct SwitcherSurface: ViewModifier {
    let overCamera: Bool

    func body(content: Content) -> some View {
        if overCamera {
            content.glassEffect(.regular, in: .capsule)
        } else {
            content
                .background(CubbyTokens.well, in: Capsule())
                .overlay(
                    Capsule().strokeBorder(
                        CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
        }
    }
}

extension View {
    @ViewBuilder
    fileprivate func pillStyle(overCamera: Bool) -> some View {
        if overCamera {
            buttonStyle(.plain).glassEffect(.regular.interactive(), in: .capsule)
        } else {
            buttonStyle(.plain)
                .background(CubbyTokens.surface, in: Capsule())
                .overlay(
                    Capsule().strokeBorder(
                        CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
        }
    }
}

/// The typed path every scanning mode keeps: the only one on the simulator and on Mac.
struct CodeEntryField: View {
    let prompt: String
    @Binding var text: String
    let actionTitle: String
    var disabled = false
    let submit: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    inputField
                    submitButton(fullWidth: true)
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        inputField
                        submitButton(fullWidth: false)
                    }
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        inputField
                        submitButton(fullWidth: true)
                    }
                }
            }
        }
    }

    private var inputField: some View {
        TextField(prompt, text: $text)
            .keyboardDismissBar()
            .font(.cubbyCode)
            .autocorrectionDisabled()
            #if os(iOS)
                .keyboardType(.asciiCapable)
                .textInputAutocapitalization(.characters)
            #endif
            .onSubmit { if !disabled { submit() } }
            .cubbyField()
    }

    private func submitButton(fullWidth: Bool) -> some View {
        Button(action: submit) {
            Text(actionTitle)
                .font(.cubbyTitle)
                .fixedSize(horizontal: !fullWidth, vertical: false)
                .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.roundedRectangle(radius: CubbyTokens.Radius.control))
        .tint(CubbyTokens.interaction)
        .disabled(disabled || text.trimmingCharacters(in: .whitespaces).isEmpty)
    }
}
