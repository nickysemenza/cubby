import CubbyKitCore
import SwiftUI

#if os(iOS)
    import UIKit
#endif

#if os(macOS)
    import AppKit
#endif

package extension View {
    /// Screen-level keyboard dismissal without overriding the system's surface or scroll edges.
    func cubbyScreen() -> some View {
        scrollDismissesKeyboard(.interactively)
    }

    /// A "Done" key above the software keyboard for a field or its containing editor.
    func keyboardDismissBar() -> some View {
        modifier(KeyboardDismissBar())
    }

    /// A leading glyph column whose width grows with Dynamic Type, so a scaled glyph is never
    /// clipped by a fixed slot and the row's text stays aligned across rows.
    func cubbyIconSlot(width: CGFloat = 20, relativeTo textStyle: Font.TextStyle = .body) -> some View {
        modifier(IconSlot(width: width, textStyle: textStyle))
    }

    /// Compact single-line rows can grow for wrapping and Dynamic Type.
    #if os(iOS)
        func compactRecordRows() -> some View {
            font(.subheadline)
                .environment(\.defaultMinListRowHeight, CubbyTokens.touchTarget)
        }
    #endif
}

private struct IconSlot: ViewModifier {
    @ScaledMetric private var width: CGFloat

    init(width: CGFloat, textStyle: Font.TextStyle) {
        _width = ScaledMetric(wrappedValue: width, relativeTo: textStyle)
    }

    func body(content: Content) -> some View {
        content.frame(width: width)
    }
}

/// The one failed-load state for a screen or sheet body whose content never arrived: what failed,
/// the raw server message, and Retry. A section or slot beside loaded content uses
/// `InlineLoadFailure` instead.
package struct LoadFailureView: View {
    package let title: String
    package let diagnostic: ErrorDiagnostic
    package let retry: @MainActor () async -> Void

    package init(title: String, diagnostic: ErrorDiagnostic, retry: @escaping @MainActor () async -> Void) {
        self.title = title
        self.diagnostic = diagnostic
        self.retry = retry
    }

    package var body: some View {
        ContentUnavailableView {
            Label(title, icon: .warning)
        } description: {
            DiagnosticMessage(diagnostic: diagnostic)
        } actions: {
            Button("Retry") { Task { await retry() } }
                .buttonStyle(.bordered)
        }
    }
}

package extension LoadFailureView {
    init(title: String, message: String, retry: @escaping @MainActor () async -> Void) {
        self.init(title: title, diagnostic: .from(message: message), retry: retry)
    }
}

/// A failed load inside a section or slot whose siblings stay visible. The warning tone is paired
/// with the symbol, never color alone. `isRetrying` keeps the message up while a retry runs.
package struct InlineLoadFailure: View {
    package let diagnostic: ErrorDiagnostic
    package var isRetrying = false
    package let retry: @MainActor () async -> Void

    package init(
        diagnostic: ErrorDiagnostic,
        isRetrying: Bool = false,
        retry: @escaping @MainActor () async -> Void
    ) {
        self.diagnostic = diagnostic
        self.isRetrying = isRetrying
        self.retry = retry
    }

    // Retry sits below the message, never beside it: side by side, a long server message in a
    // narrow column squeezed Retry into a one-character vertical strip.
    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Label {
                DiagnosticMessage(diagnostic: diagnostic)
            } icon: {
                Image(.warning)
            }
            .font(.callout)
            .foregroundStyle(CubbyTokens.warning)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: CubbyTokens.Space.sm) {
                // Borderless so a List row fires only the button, not a row-wide tap.
                // The frame sits inside the label: outside it, it grows layout but not the hit area.
                Button {
                    Task { await retry() }
                } label: {
                    Label("Retry", icon: .refresh)
                        .lineLimit(1)
                        .frame(
                            minWidth: retryTarget,
                            minHeight: retryTarget
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .disabled(isRetrying)
                .fixedSize()
                .layoutPriority(1)
                if isRetrying { LoadingIndicator(label: "Retrying") }
            }
        }
    }

    private var retryTarget: CGFloat { CubbyTokens.hitTarget }
}

package extension InlineLoadFailure {
    init(message: String, isRetrying: Bool = false, retry: @escaping @MainActor () async -> Void) {
        self.init(diagnostic: .from(message: message), isRetrying: isRetrying, retry: retry)
    }
}

