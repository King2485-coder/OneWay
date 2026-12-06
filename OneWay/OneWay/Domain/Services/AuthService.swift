import Foundation

protocol AuthService: Sendable {
    func currentUser() async throws -> UserProfile?
    func register(email: String, password: String, displayName: String) async throws -> UserProfile
    func signIn(email: String, password: String) async throws -> UserProfile
    func signOut() async throws

    /// Local previews and isolated tests may provide an anonymous identity.
    /// The production NetworkAuthService rejects this operation.
    func signInAnonymously() async throws -> UserProfile
}

enum AuthServiceError: LocalizedError, Equatable, Sendable {
    case signedOut
    case invalidCredentials
    case emailInUse
    case invalidEmail
    case weakPassword
    case anonymousSignInUnavailable
    case malformedServerResponse
    case serverUnavailable(String)

    var errorDescription: String? {
        switch self {
        case .signedOut:
            return "Sign in to continue."
        case .invalidCredentials:
            return "The email or password is incorrect."
        case .emailInUse:
            return "An account already uses that email address."
        case .invalidEmail:
            return "Enter a valid email address."
        case .weakPassword:
            return "Use at least 12 characters for your password."
        case .anonymousSignInUnavailable:
            return "Anonymous sign-in is unavailable in production."
        case .malformedServerResponse:
            return "OneWay received an invalid authentication response."
        case .serverUnavailable(let detail):
            return detail.isEmpty ? "OneWay could not reach the authentication service." : detail
        }
    }
}
