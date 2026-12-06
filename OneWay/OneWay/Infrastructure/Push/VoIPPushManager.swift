import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(PushKit)
import PushKit
#endif

/// Owns the app's `PKPushRegistry`, forwards device-token updates to the
/// backend, and translates incoming VoIP pushes into CallKit reports + a
/// pending call record that `LiveKitCallService` consumes on Accept.
@MainActor
final class VoIPPushManager: NSObject {
    static let shared = VoIPPushManager()
    private(set) var lastVoIPToken: String?

    var environment: AppEnvironment?
    var registrar: PushTokenRegistering?

    #if canImport(PushKit)
    private var registry: PKPushRegistry?
    private let delegateProxy = PushRegistryDelegate()
    #endif

    private override init() {
        super.init()
        #if canImport(PushKit)
        delegateProxy.handler = { [weak self] event in
            guard let self else { return }
            self.handle(event)
        }
        #endif
    }

    func register() {
        #if canImport(PushKit)
        if registry != nil { return }
        let registry = PKPushRegistry(queue: .main)
        registry.delegate = delegateProxy
        registry.desiredPushTypes = [.voIP]
        self.registry = registry
        if let cached = registry.pushToken(for: .voIP) {
            forwardToken(cached)
        }
        #endif
    }

    func start() {
        register()
    }

    /// Rebind the cached PushKit token after a verified account signs in.
    func reregisterCurrentToken() async {
        guard let token = lastVoIPToken, let registrar else { return }
        await registrar.register(
            voipToken: token,
            environment: Self.currentEnvironment()
        )
    }

    /// Remove the current account's push-token association before logout.
    func unregisterCurrentToken() async {
        await registrar?.unregister()
    }

    enum Event {
        case credentialsUpdated(Data)
        case credentialsInvalidated
        case incoming(payload: [AnyHashable: Any], completion: () -> Void)
    }

    fileprivate func handle(_ event: Event) {
        switch event {
        case .credentialsUpdated(let data):
            forwardToken(data)
        case .credentialsInvalidated:
            forwardInvalidation()
        case .incoming(let payload, let completion):
            handleIncomingPush(payload: payload, completion: completion)
        }
    }

    private func forwardToken(_ token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        lastVoIPToken = hex

        guard AuthTokenStore.shared.accessToken() != nil else {
            // PushKit may deliver a token before the account gate completes.
            // AppSession re-registers it immediately after successful auth.
            return
        }

        Task { [weak self] in
            await self?.registrar?.register(
                voipToken: hex,
                environment: Self.currentEnvironment()
            )
        }
    }

    private func forwardInvalidation() {
        lastVoIPToken = nil
        Task { [weak self] in
            await self?.registrar?.unregister()
        }
    }

    /// Decode an APNs payload, ring CallKit, and stash a pending session.
    /// CallKit reporting stays synchronous with the PushKit completion path.
    private func handleIncomingPush(payload: [AnyHashable: Any], completion: () -> Void) {
        defer { completion() }

        guard AuthTokenStore.shared.accessToken() != nil else {
            return
        }

        let roomName = payload["roomName"] as? String
        let hasVideo = (payload["hasVideo"] as? Bool) ?? true
        let callerID = payload["callerId"] as? String
        let callerName = (payload["callerName"] as? String)
            ?? (payload["displayName"] as? String)
            ?? callerID
            ?? "OneWay Caller"
        let callIdString = payload["callId"] as? String ?? UUID().uuidString
        let callID = UUID(uuidString: callIdString) ?? UUID()

        LiveKitManager.shared.pendingRoomName = roomName

        if let callerID {
            environment?.callService.prepareIncomingCall(
                callID: callID,
                callerID: callerID,
                hasVideo: hasVideo,
                roomName: roomName
            )
        }

        CallKitManager.shared.reportIncomingCall(
            uuid: callID,
            callerName: callerName,
            hasVideo: hasVideo
        )
    }

    private static func currentEnvironment() -> String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }
}

protocol PushTokenRegistering: Sendable {
    func register(voipToken: String, environment: String) async
    func unregister() async
}
