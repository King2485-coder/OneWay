import Foundation

actor StubAuthService: AuthService {
    private var signedInUser: UserProfile?
    private var usersByEmail: [String: UserProfile] = [:]
    private var dummyCounter = 1

    func currentUser() async throws -> UserProfile? {
        signedInUser
    }

    func register(email: String, password: String, displayName: String) async throws -> UserProfile {
        let normalizedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard usersByEmail[normalizedEmail] == nil else {
            throw AuthServiceError.emailInUse
        }
        guard password.count >= 12 else {
            throw AuthServiceError.weakPassword
        }

        var user = UserProfile(userID: UUID(), displayName: displayName)
        user.email = normalizedEmail
        usersByEmail[normalizedEmail] = user
        signedInUser = user
        return user
    }

    func signIn(email: String, password: String) async throws -> UserProfile {
        let normalizedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !password.isEmpty, let user = usersByEmail[normalizedEmail] else {
            throw AuthServiceError.invalidCredentials
        }
        signedInUser = user
        return user
    }

    func signInAnonymously() async throws -> UserProfile {
        let user = UserProfile(userID: UUID(), displayName: "Dummy User \(dummyCounter)")
        dummyCounter += 1
        signedInUser = user
        return user
    }

    func signOut() async throws {
        signedInUser = nil
    }
}
