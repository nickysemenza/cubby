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
                            .buttonBorderShape(.roundedRectangle(radius: CubbyTokens.radiusControl))
                            .tint(CubbyTokens.interaction)
                            .disabled(submitting || email.isEmpty || password.isEmpty)

                            HStack(spacing: CubbyTokens.Space.sm) {
                                Rectangle()
                                    .fill(CubbyTokens.hairline)
                                    .frame(maxWidth: .infinity, maxHeight: CubbyTokens.hairlineWidth)
                                Text("or")
                                    .font(.cubbyLabel)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                                Rectangle()
                                    .fill(CubbyTokens.hairline)
                                    .frame(maxWidth: .infinity, maxHeight: CubbyTokens.hairlineWidth)
                            }

                            Button {
                                Task { await submitGoogle() }
                            } label: {
                                Text("Continue with Google")
                                    .font(.cubbyTitle)
                                    .loginButtonWidth()
                            }
                            .buttonStyle(.bordered)
                            .buttonBorderShape(.roundedRectangle(radius: CubbyTokens.radiusControl))
                            .tint(CubbyTokens.interaction)
                            .disabled(submitting)

                            Button {
                                showServer = true
                            } label: {
                                HStack(spacing: CubbyTokens.Space.xs) {
                                    Text("Signing in to \(model.host)")
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                    Text("·").foregroundStyle(CubbyTokens.hairline)
                                    Text("Change").foregroundStyle(CubbyTokens.interaction)
                                }
                                .font(.cubbyLabel)
                                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget - 16)
                            }
                            .buttonStyle(.plain)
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

    private func submit() async {
        guard !submitting else { return }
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
            frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget - 12)
        #endif
    }
}

/// iPhone: a 44pt white field with a hairline that turns ink on focus — a crisp boundary, never a
/// glow. Mac: the system rounded field, so keyboard focus keeps the system focus ring.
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
            box
        #endif
    }

    private var box: some View {
        content
            .font(.cubbyBody)
            .textFieldStyle(.plain)
            .padding(.horizontal, CubbyTokens.Space.md)
            .frame(height: CubbyTokens.touchTarget)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                    .fill(CubbyTokens.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                    .strokeBorder(
                        focused ? CubbyTokens.interaction : CubbyTokens.hairline,
                        lineWidth: focused ? 2 : CubbyTokens.hairlineWidth
                    )
            )
    }
}
