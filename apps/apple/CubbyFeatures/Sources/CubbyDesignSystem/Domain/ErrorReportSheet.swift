import CubbyKitCore
import SwiftUI

package struct ErrorReportSheet: View {
    package let diagnostic: ErrorDiagnostic
    package var onRetry: (() -> Void)?
    package var onDismiss: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @State private var rawExpanded: Bool

    package init(diagnostic: ErrorDiagnostic, onRetry: (() -> Void)? = nil, onDismiss: (() -> Void)? = nil) {
        self.diagnostic = diagnostic
        self.onRetry = onRetry
        self.onDismiss = onDismiss
        _rawExpanded = State(
            initialValue: diagnostic.validationIssues.isEmpty && diagnostic.causes.isEmpty
                && diagnostic.httpFailure == nil)
    }

    package var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    header
                    references
                    validation
                    causes
                    upstream
                    if let raw = diagnostic.rawDetails, !raw.isEmpty, raw != diagnostic.summary {
                        SheetCard {
                            DisclosureGroup("Raw details", isExpanded: $rawExpanded) {
                                codeBox(raw)
                            }
                        }
                    }
                }
                .padding(CubbyTokens.Space.md)
            }
            .background(CubbyTokens.canvas)
            .navigationTitle("Error report")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: close).keyboardShortcut(.cancelAction)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                HStack {
                    DiagnosticCopyButton(title: "Copy details", text: diagnostic.copyableReport)
                        .buttonStyle(.cubbySecondary)
                    Spacer()
                    if let onRetry {
                        Button(SharedCopy.Failure.retry) {
                            onRetry()
                            close()
                        }
                        .buttonStyle(.cubbyPrimary)
                    }
                }
                .padding(CubbyTokens.Space.md)
                .background(.bar)
            }
        }
    }

    private func close() {
        if let onDismiss { onDismiss() } else { dismiss() }
    }

    private var headerIcon: (symbol: CubbyIcon, tint: Color) {
        switch diagnostic.title {
        case "Offline": (.offline, CubbyTokens.warningInk)
        case "Request timed out": (.overdue, CubbyTokens.warningInk)
        default: (diagnostic.httpStatus == 426 ? .update : .error, CubbyTokens.destructive)
        }
    }

    private var header: some View {
        SheetCard {
            Label {
                Text(diagnostic.title).font(.headline)
            } icon: {
                let icon = headerIcon
                Image(icon.symbol).foregroundStyle(icon.tint)
            }
            let pills = [diagnostic.httpStatus.map { "HTTP \($0)" }, diagnostic.code, diagnostic.reason]
                .compactMap { $0 }
            if !pills.isEmpty {
                ViewThatFits(in: .horizontal) {
                    HStack { badges(pills) }
                    VStack(alignment: .leading) { badges(pills) }
                }
            }
            Text(diagnostic.summary)
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        }
    }

    private func badges(_ pills: [String]) -> some View {
        ForEach(pills.stableKeyed(by: \.self)) { item in
            Text(item.value)
                .font(.caption2.monospaced())
                .padding(.horizontal, CubbyTokens.Space.sm).padding(.vertical, CubbyTokens.Space.xs)
                .background(
                    CubbyTokens.well,
                    in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous))
        }
    }

    private var references: some View {
        SheetCard(spacing: CubbyTokens.Space.sm) {
            Text("Observability & references").font(.headline)
            reference("Server Sentry", url: diagnostic.serverSentryURL, id: diagnostic.serverSentryEventId)
            reference("Client Sentry", url: diagnostic.clientSentryURL, id: diagnostic.clientSentryEventId)
            reference("Cloudflare Observability", url: diagnostic.cloudflareURL, id: diagnostic.cfRayId)
            metadata("Request ID", diagnostic.requestId)
            let operation = [diagnostic.operation, diagnostic.entity, diagnostic.module, diagnostic.stage]
                .compactMap { $0 }.joined(separator: " · ")
            metadata("Operation", operation)
            metadata("Context", diagnostic.context)
            metadata("URL", diagnostic.failingURL)
            metadata("Error type", diagnostic.errorType)
            // display-format-ok: diagnostic
            metadata("Timestamp", diagnostic.timestamp.formatted(date: .abbreviated, time: .standard))
        }
    }

    @ViewBuilder private func reference(_ label: String, url: URL?, id: String?) -> some View {
        if url != nil || id != nil {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if let url {
                    Link(destination: url) {
                        Label(label, icon: .externalLink)
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.interaction)
                } else {
                    Text(label).font(.caption)
                }
                if let id {
                    HStack(alignment: .center, spacing: CubbyTokens.Space.xs) {
                        Text(id)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                        DiagnosticCopyButton(title: "Copy \(label) ID", text: id, expandHitTarget: true)
                            .labelStyle(.iconOnly)
                            .buttonStyle(.borderless)
                            .font(.caption)
                    }
                }
            }
        }
    }

    @ViewBuilder private func metadata(_ label: String, _ value: String?) -> some View {
        if let value, !value.isEmpty {
            if value.count > 20 || value.contains("\n") {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(label).font(.caption).foregroundStyle(.secondary)
                    Text(value)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                LabeledContent {
                    Text(value)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                        .multilineTextAlignment(.trailing)
                        .fixedSize(horizontal: false, vertical: true)
                } label: {
                    Text(label).font(.caption).foregroundStyle(.secondary)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder private var validation: some View {
        if !diagnostic.validationIssues.isEmpty {
            SheetCard {
                Text("Validation issues").font(.headline)
                ForEach(
                    diagnostic.validationIssues.stableKeyed {
                        "\($0.path.joined(separator: "."))|\($0.code)|\($0.message)"
                    }
                ) { item in
                    let issue = item.value
                    VStack(alignment: .leading) {
                        Text("\(issue.path.joined(separator: ".")) [\(issue.code)]").font(
                            .footnote.monospaced())
                        Text(issue.message).font(.footnote)
                    }
                    .textSelection(.enabled)
                }
            }
        }
    }

    @ViewBuilder private var causes: some View {
        if !diagnostic.causes.isEmpty {
            SheetCard {
                Text("Causes & stack traces").font(.headline)
                ForEach(
                    diagnostic.causes.stableKeyed {
                        "\($0.name)|\($0.code ?? "")|\($0.status.map(String.init) ?? "")|\($0.message)"
                    }
                ) { item in
                    let cause = item.value
                    let heading = [cause.name, cause.code.map { "(\($0))" }, cause.status.map { "[\($0)]" }]
                        .compactMap { $0 }.joined(separator: " ")
                    VStack(alignment: .leading) {
                        Text(heading).font(.footnote.monospaced().weight(.semibold))
                        Text(cause.message).font(.footnote)
                        if let stack = cause.stack { codeBox(stack) }
                    }
                    .textSelection(.enabled)
                }
                if diagnostic.truncatedCauses {
                    Text("Additional causes were omitted by the server.").font(.footnote).foregroundStyle(
                        .secondary)
                }
            }
        }
    }

    @ViewBuilder private var upstream: some View {
        if let http = diagnostic.httpFailure {
            SheetCard {
                Text("Upstream HTTP failure").font(.headline)
                metadata("URL", http.url)
                metadata(
                    "Status",
                    [http.status.map(String.init), http.statusText].compactMap { $0 }.joined(separator: " "))
                metadata("Content type", http.contentType)
                metadata("Elapsed", "\(http.elapsedMs.formatted()) ms")
                if let body = http.body, !body.isEmpty { codeBox(body) }
            }
        }
    }

    private func codeBox(_ text: String) -> some View {
        Text(text)
            .font(.caption2.monospaced())
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(CubbyTokens.Space.sm)
            .background(
                CubbyTokens.well,
                in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous).strokeBorder(
                    CubbyTokens.hairline))
    }
}

package struct DiagnosticCopyButton: View {
    package let title: String
    package let text: () -> String?
    package let expandHitTarget: Bool

    package init(title: String, expandHitTarget: Bool = false, text: @escaping () -> String?) {
        self.title = title
        self.expandHitTarget = expandHitTarget
        self.text = text
    }

    package init(title: String, text: String, expandHitTarget: Bool = false) {
        self.title = title
        self.expandHitTarget = expandHitTarget
        self.text = { text }
    }

    @State private var copied = false

    package var body: some View {
        Button {
            guard let value = text() else { return }
            Clipboard.copy(value)
            copied = true
        } label: {
            Label(copied ? SharedCopy.Diagnostics.copied : title, icon: copied ? .check : .copy)
                .frame(
                    minWidth: expandHitTarget ? CubbyTokens.hitTarget : nil,
                    minHeight: expandHitTarget ? CubbyTokens.hitTarget : nil
                )
                .contentShape(Rectangle())
        }
        .task(id: copied) {
            guard copied else { return }
            do {
                try await ContinuousClock().sleep(for: .seconds(2))
                copied = false
            } catch {}
        }
    }
}