/// A write the user asked for (a save, an accept) that the server refused. Not a failed load:
/// the user's input stays where it is, and the raw message sits above it. Retry resends the same
/// mutation, so the caller owns `canRetry` (still valid, nothing in flight); pass no `retry`
/// where the failed action's own control is how the user tries again.
package struct ActionFailureNotice: View {
    package var title = "Couldn't save"
    package let diagnostic: ErrorDiagnostic
    package var canRetry = true
    package var retry: (() -> Void)?

    package init(
        title: String = "Couldn't save",
        diagnostic: ErrorDiagnostic,
        canRetry: Bool = true,
        retry: (() -> Void)? = nil
    ) {
        self.title = title
        self.diagnostic = diagnostic
        self.canRetry = canRetry
        self.retry = retry
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Label {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(title).font(.callout.weight(.semibold))
                    DiagnosticMessage(diagnostic: diagnostic)
                        .font(.callout)
                        .foregroundStyle(CubbyTokens.foreground)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } icon: {
                Image(.error)
            }
            .foregroundStyle(CubbyTokens.destructive)
            if let retry {
                // Borderless so a List row fires only the button, not a row-wide tap.
                // The frame sits inside the label: outside it, it grows layout but not the hit area.
                Button(action: retry) {
                    Text("Retry")
                        .frame(
                            minWidth: CubbyTokens.touchTarget,
                            minHeight: CubbyTokens.touchTarget, alignment: .leading
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .disabled(!canRetry)
            }
        }
    }
}

package extension ActionFailureNotice {
    init(title: String = "Couldn't save", message: String, canRetry: Bool = true, retry: (() -> Void)? = nil)
    {
        self.init(title: title, diagnostic: .from(message: message), canRetry: canRetry, retry: retry)
    }
}

/// Summary and recovery stay in place while the full diagnostic opens in its own sheet.
package struct DiagnosticMessage: View {
    package let diagnostic: ErrorDiagnostic
    @State private var showingDetails = false

    package init(diagnostic: ErrorDiagnostic) { self.diagnostic = diagnostic }
    package init(message: String) { self.init(diagnostic: .from(message: message)) }

    private var references: String {
        [
            diagnostic.httpStatus.map { "HTTP \($0)" }, diagnostic.code,
            diagnostic.serverSentryEventId.map { "Server Sentry \($0)" },
            diagnostic.clientSentryEventId.map { "Client Sentry \($0)" },
            diagnostic.cfRayId.map { "CF Ray \($0)" }, diagnostic.requestId.map { "Request \($0)" },
        ].compactMap { $0 }.joined(separator: " · ")
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(diagnostic.summary)
                .font(.footnote)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            if !references.isEmpty {
                Text(references)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            ViewThatFits(in: .horizontal) {
                HStack { actions }
                VStack(alignment: .leading) { actions }
            }
            .font(.caption)
            .buttonStyle(.borderless)
            .foregroundStyle(CubbyTokens.interaction)
        }
        .sheet(isPresented: $showingDetails) {
            ErrorReportSheet(diagnostic: diagnostic).nativeSheet(.errorReport)
        }
    }

    @ViewBuilder private var actions: some View {
        if diagnostic.hasTechnicalDetails {
            Button("Details") { showingDetails = true }
        }
        DiagnosticCopyButton(title: "Copy", text: diagnostic.copyableReport)
        if let url = diagnostic.serverSentryURL ?? diagnostic.clientSentryURL {
            Link(destination: url) { Label("Sentry", icon: .externalLink) }
        }
    }
}

/// A `ProgressView` with an accessibility label — a bare `ProgressView()` reads nothing to
/// VoiceOver. Use the plain initializer inline (a button spinner, a row); use `.screen(label:)`
/// when it is the entire body of a loading screen, centered and filling the available space.
package struct LoadingIndicator: View {
    package var label: String = "Loading"

    package init(label: String = "Loading") {
        self.label = label
    }

    package var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            ProgressView().controlSize(.small).accessibilityHidden(true)
            Text(label)
        }
        .font(.callout)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .combine)
    }

    package static func screen(label: String = "Loading") -> some View {
        ProgressView(label)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// A compact spinner without visible text for tight slots (toolbars, inline badges, button
    /// overlays) that still speaks a label to VoiceOver (or stays hidden when sibling text names
    /// the work).
    package static func spinner(
        label: String = "Loading",
        controlSize: ControlSize = .small,
        hiddenFromAccessibility: Bool = false
    ) -> some View {
        ProgressView()
            .controlSize(controlSize)
            .accessibilityLabel(label)
            .accessibilityHidden(hiddenFromAccessibility)
    }

    /// An indeterminate linear progress bar with an explicit VoiceOver label.
    package static func linear(label: String, value: String? = nil) -> some View {
        ProgressView()
            .progressViewStyle(.linear)
            .accessibilityLabel(label)
            .accessibilityValue(value ?? "")
    }
}

