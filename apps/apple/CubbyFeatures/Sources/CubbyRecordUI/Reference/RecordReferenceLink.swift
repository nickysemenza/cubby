import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The one way a screen names another record: tinted and openable while the record is live,
/// plain for the record already on screen, struck through once deleted, and pointed at the
/// survivor once merged. `.inline` sits in prose and value columns; `.chip` adds the mark and
/// pill chrome. Every reference carries Open, Copy link, Copy shortcode and Share, and on iOS a
/// long press peeks at the record.
package struct RecordReferenceLink: View {
    package enum Style { case inline, chip, field }

    package let ref: RecordReference
    package var style: Style = .inline
    /// Draws the mark before an `.inline` reference too; a `.chip` always has one.
    package var showsMark = false
    package var alignment: TextAlignment = .leading
    /// False inside a row that already owns a context menu (a detail field's Explain menu): a
    /// nested menu would mask the row's on iOS, so the row adds `RecordReferenceMenuItems` itself.
    package var hasMenu = true
    /// Optional explicit open action for hosts outside the main `NavigationStack` (such as the
    /// macOS Settings window, which routes into the main window instead of pushing locally).
    package var openAction: (() -> Void)? = nil

    package init(
        ref: RecordReference,
        style: Style = .inline,
        showsMark: Bool = false,
        alignment: TextAlignment = .leading,
        hasMenu: Bool = true,
        openAction: (() -> Void)? = nil
    ) {
        self.ref = ref
        self.style = style
        self.showsMark = showsMark
        self.alignment = alignment
        self.hasMenu = hasMenu
        self.openAction = openAction
    }

    package var body: some View {
        let link = Group {
            if ref.opens {
                if let openAction {
                    Button(action: openAction) {
                        RecordReferenceLabel(ref: ref, chrome: chrome, alignment: alignment)
                    }
                    .buttonStyle(.plain)
                } else {
                    NavigationLink(value: ref.route) {
                        RecordReferenceLabel(ref: ref, chrome: chrome, alignment: alignment)
                    }
                    .buttonStyle(.plain)
                }
            } else {
                RecordReferenceLabel(ref: ref, chrome: chrome, alignment: alignment)
            }
        }
        .multilineTextAlignment(alignment)
        if hasMenu {
            link.modifier(RecordReferenceMenu(ref: ref, openAction: openAction))
        } else {
            link
        }
    }

    private var chrome: RecordReferenceLabel.Chrome {
        switch style {
        case .field: .field
        case .chip: .chip
        case .inline: showsMark ? .markedInline : .inline
        }
    }
}

/// The reference's face without any action: mark, label and muted qualifier.
struct RecordReferenceLabel: View {
    enum Chrome { case inline, markedInline, chip, field }

    /// The reference as the caller built it; a bare code is named from `ReferenceTitleStore`.
    let given: RecordReference
    var chrome: Chrome = .inline
    var alignment: TextAlignment = .leading
    @Environment(AppModel.self) private var appModel: AppModel?

    init(ref: RecordReference, chrome: Chrome = .inline, alignment: TextAlignment = .leading) {
        self.given = ref
        self.chrome = chrome
        self.alignment = alignment
    }

    private var ref: RecordReference { given.resolved(in: appModel) }

    private var frameAlignment: Alignment {
        switch alignment {
        case .trailing: .trailing
        case .center: .center
        case .leading: .leading
        }
    }

    var body: some View {
        let face = HStack(spacing: CubbyTokens.Space.xs) {
            if chrome != .inline { EntityIdentityMark(ref: ref) }
            title
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(ref.accessibilityLabel)
        .accessibilityAddTraits(ref.opens ? .isLink : [])
        .task(id: given) { given.requestTitle(in: appModel) }
        if chrome == .chip || chrome == .field {
            let chipped =
                face
                .lineLimit(1)
                .truncationMode(.tail)
                .chipChrome()
                .help(ref.label)
            if chrome == .field {
                chipped
                    .frame(
                        minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget,
                        alignment: frameAlignment
                    )
                    .contentShape(Rectangle())
            } else {
                chipped
            }
        } else {
            face.help(ref.label)
        }
    }

    private var title: Text {
        var text = Text(ref.label).foregroundStyle(tint)
        if ref.state == .deleted { text = text.strikethrough() }
        if let qualifier = ref.shownQualifier {
            text = Text("\(text) \(Text("· \(qualifier)").foregroundStyle(.secondary))")
        }
        // Only a chip has room for the fact; an inline reference sits inside a sentence.
        if (chrome == .chip || chrome == .field), let fact = ref.fact, !fact.isEmpty {
            text = Text("\(text)  \(Text(fact).monospacedDigit().foregroundStyle(.secondary))")
        }
        return text
    }

    private var tint: Color {
        switch ref.state {
        case .live, .merged: CubbyTokens.interaction
        case .current: CubbyTokens.foreground
        case .deleted: CubbyTokens.graphiteSecondary
        }
    }
}

/// Open / Copy link / Copy shortcode / Share for any reference, with its preview: the long-press
/// peek on iOS, a Preview item on Mac.
package struct RecordReferenceMenu: ViewModifier {
    let ref: RecordReference
    var openAction: (() -> Void)? = nil
    @Environment(AppModel.self) private var appModel
    #if os(macOS)
        @State private var previewing = false
    #endif

    package init(ref: RecordReference, openAction: (() -> Void)? = nil) {
        self.ref = ref
        self.openAction = openAction
    }

    package func body(content: Content) -> some View {
        #if os(iOS)
            content.contextMenu {
                RecordReferenceMenuItems(ref: ref, openAction: openAction)
            } preview: {
                RecordPeek(ref: ref).environment(appModel)
            }
        #else
            content
                .contextMenu {
                    if ref.opens {
                        Button("Preview", systemImage: CubbyIcon.show.systemName) { previewing = true }
                    }
                    RecordReferenceMenuItems(ref: ref, openAction: openAction)
                }
                .popover(isPresented: $previewing) {
                    RecordPeek(ref: ref, interactive: true).environment(appModel)
                }
        #endif
    }
}

/// A reference's menu items, for a row whose own context menu also names the record.
package struct RecordReferenceMenuItems: View {
    let ref: RecordReference
    var openAction: (() -> Void)? = nil
    @Environment(AppModel.self) private var appModel

    package init(ref: RecordReference, openAction: (() -> Void)? = nil) {
        self.ref = ref
        self.openAction = openAction
    }

    package var body: some View {
        let url = appModel.webHandoff.url(.record(key: ref.entity, id: ref.targetID))
        Section(ref.label) {
            if ref.opens {
                Button("Open", systemImage: CubbyIcon.open.systemName) {
                    if let openAction {
                        openAction()
                    } else {
                        appModel.navigator.openRecord(RecordSelection(key: ref.entity, id: ref.targetID))
                    }
                }
                #if os(macOS)
                    OpenInNewWindowButton(record: RecordSelection(key: ref.entity, id: ref.targetID))
                #endif
            }
        }
        Section {
            Button("Copy link", systemImage: CubbyIcon.link.systemName) { Clipboard.copy(url.absoluteString) }
            if let shortcode = ref.shortcode {
                Button("Copy shortcode", systemImage: CubbyIcon.copy.systemName) {
                    Clipboard.copy(shortcode)
                }
            }
            ShareLink(item: url, subject: Text(ref.label)) {
                Label("Share", icon: .share)
            }
        }
    }
}
