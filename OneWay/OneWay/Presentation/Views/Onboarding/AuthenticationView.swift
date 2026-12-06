import SwiftUI

struct AuthenticationView: View {
    private enum Mode: String, CaseIterable, Identifiable {
        case signIn = "Sign In"
        case register = "Create Account"

        var id: String { rawValue }
    }

    @EnvironmentObject private var session: AppSession
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var mode: Mode = .signIn
    @State private var displayName = ""
    @State private var email = ""
    @State private var password = ""
    @State private var confirmsPrivacy = false
    @FocusState private var focusedField: Field?

    private enum Field {
        case displayName
        case email
        case password
    }

    var body: some View {
        ZStack {
            SideMenuBackground()

            ScrollView {
                VStack(spacing: 24) {
                    brandHeader
                    authenticationCard
                    trustNotice
                }
                .frame(maxWidth: 560)
                .padding(.horizontal, 20)
                .padding(.vertical, 34)
            }
        }
        .onChange(of: mode) { _, _ in
            session.errorMessage = nil
            password = ""
            confirmsPrivacy = false
            focusedField = mode == .register ? .displayName : .email
        }
    }

    private var brandHeader: some View {
        VStack(spacing: 12) {
            ZStack {
                Circle()
                    .fill(Theme.primaryBlue.opacity(0.22))
                    .frame(width: 82, height: 82)
                Image(systemName: "point.3.connected.trianglepath.dotted")
                    .font(.system(size: 36, weight: .semibold))
                    .foregroundStyle(Theme.textPrimary)
            }
            .accessibilityHidden(true)

            Text("OneWay")
                .font(.largeTitle.weight(.bold))
                .foregroundStyle(Theme.textPrimary)

            Text("Your people, conversations, Communities and everyday actions in one connected place.")
                .font(.body)
                .foregroundStyle(Theme.textSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var authenticationCard: some View {
        VStack(spacing: 18) {
            Picker("Account action", selection: $mode) {
                ForEach(Mode.allCases) { item in
                    Text(item.rawValue).tag(item)
                }
            }
            .pickerStyle(.segmented)

            if mode == .register {
                labeledField("Display name") {
                    TextField("How people will know you", text: $displayName)
                        .textContentType(.name)
                        .textInputAutocapitalization(.words)
                        .autocorrectionDisabled(false)
                        .focused($focusedField, equals: .displayName)
                        .submitLabel(.next)
                        .onSubmit { focusedField = .email }
                }
            }

            labeledField("Email") {
                TextField("you@example.com", text: $email)
                    .textContentType(.username)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focusedField, equals: .email)
                    .submitLabel(.next)
                    .onSubmit { focusedField = .password }
            }

            labeledField("Password") {
                SecureField(mode == .register ? "At least 12 characters" : "Your password", text: $password)
                    .textContentType(mode == .register ? .newPassword : .password)
                    .focused($focusedField, equals: .password)
                    .submitLabel(.go)
                    .onSubmit { submit() }
            }

            if mode == .register {
                Toggle(isOn: $confirmsPrivacy) {
                    Text("I understand that OneWay shows security and encryption status based on the protection actually active for each feature.")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }
                .toggleStyle(.switch)
            }

            if let error = session.errorMessage, !error.isEmpty {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote)
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityLabel("Authentication error: \(error)")
            }

            Button(action: submit) {
                HStack(spacing: 10) {
                    if session.isWorking {
                        ProgressView()
                            .tint(.white)
                    }
                    Text(session.isWorking ? "Working…" : mode.rawValue)
                        .font(.headline)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
            }
            .buttonStyle(.borderedProminent)
            .tint(Theme.primaryBlue)
            .disabled(!canSubmit || session.isWorking)
            .accessibilityHint(mode == .register ? "Creates and securely stores your OneWay account session" : "Signs in to your OneWay account")
        }
        .padding(22)
        .background(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(Theme.glassSurface)
                .overlay {
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .stroke(Theme.divider, lineWidth: 1)
                }
        )
    }

    private var trustNotice: some View {
        VStack(spacing: 8) {
            Label("Private by design, truthful by default", systemImage: "lock.shield")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.textPrimary)
            Text("Your password is sent only to OneWay's authentication service over HTTPS and is stored there as a one-way bcrypt hash. Your signed session stays in this device's Keychain.")
                .font(.caption)
                .foregroundStyle(Theme.textSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func labeledField<Content: View>(
        _ label: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.textSecondary)
            content()
                .padding(.horizontal, 13)
                .padding(.vertical, 12)
                .background(
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .fill(Color.black.opacity(0.16))
                        .overlay {
                            RoundedRectangle(cornerRadius: 13, style: .continuous)
                                .stroke(Theme.divider, lineWidth: 1)
                        }
                )
                .foregroundStyle(Theme.textPrimary)
        }
    }

    private var canSubmit: Bool {
        let normalizedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalizedEmail.contains("@"), normalizedEmail.contains("."), !password.isEmpty else {
            return false
        }
        if mode == .register {
            return !displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                password.count >= 12 &&
                confirmsPrivacy
        }
        return true
    }

    private func submit() {
        guard canSubmit, !session.isWorking else { return }
        focusedField = nil

        let normalizedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !reduceMotion {
            withAnimation(.easeInOut(duration: 0.2)) {}
        }

        Task {
            switch mode {
            case .signIn:
                await session.signIn(email: normalizedEmail, password: password)
            case .register:
                await session.register(
                    email: normalizedEmail,
                    password: password,
                    displayName: normalizedName
                )
            }
        }
    }
}

struct AuthenticationUnavailableView: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        ZStack {
            SideMenuBackground()
            VStack(spacing: 18) {
                Image(systemName: "network.slash")
                    .font(.system(size: 42, weight: .semibold))
                    .foregroundStyle(.orange)
                Text("OneWay could not verify this session")
                    .font(.title2.weight(.bold))
                    .foregroundStyle(Theme.textPrimary)
                    .multilineTextAlignment(.center)
                Text(message)
                    .font(.body)
                    .foregroundStyle(Theme.textSecondary)
                    .multilineTextAlignment(.center)
                Button("Try Again", action: retry)
                    .buttonStyle(.borderedProminent)
                    .tint(Theme.primaryBlue)
            }
            .frame(maxWidth: 430)
            .padding(28)
        }
    }
}