/// Content-based stable identity for `ForEach` over sequences without a unique `Identifiable` key
/// (prose lines, badge lists, table cells). Keys each element by its semantic key plus per-key
/// occurrence count so sibling identities survive insertions without colliding on equal values.
package struct StableItem<Element>: Identifiable {
    package struct StableID: Hashable {
        let key: AnyHashable
        let occurrence: Int
    }

    package let id: StableID
    package let value: Element
    package let position: Int
}

package extension Sequence {
    func stableKeyed<Key: Hashable>(by key: (Element) -> Key) -> [StableItem<Element>] {
        var counts: [Key: Int] = [:]
        var result: [StableItem<Element>] = []
        for (position, element) in enumerated() {
            let semantic = key(element)
            let occurrence = counts[semantic, default: 0]
            counts[semantic] = occurrence + 1
            result.append(
                StableItem(
                    id: .init(key: AnyHashable(semantic), occurrence: occurrence),
                    value: element,
                    position: position
                )
            )
        }
        return result
    }
}

/// A shared shortcut: a compact horizontal label on Mac and a touch-sized tile on iOS.
package struct ActionTile: View {
    package let title: String
    package let symbol: CubbyIcon
    package var detail: String?

    package nonisolated init(title: String, symbol: CubbyIcon, detail: String? = nil) {
        self.title = title
        self.symbol = symbol
        self.detail = detail
    }

    package var body: some View {
        #if os(macOS)
            let layout = AnyLayout(HStackLayout(alignment: .center, spacing: CubbyTokens.Space.sm))
        #else
            let layout = AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.sm))
        #endif
        layout {
            Image(symbol)
                .font(.body)
                .foregroundStyle(CubbyTokens.interaction)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(title)
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.foreground)
                    .multilineTextAlignment(.leading)
                if let detail {
                    Text(detail)
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .padding(CubbyTokens.Space.md)
        .frame(minHeight: minimumHeight, maxHeight: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous).fill(
                CubbyTokens.surface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous)
                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
        )
        .contentShape(RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous))
    }

    private var minimumHeight: CGFloat {
        #if os(macOS)
            44
        #else
            84
        #endif
    }
}

/// Two equal columns on the 12pt rhythm — the shape every grid on these screens uses.
package let cubbyTwoColumns = [
    GridItem(.adaptive(minimum: 160), spacing: CubbyTokens.Space.md)
]

/// SwiftUI focus state, not a UIKit `resignFirstResponder` hack: the modifier owns a focus flag
/// for the field it wraps and clears it from the Done key.
private struct KeyboardDismissBar: ViewModifier {
    func body(content: Content) -> some View {
        #if os(iOS)
            content
                .toolbar {
                    ToolbarItemGroup(placement: .keyboard) {
                        Spacer()
                        // A Form-level focus binding does not own its descendants' focus.
                        Button("Done") {
                            UIApplication.shared.sendAction(
                                #selector(UIResponder.resignFirstResponder),
                                to: nil, from: nil, for: nil)
                        }
                        .font(.cubbyBody.weight(.semibold))
                    }
                }
        #else
            content
        #endif
    }
}

/// Presentation role is a property of a task, independent of how its fields are laid out.
package enum NativeSheetPurpose {
    case adjustment, picker, editor, photo, photoImport, photoReview, preview, errorReport
}

package extension EnvironmentValues {
    /// Captures the app root's system color scheme so sheets and popovers presented from dark
    /// overlays (such as the live camera surface) restore the active Light/Dark appearance.
    @Entry var presentationColorScheme: ColorScheme?
    /// Simulates Reduce Motion inside design-system previews without requiring a system toggle.
    @Entry var previewReduceMotion = false
}

