import CubbyAppCore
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

    private var credentialKey: String {
        switch model.credential {
        case .some(.bearer(let token)), .some(.apiKey(let token)): token
        case nil: "signed-out"
        }
    }

    var body: some View {
        Group {
            if let camera {
                CameraSurface(camera: camera)
            } else {
                LoadingIndicator.screen(label: "Loading Camera")
            }
        }
        .cubbyScreen()
        .navigationTitle(AppSection.capture.title)
        .task(id: "\(model.host).\(credentialKey)") {
            loaded = false
            let camera = CameraModel(
                client: model.client, featurePrints: model.featurePrints, host: model.host,
                credentialKey: credentialKey)
            self.camera = camera
            await camera.capture.loadLocations()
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
        guard let camera, loaded else { return }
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
        guard let camera, loaded else { return }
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
    @State private var photoBatch: PhotoSelectionBatch?
    /// A burst in the Stacked Photo Review Deck.
    @State private var deckBatch: PhotoDeckBatch?
    /// What the deck decided, applied once its sheet has gone so the import review can present.
    @State private var deckOutcome: PhotoDeckOutcome?
    /// Flagged and edited photos, routed one batch after the clean import review closes.
    @State private var individualQueue: [PhotoSelectionItem] = []
    @State private var locationPhoto: PhotoCaptureModel?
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
            #endif
            .sheet(isPresented: $pickingLocation) { LocationPickerSheet(capture: camera.capture) }
            .sheet(item: $deckBatch, onDismiss: applyDeckOutcome) { batch in
                PhotoReviewDeckScreen(batch: batch) { deckOutcome = $0 }
            }
            .sheet(
                item: $photoBatch,
                onDismiss: {
                    // Flagged and edited photos follow the clean batch, one review at a time.
                    guard !individualQueue.isEmpty else { return }
                    let next = individualQueue
                    individualQueue = []
                    photoBatch = PhotoSelectionBatch(items: next, appModel: appModel)
                }
            ) { batch in
                PhotoDestinationSheet(manifest: batch.manifest) { _ in photoBatch = nil }
            }
            .sheet(item: $locationPhoto) { capture in
                AddPhotoSheet(capture: capture) { _ in }
            }
            // Newest chip first; its status settling is what changes `chips`, so that is the trigger.
            .scanFeedback(
                camera.capture.session.chips.first.flatMap { ScanFeedbackKind(chipStatus: $0.status) },
                trigger: camera.capture.session.chips
            )
    }

    /// The clean batch goes to the shared import review first; flagged and edited photos queue
    /// behind it. With no clean photos the individual batch opens straight away.
    private func applyDeckOutcome() {
        guard let outcome = deckOutcome else { return }
        deckOutcome = nil
        let first = outcome.clean.isEmpty ? outcome.individual : outcome.clean
        individualQueue = outcome.clean.isEmpty ? [] : outcome.individual
        if !first.isEmpty { photoBatch = PhotoSelectionBatch(items: first, appModel: appModel) }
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
        visible && !camera.usingLibrary && photoBatch == nil && deckBatch == nil && locationPhoto == nil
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
            case .recount: return "Scan what you find. Nothing is saved until you finish a bin"
            }
        case .photo: return "Each photo is reviewed before anything is added"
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
                            onRead: { camera.read($0) },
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
                            .foregroundStyle(.white.opacity(0.85))
                            .shadow(color: .black.opacity(0.6), radius: 3, y: 1)
                            .multilineTextAlignment(.center)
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
            .toolbar(.hidden, for: .navigationBar)
        }

        private var shutter: some View {
            Button {
                shutterCount += 1
                Task {
                    if camera.mode == .photo { await camera.addShot() } else { await camera.identifyStill() }
                }
            } label: {
                Circle()
                    .fill(.white)
                    .frame(width: 58, height: 58)
                    .padding(5)
                    .overlay(Circle().strokeBorder(.white, lineWidth: 3))
                    .opacity(camera.takingPhoto ? 0.5 : 1)
            }
            .buttonStyle(.plain)
            .disabled(camera.takingPhoto || (camera.mode == .identify && !camera.identify.canIdentify))
            .accessibilityLabel(camera.mode == .photo ? "Take photo" : "Identify this item")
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
                    .frame(maxWidth: .infinity, minHeight: 28)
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
                PhotoModePanel(camera: camera) { items, tags in
                    deckBatch = PhotoDeckBatch(items: items, tags: tags)
                } onLocationPhoto: { location, shot in
                    let capture = PhotoCaptureModel(
                        client: appModel.client, entity: .location, entityID: location.id.rawValue,
                        entityTitle: location.name, featurePrints: appModel.featurePrints)
                    if let shot { capture.receive(shot) }
                    locationPhoto = capture
                }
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
                Image(systemName: "mappin.and.ellipse")
                if let path = location?.path, !path.isEmpty {
                    Text("\(path) ›").foregroundStyle(.secondary).lineLimit(1)
                }
                Text(location?.name ?? "Choose a location").lineLimit(1)
                Image(systemName: "chevron.down").font(.caption.weight(.semibold))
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

    var body: some View {
        HStack(spacing: 2) {
            ForEach(CameraMode.allCases) { candidate in
                let selected = candidate == mode
                Button {
                    mode = candidate
                } label: {
                    Text(candidate.title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .frame(
                            maxWidth: overCamera ? nil : .infinity,
                            minHeight: CubbyTokens.touchTarget - 6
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
        .padding(3)
        .modifier(SwitcherSurface(overCamera: overCamera))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Camera mode")
    }
}

private struct SwitcherSurface: ViewModifier {
    let overCamera: Bool

    func body(content: Content) -> some View {
        if overCamera {
            content.glassEffect(.regular, in: .capsule)
        } else {
            content
                .background(CubbyTokens.inset, in: Capsule())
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
        // Accessibility sizes put the button under the field so neither is squeezed.
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.sm))
            : AnyLayout(HStackLayout(spacing: CubbyTokens.Space.sm))
        layout {
            TextField(prompt, text: $text)
                .keyboardDismissBar()
                .font(.cubbyCode)
                .textFieldStyle(.plain)
                .autocorrectionDisabled()
                #if os(iOS)
                    .keyboardType(.asciiCapable)
                    .textInputAutocapitalization(.characters)
                #endif
                .onSubmit { if !disabled { submit() } }
                .padding(.horizontal, CubbyTokens.Space.md)
                .frame(minHeight: CubbyTokens.touchTarget)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                        .fill(CubbyTokens.surface)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                        .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                )
            Button(actionTitle, action: submit)
                .font(.cubbyTitle)
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.roundedRectangle(radius: CubbyTokens.radiusControl))
                .tint(CubbyTokens.interaction)
                .frame(minHeight: CubbyTokens.touchTarget)
                .disabled(disabled || text.trimmingCharacters(in: .whitespaces).isEmpty)
        }
    }
}
