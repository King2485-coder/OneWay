import Foundation

enum StoryAudienceAvailabilityError: LocalizedError {
    case productionRelationshipGraphRequired

    var errorDescription: String? {
        switch self {
        case .productionRelationshipGraphRequired:
            return "Friends-only Stories will be available after OneWay's production relationship graph is connected."
        }
    }
}

actor StubSafetyService: SafetyService {
    private var blockedHandles: Set<String> = []
    private var privacyPreset: PrivacyPreset = .contactsOnly
    // Everyone is the only cross-device audience currently backed by the live service.
    private var storyAudienceScope: StoryAudienceScope = .everyone

    func block(handle: String) async throws {
        blockedHandles.insert(handle.lowercased())
    }

    func report(handle: String, reason: String) async throws {
        _ = (handle, reason)
    }

    func applyPrivacyPreset(_ preset: PrivacyPreset) async throws {
        privacyPreset = preset
    }

    func runSessionKillSwitch() async throws {
        blockedHandles.removeAll()
        privacyPreset = .lockedDown
        storyAudienceScope = .everyone
    }

    func fetchBlockedHandles() async throws -> [String] {
        blockedHandles.sorted()
    }

    func setStoryAudienceScope(_ scope: StoryAudienceScope) async throws {
        guard scope == .everyone else {
            throw StoryAudienceAvailabilityError.productionRelationshipGraphRequired
        }
        storyAudienceScope = scope
    }

    func fetchStoryAudienceScope() async throws -> StoryAudienceScope {
        storyAudienceScope
    }
}