package extension View {
    /// Keeps live camera chrome dark over video without leaking dark mode into presented sheets.
    func darkChromeOverMedia() -> some View {
        environment(\.colorScheme, .dark)
    }

    /// Overrides the active Light / Warm Dark appearance for design-system previews. Passes through
    /// unchanged when `scheme` is nil so the enclosing app appearance wins.
    func previewAppearance(_ scheme: ColorScheme?) -> some View {
        modifier(PreviewAppearance(scheme: scheme))
    }

    /// Restores the root presentation color scheme on sheets, full-screen covers, and popovers.
    func restorePresentationColorScheme() -> some View {
        modifier(RestorePresentationColorScheme())
    }

    func nativeSheet(_ purpose: NativeSheetPurpose) -> some View {
        modifier(NativeSheetPresentation(purpose: purpose))
    }
}

private struct PreviewAppearance: ViewModifier {
    let scheme: ColorScheme?
    @Environment(\.colorScheme) private var envColorScheme
    @Environment(\.presentationColorScheme) private var envPresentationColorScheme

    func body(content: Content) -> some View {
        content
            .environment(\.colorScheme, scheme ?? envColorScheme)
            .environment(\.presentationColorScheme, scheme ?? envPresentationColorScheme)
    }
}

private struct RestorePresentationColorScheme: ViewModifier {
    @Environment(\.presentationColorScheme) private var presentationColorScheme
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content.environment(\.colorScheme, presentationColorScheme ?? colorScheme)
    }
}

private struct NativeSheetPresentation: ViewModifier {
    let purpose: NativeSheetPurpose
    @State private var detent: PresentationDetent = .medium
    #if os(macOS)
        // Q1b: the photo review sheet tracks the window instead of a fixed size that clipped on
        // a large display and wasted space on a small one. Read once in `.task` (the window isn't
        // reliably available before the sheet's first layout pass) rather than reactively — good
        // enough for "opens sized to the window", not worth a live-resize observer.
        @State private var windowSize = CGSize(width: 960, height: 620)
    #endif

    func body(content: Content) -> some View {
        let base = content.restorePresentationColorScheme()
        #if os(macOS)
            switch purpose {
            case .errorReport:
                base.presentationSizing(.form)
                    .frame(minWidth: 420, idealWidth: 560, minHeight: 380, idealHeight: 580)
            case .adjustment:
                base.presentationSizing(.form)
                    .frame(minWidth: 320, idealWidth: 380, minHeight: 220)
            case .picker, .editor:
                base.presentationSizing(.form)
                    .frame(minWidth: 360, idealWidth: 560, minHeight: 360, idealHeight: 620)
            case .photoImport:
                base.presentationSizing(.form)
                    .frame(minWidth: 420, idealWidth: 580, minHeight: 320, idealHeight: 520)
            case .photoReview:
                base.presentationSizing(.page)
                    .frame(
                        minWidth: 480, idealWidth: photoReviewSheetSize.width,
                        minHeight: 420, idealHeight: photoReviewSheetSize.height
                    )
                    .task { windowSize = NSApp.keyWindow?.frame.size ?? windowSize }
            case .photo, .preview:
                base.presentationSizing(.page)
                    .frame(
                        minWidth: 480, idealWidth: photoSheetSize.width,
                        minHeight: 420, idealHeight: photoSheetSize.height
                    )
                    .task { windowSize = NSApp.keyWindow?.frame.size ?? windowSize }
            }
        #else
            switch purpose {
            case .adjustment, .errorReport:
                base.presentationSizing(.form)
                    .presentationDetents([.medium, .large], selection: $detent)
                    .presentationDragIndicator(.visible)
            case .picker, .editor:
                base.presentationSizing(.form).presentationDetents([.large])
            case .photoImport:
                base.presentationSizing(.form)
                    .presentationBackground(CubbyTokens.canvas)
                    .presentationDetents([.medium, .large], selection: $detent)
                    .presentationDragIndicator(.visible)
            case .photo, .photoReview, .preview:
                base.presentationSizing(.page).presentationDetents([.large])
            }
        #endif
    }

    #if os(macOS)
        private var photoReviewSheetSize: CGSize {
            CGSize(
                width: max(480, min(windowSize.width * 0.8, 1050)),
                height: max(420, min(windowSize.height * 0.7, 680)))
        }

        /// ~85% of the window, capped so it never dwarfs a large display and floored so it never
        /// shrinks to uselessness on a small one.
        private var photoSheetSize: CGSize {
            CGSize(
                width: max(480, min(windowSize.width * 0.85, 1400)),
                height: max(420, min(windowSize.height * 0.85, 1000)))
        }
    #endif
}
