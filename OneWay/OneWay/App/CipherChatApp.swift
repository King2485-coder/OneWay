import SwiftUI

@main
@MainActor
struct CipherChatApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @AppStorage("did_complete_onboarding") private var didCompleteOnboarding = false

    private let environment: AppEnvironment
    @StateObject private var session: AppSession

    init() {
        let environment = AppEnvironment.live
        self.environment = environment
        _session = StateObject(wrappedValue: AppSession(authService: environment.authService))

        // Bind the environment before PushKit starts so incoming call payloads
        // never arrive without an authenticated service context.
        AppDelegate.shared.bind(environment: environment)
        VoIPPushManager.shared.start()
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if didCompleteOnboarding {
                    authenticatedContent
                } else {
                    OnboardingView {
                        didCompleteOnboarding = true
                    }
                }
            }
            .environmentObject(environment)
            .environmentObject(session)
            .task {
                await session.restore()
            }
        }
    }

    @ViewBuilder
    private var authenticatedContent: some View {
        switch session.state {
        case .restoring:
            ZStack {
                SideMenuBackground()
                VStack(spacing: 14) {
                    ProgressView()
                        .tint(Theme.textPrimary)
                    Text("Verifying your OneWay session…")
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Verifying your OneWay session")
            }

        case .signedOut:
            AuthenticationView()

        case .signedIn:
            RootView()

        case .unavailable(let message):
            AuthenticationUnavailableView(message: message) {
                Task { await session.retryRestore() }
            }
        }
    }
}
