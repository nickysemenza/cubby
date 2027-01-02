import CubbyKitCore
import SwiftUI

/// What a burst of photos is of. The tag rides along with each still so the review deck can show
/// it and group by it; it never writes anything by itself.
package enum CaptureTag: String, CaseIterable, Identifiable, Hashable {
    case receipt, pantry, wardrobe, label

    package var id: Self { self }

    package var title: String {
        switch self {
        case .receipt: "Receipt"
        case .pantry: "Pantry"
        case .wardrobe: "Wardrobe"
        case .label: "Label"
        }
    }

    package var symbol: CubbyIcon {
        switch self {
        case .receipt: .receipt
        case .pantry: .pantry
        case .wardrobe: .apparel
        case .label: .recognizeText
        }
    }
}

/// One still in the burst tray.
package struct CaptureTrayShot: Identifiable {
    package let id: String
    package let preview: CGImage
    package let tag: CaptureTag

    package init(id: String, preview: CGImage, tag: CaptureTag) {
        self.id = id
        self.preview = preview
        self.tag = tag
    }
}

/// The Camera Capture Tray under the viewfinder: tag chips (`Receipt · Pantry · Wardrobe · Label`),
/// the live burst thumbnail strip with its `N captured` count, the shutter, and the `Review N →`
/// pill that opens the stacked review deck. Presentation only; the caller owns the shots.
package struct CameraCaptureTrayView: View {
    @Binding package var tag: CaptureTag
    package let shots: [CaptureTrayShot]
    package var isCapturing = false
    /// Hides the shutter when the camera is not live (simulator, library mode).
    package var showsShutter = true
    package let onShutter: () -> Void
    package let onReview: () -> Void
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion

    private var reduceMotion: Bool { systemReduceMotion || previewReduceMotion }

    package init(
        tag: Binding<CaptureTag>, shots: [CaptureTrayShot], isCapturing: Bool = false,
        showsShutter: Bool = true, onShutter: @escaping () -> Void, onReview: @escaping () -> Void
    ) {
        _tag = tag
        self.shots = shots
        self.isCapturing = isCapturing
        self.showsShutter = showsShutter
        self.onShutter = onShutter
        self.onReview = onReview
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            tagChips
            HStack {
                Text(shots.isEmpty ? "Nothing captured yet" : "\(shots.count) captured")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer()
                if !shots.isEmpty {
                    Text("Review every photo before anything is added")
                        .font(.caption2)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
            }
            if !shots.isEmpty { burstStrip }
            HStack(spacing: CubbyTokens.Space.md) {
                lastShot
                Spacer(minLength: 0)
                if showsShutter { shutter }
                Spacer(minLength: 0)
                reviewPill
            }
        }
        .padding(CubbyTokens.Space.md)
        // The tray sits in the camera's Liquid Glass panel: a translucent wash lets the glass show
        // through, and concentric corners follow the panel's curve at this inset.
        .background(CubbyTokens.tray.opacity(0.35), in: Self.shape)
        .overlay {
            Self.shape
                .stroke(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                .padding(CubbyTokens.hairlineWidth / 2)
        }
    }

    private static let shape = ConcentricRectangle(
        corners: .concentric(minimum: .fixed(CubbyTokens.Radius.sheet)), isUniform: true)

    private var tagChips: some View {
        ScrollView(.horizontal) {
            HStack(spacing: CubbyTokens.Space.xs) {
                ForEach(CaptureTag.allCases) { option in
                    let selected = option == tag
                    Button {
                        tag = option
                    } label: {
                        Label(option.title, icon: option.symbol)
                            .font(.subheadline.weight(selected ? .semibold : .regular))
                            .foregroundStyle(selected ? CubbyTokens.onAccent : CubbyTokens.foreground)
                            .padding(.horizontal, CubbyTokens.Space.md)
                            .frame(minHeight: CubbyTokens.touchTarget)
                            .background(Capsule().fill(selected ? CubbyTokens.cta : CubbyTokens.surface))
                            .overlay(
                                Capsule().strokeBorder(
                                    selected ? .clear : CubbyTokens.hairline,
                                    lineWidth: CubbyTokens.hairlineWidth)
                            )
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("camera.tag.\(option.rawValue)")
                }
            }
        }
        .scrollIndicators(.hidden)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Capture tag")
    }

    private var burstStrip: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(shots) { shot in
                        Image(decorative: shot.preview, scale: 1)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 48, height: 48)
                            .clipShape(
                                RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                            )
                            .overlay(alignment: .bottomTrailing) {
                                Image(shot.tag.symbol)
                                    .font(.caption2.weight(.bold))
                                    .padding(CubbyTokens.Space.xs)
                                    .background(.ultraThinMaterial, in: Circle())
                                    .padding(CubbyTokens.Space.xs)
                            }
                            .id(shot.id)
                    }
                }
            }
            .scrollIndicators(.hidden)
            .onChange(of: shots.last?.id) { _, last in
                guard let last else { return }
                if reduceMotion {
                    proxy.scrollTo(last, anchor: .trailing)
                } else {
                    withAnimation(.snappy) { proxy.scrollTo(last, anchor: .trailing) }
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(shots.count) photos captured")
    }

    private var lastShot: some View {
        Group {
            if let last = shots.last {
                Image(decorative: last.preview, scale: 1)
                    .resizable()
                    .scaledToFill()
            } else {
                CubbyTokens.well
            }
        }
        .frame(width: 44, height: 44)
        .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
        )
        .accessibilityHidden(true)
    }

    private var shutter: some View {
        Button(action: onShutter) {
            ZStack {
                Circle().strokeBorder(CubbyTokens.foreground, lineWidth: 3)
                Circle().fill(CubbyTokens.surface).padding(CubbyTokens.Space.sm)
                if isCapturing { LoadingIndicator.spinner(label: "Capturing photo", controlSize: .regular) }
            }
            .frame(width: 68, height: 68)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(isCapturing)
        .accessibilityLabel("Take photo")
        .accessibilityIdentifier("camera.photo.shutter")
    }

    private var reviewPill: some View {
        Button(action: onReview) {
            Text(shots.isEmpty ? "Review" : "Review \(shots.count) →")
                .font(.subheadline.weight(.semibold).monospacedDigit())
        }
        .buttonStyle(.cubbyPrimary)
        .disabled(shots.isEmpty)
        .accessibilityLabel(shots.isEmpty ? "Review" : "Review \(shots.count) photos")
        .accessibilityIdentifier("camera.photo.review")
    }
}
