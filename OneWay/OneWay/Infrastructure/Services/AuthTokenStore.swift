import Foundation
import Security

/// Stores the authenticated OneWay session in the device Keychain.
///
/// Production never fabricates a user identity. A development identity is
/// available only in DEBUG builds when ONEWAY_ALLOW_DEV_AUTH=1 is explicitly
/// present in the process environment.
final class AuthTokenStore: @unchecked Sendable {
    static let shared = AuthTokenStore()

    private enum Account {
        static let accessToken = "auth.access-token"
        static let profile = "auth.profile"
        static let expiresAt = "auth.expires-at"
        static let developmentUserID = "auth.development-user-id"
    }

    private struct StoredProfile: Codable {
        let userID: String
        let displayName: String
        let email: String?
        let handle: String?
    }

    private let service: String
    private let lock = NSLock()

    private init(service: String = Bundle.main.bundleIdentifier ?? "app.oneway.ios") {
        self.service = service
    }

    func authorizationHeader() -> String {
        guard let token = accessToken() else {
            #if DEBUG
            if allowsDevelopmentIdentity {
                return "Bearer dev:\(developmentUserID())"
            }
            #endif
            return ""
        }
        return "Bearer \(token)"
    }

    func accessToken() -> String? {
        synchronized {
            guard let tokenData = read(account: Account.accessToken),
                  let token = String(data: tokenData, encoding: .utf8),
                  !token.isEmpty else {
                return nil
            }

            if let expiryData = read(account: Account.expiresAt),
               let expiryString = String(data: expiryData, encoding: .utf8),
               let expiryInterval = TimeInterval(expiryString),
               Date(timeIntervalSince1970: expiryInterval) <= Date() {
                deleteSessionLocked()
                return nil
            }
            return token
        }
    }

    func authenticatedUserID() -> String? {
        guard let profile = storedProfile() else { return nil }
        return profile.userID.uuidString.lowercased()
    }

    func currentUserID() -> String {
        if let userID = authenticatedUserID() {
            return userID
        }
        #if DEBUG
        if allowsDevelopmentIdentity {
            return developmentUserID()
        }
        #endif
        return ""
    }

    func storedProfile() -> UserProfile? {
        synchronized {
            guard let data = read(account: Account.profile),
                  let stored = try? JSONDecoder().decode(StoredProfile.self, from: data),
                  let userID = UUID(uuidString: stored.userID) else {
                return nil
            }
            var profile = UserProfile(userID: userID, displayName: stored.displayName)
            profile.email = stored.email
            profile.handle = stored.handle
            return profile
        }
    }

    func storeSession(
        token: String,
        expiresAt: Date,
        profile: UserProfile
    ) throws {
        let stored = StoredProfile(
            userID: profile.userID.uuidString,
            displayName: profile.displayName,
            email: profile.email,
            handle: profile.handle
        )
        let profileData = try JSONEncoder().encode(stored)
        guard let tokenData = token.data(using: .utf8),
              let expiryData = String(expiresAt.timeIntervalSince1970).data(using: .utf8) else {
            throw AuthTokenStoreError.encodingFailed
        }

        try synchronized {
            try write(tokenData, account: Account.accessToken)
            try write(profileData, account: Account.profile)
            try write(expiryData, account: Account.expiresAt)
        }
    }

    /// Compatibility shim for older call sites. Production auth should use
    /// storeSession so a token is never detached from its verified profile.
    func setToken(_ token: String?) {
        synchronized {
            if let token, let data = token.data(using: .utf8) {
                try? write(data, account: Account.accessToken)
            } else {
                delete(account: Account.accessToken)
            }
        }
    }

    func setUserID(_ id: String) {
        guard let userID = UUID(uuidString: id) else { return }
        var profile = storedProfile() ?? UserProfile(userID: userID, displayName: "OneWay User")
        profile = UserProfile(userID: userID, displayName: profile.displayName)
        profile.email = storedProfile()?.email
        profile.handle = storedProfile()?.handle
        guard let token = accessToken() else { return }
        try? storeSession(
            token: token,
            expiresAt: Date().addingTimeInterval(7 * 24 * 60 * 60),
            profile: profile
        )
    }

    func token() -> String? {
        accessToken()
    }

    func clearToken() {
        clearSession()
    }

    func clearSession() {
        synchronized {
            deleteSessionLocked()
        }
    }

    private func deleteSessionLocked() {
        delete(account: Account.accessToken)
        delete(account: Account.profile)
        delete(account: Account.expiresAt)
    }

    #if DEBUG
    private var allowsDevelopmentIdentity: Bool {
        ProcessInfo.processInfo.environment["ONEWAY_ALLOW_DEV_AUTH"] == "1"
    }

    private func developmentUserID() -> String {
        synchronized {
            if let data = read(account: Account.developmentUserID),
               let value = String(data: data, encoding: .utf8),
               UUID(uuidString: value) != nil {
                return value.lowercased()
            }
            let value = UUID().uuidString.lowercased()
            if let data = value.data(using: .utf8) {
                try? write(data, account: Account.developmentUserID)
            }
            return value
        }
    }
    #endif

    private func synchronized<T>(_ operation: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try operation()
    }

    private func read(account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess else { return nil }
        return item as? Data
    }

    private func write(_ data: Data, account: String) throws {
        let identity: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]

        let updateStatus = SecItemUpdate(identity as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else {
            throw AuthTokenStoreError.keychain(updateStatus)
        }

        var insert = identity
        attributes.forEach { insert[$0.key] = $0.value }
        let insertStatus = SecItemAdd(insert as CFDictionary, nil)
        guard insertStatus == errSecSuccess else {
            throw AuthTokenStoreError.keychain(insertStatus)
        }
    }

    private func delete(account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

enum AuthTokenStoreError: LocalizedError {
    case encodingFailed
    case keychain(OSStatus)

    var errorDescription: String? {
        switch self {
        case .encodingFailed:
            return "OneWay could not securely encode the session."
        case .keychain(let status):
            return "OneWay Keychain operation failed (\(status))."
        }
    }
}
