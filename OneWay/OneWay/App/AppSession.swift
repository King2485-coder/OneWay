import Foundation
import Combine

@MainActor
final class AppSession: ObservableObject {
    enum State: Equatable {
        case restoring
        case signedOut
        case signedIn(UserProfile)
        case unavailable(String)
    }

    @Published private(set) var state: State = .restoring
    @Published private(set) var isWorking = false
    @Published var errorMessage: String?

    private let authService: AuthService
    private var didRestore = false

    init(authService: AuthService) {
        self.authService = authService
    }

    var currentUser: UserProfile? {
        guard case .signedIn(let user) = state else { return nil }
        return user
    }

    func restore() async {
        guard !didRestore else { return }
        didRestore = true
        state = .restoring

        do {
            if let user = try await authService.currentUser() {
                state = .signedIn(user)
                await VoIPPushManager.shared.reregisterCurrentToken()
            } else {
                state = .signedOut
            }
        } catch {
            state = .unavailable(error.localizedDescription)
        }
    }

    func retryRestore() async {
        didRestore = false
        await restore()
    }

    func register(email: String, password: String, displayName: String) async {
        await perform {
            try await self.authService.register(
                email: email,
                password: password,
                displayName: displayName
            )
        }
    }

    func signIn(email: String, password: String) async {
        await perform {
            try await self.authService.signIn(email: email, password: password)
        }
    }

    func signOut() async {
        guard !isWorking else { return }
        isWorking = true
        errorMessage = nil

        await VoIPPushManager.shared.unregisterCurrentToken()
        do {
            try await authService.signOut()
        } catch {
            // Local credentials are cleared by NetworkAuthService even if the
            // server is temporarily unreachable. Surface the remote result
            // without keeping the device signed in.
            errorMessage = error.localizedDescription
        }

        state = .signedOut
        isWorking = false
        NotificationCenter.default.post(name: .oneWayAuthenticationDidChange, object: nil)
    }

    private func perform(_ operation: @escaping () async throws -> UserProfile) async {
        guard !isWorking else { return }
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }

        do {
            let user = try await operation()
            state = .signedIn(user)
            NotificationCenter.default.post(name: .oneWayAuthenticationDidChange, object: nil)
            await VoIPPushManager.shared.reregisterCurrentToken()
        } catch {
            errorMessage = error.localizedDescription
            state = .signedOut
        }
    }
}

extension Notification.Name {
    static let oneWayAuthenticationDidChange = Notification.Name("OneWayAuthenticationDidChange")
}
