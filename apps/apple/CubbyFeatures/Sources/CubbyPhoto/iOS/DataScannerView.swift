#if os(iOS)
    import AVFoundation
    import CubbyAppCore
    import CubbyAppServices
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI
    import Vision
    import VisionKit

    /// The camera slot on iOS: VisionKit's data scanner when the device supports it, otherwise a
    /// short explanation (the simulator has no camera, so `isSupported` is false there).
    package struct ScannerSlot: View {
        package let onRead: (String) -> Void
        /// Labels the camera floats over each recognized code; nil leaves the viewfinder bare.
        package var annotate: ((String) -> ShelfAnnotation?)? = nil
        /// Receives the running scanner's still capture, so Photo and Identify share this camera.
        package var shutter: CameraShutter? = nil
        /// Space the caller's controls cover; permission and failure messages stay clear of it.
        package var messageInsets = EdgeInsets()
        @Environment(\.openURL) private var openURL
        @Environment(\.scenePhase) private var scenePhase
        @State private var status = AVCaptureDevice.authorizationStatus(for: .video)
        @State private var startup = ScannerStartupState()
        @State private var attempt = 0

        package init(
            onRead: @escaping (String) -> Void,
            annotate: ((String) -> ShelfAnnotation?)? = nil,
            shutter: CameraShutter? = nil,
            messageInsets: EdgeInsets = EdgeInsets()
        ) {
            self.onRead = onRead
            self.annotate = annotate
            self.shutter = shutter
            self.messageInsets = messageInsets
        }

        package var body: some View {
            if DataScannerViewController.isSupported {
                switch status {
                case .authorized:
                    ZStack {
                        DataScannerView(
                            onRead: onRead, annotate: annotate, shutter: shutter, startup: startup
                        )
                        .id(attempt)
                        if let error = startup.error {
                            ContentUnavailableView {
                                Label("Camera could not start", icon: .camera)
                            } description: {
                                Text("\(error)\nType or paste a code below, or try again.")
                            } actions: {
                                Button("Retry") {
                                    startup.error = nil
                                    attempt += 1
                                }
                                .accessibilityIdentifier("scanner.retry")
                            }
                            .padding(messageInsets)
                            .background(.background)
                        }
                    }
                case .denied, .restricted:
                    // The system prompt never reappears once answered; only Settings can grant access.
                    ContentUnavailableView {
                        Label("Camera access is off", icon: .camera)
                    } description: {
                        Text(
                            status == .restricted
                                ? "Camera access is restricted on this device. Check Settings, or type or paste a code below."
                                : "Turn on Camera for Cubby in Settings to scan barcodes, or type or paste a code below."
                        )
                    } actions: {
                        Button("Open Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }
                        .accessibilityIdentifier("scanner.openSettings")
                    }
                    .padding(messageInsets)
                    .onChange(of: scenePhase) { _, phase in
                        if phase == .active { status = AVCaptureDevice.authorizationStatus(for: .video) }
                    }
                default:
                    // The button asks the system; it never stands in for the system's own Allow choice.
                    ContentUnavailableView {
                        Label("Scan with the camera", icon: .camera)
                    } description: {
                        Text(
                            "Cubby uses the camera to read barcodes and labels. You can also type a code below."
                        )
                    } actions: {
                        Button("Use Camera") { Task { await requestAccess() } }
                    }
                    .padding(messageInsets)
                    .task {
                        if status == .notDetermined { await requestAccess() }
                    }
                }
            } else {
                ContentUnavailableView(
                    "No camera on this device",
                    systemImage: CubbyIcon.noMatch.systemName,
                    description: Text("Type or paste a code below.")
                )
                .padding(messageInsets)
            }
        }

        private func requestAccess() async {
            _ = await AVCaptureDevice.requestAccess(for: .video)
            status = AVCaptureDevice.authorizationStatus(for: .video)
        }
    }

    @MainActor
    @Observable
    final class ScannerStartupState {
        var error: String?

        func start(_ operation: () throws -> Void) {
            do {
                try operation()
                error = nil
            } catch {
                // device-error-ok: the scanner
                self.error = error.localizedDescription
                Diagnostics.report(error, context: "scanner.start")
            }
        }
    }

    /// Wraps `DataScannerViewController`. Both `recognizesMultipleItems` and
    /// `isHighFrameRateTrackingEnabled` are init-only, so they are fixed in `makeUIViewController`.
    ///
    /// `RecognizedItem` is not `Sendable` (it carries a `VNBarcodeObservation`), so the delegate
    /// extracts the payload string on the main actor and hands only that string on.
    struct DataScannerView: UIViewControllerRepresentable {
        let onRead: (String) -> Void
        var annotate: ((String) -> ShelfAnnotation?)? = nil
        var shutter: CameraShutter? = nil
        let startup: ScannerStartupState

        /// Live labels are capped so a dense shelf stays readable; the rest stay highlighted only.
        static let overlayLimit = 6

        static let symbologies: [VNBarcodeSymbology] = [
            .ean13, .ean8, .upce, .code128, .itf14, .dataMatrix, .qr,
        ]

        func makeUIViewController(context: Context) -> DataScannerViewController {
            let controller = DataScannerViewController(
                recognizedDataTypes: [.barcode(symbologies: Self.symbologies)],
                qualityLevel: .balanced,
                recognizesMultipleItems: true,
                isHighFrameRateTrackingEnabled: true,
                isPinchToZoomEnabled: true,
                isGuidanceEnabled: true,
                isHighlightingEnabled: true
            )
            controller.delegate = context.coordinator
            context.coordinator.start(controller, state: startup)
            // The still comes from the scanner's own session: a second capture session would stop it.
            shutter?.take = { [weak controller] in
                guard let controller, controller.isScanning else { throw CameraShutter.Failure.notRunning }
                let image = try await controller.capturePhoto()
                guard let data = image.jpegData(compressionQuality: 1) else {
                    throw CameraShutter.Failure.encoding
                }
                return data
            }
            return controller
        }

        func updateUIViewController(_ controller: DataScannerViewController, context: Context) {
            context.coordinator.onRead = onRead
            context.coordinator.annotate = annotate
            // Session state moved (a row verified, a scan resolved): relabel what is in view.
            context.coordinator.relabel()
            if !controller.isScanning, startup.error == nil {
                context.coordinator.start(controller, state: startup)
            }
        }

        static func dismantleUIViewController(
            _ controller: DataScannerViewController, coordinator: Coordinator
        ) {
            coordinator.startTask?.cancel()
            controller.stopScanning()
            coordinator.removeAllLabels()
        }

        func makeCoordinator() -> Coordinator { Coordinator(onRead: onRead, annotate: annotate) }

        /// Besides forwarding payloads, keeps one hosted `ShelfLabel` per recognized item in the
        /// scanner's `overlayContainerView`, moved every frame VisionKit reports new bounds.
        final class Coordinator: NSObject, DataScannerViewControllerDelegate {
            var onRead: (String) -> Void
            var annotate: ((String) -> ShelfAnnotation?)?
            /// The last `allItems` VisionKit reported; `recognizedItems` on the controller is an
            /// async stream, so the delegate keeps the snapshot a relabel needs.
            private var visible: [RecognizedItem] = []
            private var starting = false
            var startTask: Task<Void, Never>?
            private var labels:
                [RecognizedItem.ID: (host: UIHostingController<ShelfLabel>, annotation: ShelfAnnotation)] =
                    [:]

            init(onRead: @escaping (String) -> Void, annotate: ((String) -> ShelfAnnotation?)?) {
                self.onRead = onRead
                self.annotate = annotate
            }

            func start(_ controller: DataScannerViewController, state: ScannerStartupState) {
                guard !starting else { return }
                starting = true
                // Publish a startup failure after the representable's update has completed.
                startTask = Task { @MainActor [weak controller] in
                    defer { starting = false }
                    guard !Task.isCancelled, let controller, !controller.isScanning else { return }
                    state.start { try controller.startScanning() }
                }
            }

            func dataScanner(
                _ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem],
                allItems: [RecognizedItem]
            ) {
                for item in addedItems {
                    if case .barcode(let barcode) = item, let payload = barcode.payloadStringValue {
                        onRead(payload)
                    }
                }
                place(allItems, in: dataScanner)
            }

            func dataScanner(
                _ dataScanner: DataScannerViewController, didUpdate updatedItems: [RecognizedItem],
                allItems: [RecognizedItem]
            ) {
                place(allItems, in: dataScanner)
            }

            func dataScanner(
                _ dataScanner: DataScannerViewController, didRemove removedItems: [RecognizedItem],
                allItems: [RecognizedItem]
            ) {
                visible = allItems
                for item in removedItems { remove(item.id) }
            }

            // MARK: Overlay

            /// Recompute every visible label's text against the current session state.
            func relabel() {
                guard annotate != nil else { return removeAllLabels() }
                for item in visible {
                    guard let entry = labels[item.id] else { continue }
                    if let fresh = annotation(for: item) {
                        if fresh != entry.annotation {
                            entry.host.rootView = ShelfLabel(annotation: fresh)
                            labels[item.id] = (entry.host, fresh)
                            entry.host.view.sizeToFit()
                        }
                    } else {
                        remove(item.id)
                    }
                }
            }

            func removeAllLabels() {
                for id in labels.keys { remove(id) }
            }

            private func place(_ items: [RecognizedItem], in scanner: DataScannerViewController) {
                visible = items
                guard annotate != nil else { return }
                let container = scanner.overlayContainerView
                let live = Set(items.map(\.id))
                for id in labels.keys where !live.contains(id) { remove(id) }
                var budget = DataScannerView.overlayLimit - labels.count
                for item in items {
                    if let entry = labels[item.id] {
                        move(entry.host.view, to: item.bounds, in: container)
                        continue
                    }
                    guard budget > 0, let annotation = annotation(for: item) else { continue }
                    let host = UIHostingController(rootView: ShelfLabel(annotation: annotation))
                    host.view.backgroundColor = .clear
                    host.view.sizeToFit()
                    container.addSubview(host.view)
                    labels[item.id] = (host, annotation)
                    move(host.view, to: item.bounds, in: container)
                    budget -= 1
                }
            }

            /// The label sits just above the code's top edge, clamped inside the viewfinder so a
            /// code at the very top still reads.
            private func move(_ view: UIView, to bounds: RecognizedItem.Bounds, in container: UIView) {
                let size = view.bounds.size
                let x = min(max(bounds.topLeft.x, 0), max(container.bounds.width - size.width, 0))
                let y = max(bounds.topLeft.y - size.height - 6, 0)
                view.frame = CGRect(origin: CGPoint(x: x, y: y), size: size)
            }

            private func remove(_ id: RecognizedItem.ID) {
                labels.removeValue(forKey: id)?.host.view.removeFromSuperview()
            }

            private func annotation(for item: RecognizedItem) -> ShelfAnnotation? {
                guard case .barcode(let barcode) = item, let payload = barcode.payloadStringValue else {
                    return nil
                }
                return annotate?(payload)
            }

            func dataScanner(_ dataScanner: DataScannerViewController, didTapOn item: RecognizedItem) {
                if case .barcode(let barcode) = item, let payload = barcode.payloadStringValue {
                    onRead(payload)
                }
            }
        }
    }

    /// One floating label: title, an optional detail line, and a tone stripe.
    struct ShelfLabel: View {
        let annotation: ShelfAnnotation

        private var tone: Color {
            switch annotation.tone {
            case .expected: CubbyTokens.interaction
            case .verified: CubbyTokens.positive
            case .unexpected: CubbyTokens.warning
            case .pending: CubbyTokens.graphiteSecondary
            }
        }

        var body: some View {
            HStack(spacing: CubbyTokens.Space.sm) {
                // token-ok: micro-geometry corner radius smaller than chip token
                RoundedRectangle(cornerRadius: 1, style: .continuous).fill(tone).frame(width: 3)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(annotation.title).font(.cubbyLabel).foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(1)
                    if let detail = annotation.detail {
                        Text(detail).font(.cubbyData).foregroundStyle(tone).lineLimit(1)
                    }
                }
            }
            .padding(.vertical, CubbyTokens.Space.xs)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .frame(maxWidth: 220, alignment: .leading)
            .background(
                CubbyTokens.surface.opacity(0.94),
                in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                    .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
            )
            .fixedSize(horizontal: false, vertical: true)
            .darkChromeOverMedia()
        }
    }
#endif
