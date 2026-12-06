import Foundation

actor NetworkAuthService: AuthService {
    private let apiClient: APIClient
    private let tokenStore: AuthTokenStore

    init(
        apiClient: APIClient = APIClient(baseURLString: APIConfig.baseURL),
        tokenStore: AuthTokenStore = .shared
    ) {
        self.apiClient = apiClient
        self.tokenStore = tokenStore
    }

    func currentUser() async throws -> UserProfile? {
        guard tokenStore.accessToken() != nil else {
            tokenStore.clearSession()
            return nil
        }

        do {
            let response: CurrentUserResponse = try await apiClient.get("api/auth/me")
            let profile = try response.user.profile

            // Preserve the server-validated profile while keeping the original
            // token expiry already stored in the Keychain.
            if let token = tokenStore.accessToken() {
                try tokenStore.storeSession(
                    token: token,
                    expiresAt: inferredTokenExpiry(token) ?? Date().addingTimeInterval(60 * 60),
                    profile: profile
                )
            }
            return profile
        } catch let error as APIClientError {
            if error.isAuthenticationFailure {
                tokenStore.clearSession()
                return nil
            }
            throw map(error)
        } catch {
            throw AuthServiceError.serverUnavailable(error.localizedDescription)
        }
    }

    func register(
        email: String,
        password: String,
        displayName: String
    ) async throws -> UserProfile {
        let normalizedEmail = try validate(email: email, password: password)
        let normalizedName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedName.isEmpty else {
            throw AuthServiceError.malformedServerResponse
        }

        do {
            let response: AuthResponse = try await apiClient.post(
                "api/auth/register",
                body: RegisterRequest(
                    email: normalizedEmail,
                    password: password,
                    displayName: normalizedName
                ),
                requiresAuth: false
            )
            return try persist(response)
        } catch let error as APIClientError {
            throw map(error)
        } catch let error as AuthServiceError {
            throw error
        } catch {
            throw AuthServiceError.serverUnavailable(error.localizedDescription)
        }
    }

    func signIn(email: String, password: String) async throws -> UserProfile {
        let normalizedEmail = try validate(email: email, password: password, enforceStrongPassword: false)

        do {
            let response: AuthResponse = try await apiClient.post(
                "api/auth/login",
                body: LoginRequest(email: normalizedEmail, password: password),
                requiresAuth: false
            )
            return try persist(response)
        } catch let error as APIClientError {
            throw map(error)
        } catch let error as AuthServiceError {
            throw error
        } catch {
            throw AuthServiceError.serverUnavailable(error.localizedDescription)
        }
    }

    func signOut() async throws {
        var remoteError: Error?
        if tokenStore.accessToken() != nil {
            do {
                let _: EmptyAPIResponse = try await apiClient.post(
                    "api/auth/logout",
                    body: EmptyAuthRequest()
                )
            } catch {
                remoteError = error
            }
        }

        tokenStore.clearSession()
        if let remoteError {
            throw AuthServiceError.serverUnavailable(remoteError.localizedDescription)
        }
    }

    func signInAnonymously() async throws -> UserProfile {
        throw AuthServiceError.anonymousSignInUnavailable
    }

    private func persist(_ response: AuthResponse) throws -> UserProfile {
        let profile = try response.user.profile
        guard !response.token.isEmpty, response.expiresIn >= 300 else {
            throw AuthServiceError.malformedServerResponse
        }
        try tokenStore.storeSession(
            token: response.token,
            expiresAt: Date().addingTimeInterval(TimeInterval(response.expiresIn)),
            profile: profile
        )
        return profile
    }

    private func validate(
        email: String,
        password: String,
        enforceStrongPassword: Bool = true
    ) throws -> String {
        let normalized = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard normalized.contains("@"), normalized.contains("."), normalized.count <= 254 else {
            throw AuthServiceError.invalidEmail
        }
        if enforceStrongPassword, password.count < 12 {
            throw AuthServiceError.weakPassword
        }
        guard !password.isEmpty, password.count <= 128 else {
            throw AuthServiceError.invalidCredentials
        }
        return normalized
    }

    private func map(_ error: APIClientError) -> AuthServiceError {
        switch error {
        case .server(let statusCode, let message):
            if statusCode == 401 || message.contains("invalid_credentials") {
                return .invalidCredentials
            }
            if statusCode == 409 || message.contains("email_in_use") || message.contains("email_taken") {
                return .emailInUse
            }
            if statusCode == 400 && message.contains("password") {
                return .weakPassword
            }
            if statusCode == 400 && message.contains("email") {
                return .invalidEmail
            }
            return .serverUnavailable(message)
        default:
            return .serverUnavailable(error.localizedDescription)
        }
    }

    private func inferredTokenExpiry(_ token: String) -> Date? {
        let segments = token.split(separator: ".")
        guard segments.count == 3 else { return nil }
        var payload = String(segments[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while payload.count % 4 != 0 { payload.append("=") }
        guard let data = Data(base64Encoded: payload),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let exp = object["exp"] as? TimeInterval else {
            return nil
        }
        return Date(timeIntervalSince1970: exp)
    }
}

private struct RegisterRequest: Encodable {
    let email: String
    let password: String
    let displayName: String
}

private struct LoginRequest: Encodable {
    let email: String
    let password: String
}

private struct EmptyAuthRequest: Encodable {}

private struct AuthResponse: Decodable {
    let token: String
    let expiresIn: Int
    let user: AuthUserDTO
}

private struct CurrentUserResponse: Decodable {
    let user: AuthUserDTO
}

private struct AuthUserDTO: Decodable {
    let id: String
    let email: String?
    let displayName: String
    let handle: String?

    var profile: UserProfile {
        get throws {
            guard let userID = UUID(uuidString: id) else {
                throw AuthServiceError.malformedServerResponse
            }
            var profile = UserProfile(userID: userID, displayName: displayName)
            profile.email = email
            profile.handle = handle
            return profile
        }
    }
}

private extension APIClientError {
    var isAuthenticationFailure: Bool {
        if case .server(let statusCode, _) = self {
            return statusCode == 401 || statusCode == 403
        }
        return false
    }
}
