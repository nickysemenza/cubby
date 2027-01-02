import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Security
import SwiftUI

/// The one screen shown before a credential exists: a centered identity panel with password and
/// Google sign-in plus the host both methods will use.
struct LoginView: View {
    @Environment(AppModel.self) private var model
    @State private var email = ""
    @State private var password = ""
    @State private var submitting = false
    @State private var showServer = false
    @State private var webAuthentication = SystemWebAuthenticationSession()
    @FocusState private var focused: Field?

    private enum Field {
        case email
        case password
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            // The panel centers vertically when it fits and scrolls when it does not (keyboard,
            // accessibility sizes), rather than pinning to the top over an empty lower half.
            GeometryReader { proxy in
                ScrollView {
                    VStack(spacing: CubbyTokens.Space.xl) {
                        SheetCard(padding: CubbyTokens.Space.xl, spacing: CubbyTokens.Space.md) {
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                Text("Cubby")
                                    .font(.cubbyDisplay)
                                    .tracking(-0.6)
                                    .foregroundStyle(CubbyTokens.foreground)
                                Text("Household operating software")
                                    .font(.cubbyBody)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }

                            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                                FieldBox(focused: focused == .email) {
                                    TextField("Email", text: $email)
                                        .textContentType(.username)
                                        .autocorrectionDisabled()
                                        .focused($focused, equals: .email)
                                        #if os(iOS)
                                            .keyboardType(.emailAddress)
                                            .textInputAutocapitalization(.never)
                                        #endif
                                        .onSubmit { focused = .password }
                                }
                                FieldBox(focused: focused == .password) {
                                    SecureField("Password", text: $password)
                                        .textContentType(.password)
                                        .focused($focused, equals: .password)
                                        .onSubmit { Task { await submit() } }
                                }
                                if let error = model.activeError {
                                    // The field values stay; signing in again is the retry.
                                    ActionFailureNotice(
                                        title: error.diagnostic.context == AppModel.expiredContext
                                            ? "Sign in again" : "Couldn’t sign in",
                                        diagnostic: error.diagnostic)
                                }
                            }
                            .disabled(submitting)

                            Button {
                                Task { await submit() }
                            } label: {
                                Group {
                                    if submitting {
                                        LoadingIndicator(label: "Signing in").controlSize(.small)
                                    } else {
                                        Text("Sign in").font(.cubbyTitle)
                                    }
                                }
                                .loginButtonWidth()
                            }
                            .keyboardShortcut(.defaultAction)
                            .buttonStyle(.borderedProminent)
                            .buttonBorderShape(.roundedRectangle(radius: CubbyTokens.Radius.control))
                            .tint(CubbyTokens.interaction)
                            .disabled(!canSubmit)

                            HStack(spacing: CubbyTokens.Space.sm) {
                                Separator()
                                Text("or")
                                    .font(.cubbyLabel)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                                Separator()
                            }

                            Button {
                                Task { await submitGoogle() }
                            } label: {
                                Text("Continue with Google")
                                    .font(.cubbyTitle)
                                    .loginButtonWidth()
                            }
                            .buttonStyle(.bordered)
                            .buttonBorderShape(.roundedRectangle(radius: CubbyTokens.Radius.control))
                            .tint(CubbyTokens.interaction)
                            .disabled(submitting)

                            Button {
                                showServer = true
                            } label: {
                                HStack(spacing: CubbyTokens.Space.xs) {
                                    Text("Signing in to \(model.host)")
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                    Text("·")
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                        .accessibilityHidden(true)
                                    Text("Change").foregroundStyle(CubbyTokens.interaction)
                                }
                                .font(.cubbyLabel)
                                .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel("Server: \(model.host). Change server.")
                            .accessibilityHint("Opens server settings")
                            .disabled(submitting)
                        }
                        .frame(maxWidth: 420)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(CubbyTokens.Space.xl)
                    .frame(minHeight: proxy.size.height)
                }
                .scrollBounceBehavior(.basedOnSize)
            }
            .cubbyScreen()
            .sheet(isPresented: $showServer) {
                NavigationStack { SettingsView() }.environment(model)
                    .nativeSheet(.editor)
            }
        }
    }

    private var canSubmit: Bool { !submitting && !email.isEmpty && !password.isEmpty }

    private func submit() async {
        guard canSubmit else { return }
        submitting = true
        defer { submitting = false }
        await model.signIn(email: email, password: password)
        if model.phase == .signedIn { password = "" }
    }

    private func submitGoogle() async {
        guard !submitting else { return }
        submitting = true
        defer { submitting = false }
        await model.signInWithGoogle { url in
            try await webAuthentication.authenticate(url: url)
        }
        if model.phase == .signedIn { password = "" }
    }
}

extension View {
    /// Touch-sized, full-width buttons on iPhone; Mac push buttons size to their content.
    fileprivate func loginButtonWidth() -> some View {
        #if os(macOS)
            frame(minHeight: 22)
        #else
            frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
        #endif
    }
}

/// iPhone: the shared field chrome. Mac: the system rounded field, so keyboard focus keeps the system focus ring.
private struct FieldBox<Content: View>: View {
    let focused: Bool
    @ViewBuilder let content: Content

    var body: some View {
        #if os(macOS)
            content
                .font(.cubbyBody)
                .textFieldStyle(.roundedBorder)
                .controlSize(.large)
        #else
            content
                .font(.cubbyBody)
                .cubbyField(isFocused: focused)
        #endif
    }
}
