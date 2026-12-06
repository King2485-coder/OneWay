import Foundation

actor StubStoryService: StoryService {
    private let currentUserID: String
    private var myStory: StoryItem?
    private var myProfilePhotoData: Data?
    private var friendStories: [StoryItem]
    private var viewersByStoryID: [UUID: [String: StoryViewer]] = [:]
    private var privacySettings: StoryPrivacySettings = .standard

    init(currentUserID: String = AuthTokenStore.shared.currentUserID()) {
        self.currentUserID = currentUserID

        let now = Date()
        friendStories = [
            StoryItem(
                id: UUID(),
                authorID: "alex",
                authorDisplayName: "Alex",
                authorHandle: "@alex",
                caption: "Morning run.",
                visibility: .friends,
                createdAt: now.addingTimeInterval(-60 * 25),
                expiresAt: now.addingTimeInterval(60 * 60 * 18),
                media: nil,
                allowsReplies: true,
                allowsSharing: false,
                allowsAnonymousViewers: true
            ),
            StoryItem(
                id: UUID(),
                authorID: "priya",
                authorDisplayName: "Priya",
                authorHandle: "@priya",
                caption: "Coffee + roadmap planning.",
                visibility: .friends,
                createdAt: now.addingTimeInterval(-60 * 45),
                expiresAt: now.addingTimeInterval(60 * 60 * 20),
                media: nil,
                allowsReplies: true,
                allowsSharing: false,
                allowsAnonymousViewers: true
            )
        ]
    }

    func fetchFriendStories() async throws -> [StoryItem] {
        removeExpiredStories()
        return friendStories
            .filter {
                !$0.isOwnedByCurrentUser &&
                ($0.visibility == .friends || $0.visibility == .everyone)
            }
            .sorted { $0.createdAt > $1.createdAt }
    }

    func fetchMyStory() async throws -> StoryItem? {
        removeExpiredStories()
        return myStory
    }

    func publishMyStory(caption: String, media: StoryMedia?, visibility: StoryVisibility) async throws {
        let now = Date()

        if let previousStory = myStory {
            viewersByStoryID[previousStory.id] = nil
        }

        let story = StoryItem(
            id: UUID(),
            authorID: currentUserID,
            authorDisplayName: "You",
            authorHandle: "@you",
            caption: caption,
            visibility: visibility,
            createdAt: now,
            expiresAt: now.addingTimeInterval(60 * 60 * 24),
            media: media,
            isOwnedByCurrentUser: true,
            allowsReplies: privacySettings.allowReplies,
            allowsSharing: privacySettings.allowSharing,
            allowsAnonymousViewers: privacySettings.allowViewersWithoutReceipts
        )

        myStory = story
        friendStories.removeAll { $0.isOwnedByCurrentUser }
    }

    func clearMyStory() async throws {
        if let story = myStory {
            viewersByStoryID[story.id] = nil
        }
        myStory = nil
        friendStories.removeAll { $0.isOwnedByCurrentUser }
    }

    func saveMyProfilePhoto(_ data: Data?) async throws {
        myProfilePhotoData = data
    }

    func loadMyProfilePhoto() async throws -> Data? {
        myProfilePhotoData
    }

    func recordView(of storyID: UUID, completionFraction: Double) async throws {
        guard let story = story(with: storyID) else {
            throw StoryServiceError.storyNotFound
        }
        guard !story.isOwnedByCurrentUser else { return }

        if !privacySettings.shareNamedViewReceipts && !story.allowsAnonymousViewers {
            throw StoryServiceError.namedReceiptsRequired
        }

        var viewers = viewersByStoryID[storyID, default: [:]]
        let now = Date()
        let clampedCompletion = min(max(completionFraction, 0), 1)

        if var existing = viewers[currentUserID] {
            existing.lastViewedAt = now
            existing.replayCount += 1
            existing.completionFraction = max(existing.completionFraction, clampedCompletion)
            existing.isNamedReceipt = privacySettings.shareNamedViewReceipts
            viewers[currentUserID] = existing
        } else {
            viewers[currentUserID] = StoryViewer(
                id: currentUserID,
                displayName: "You",
                handle: "@you",
                relationship: .friend,
                firstViewedAt: now,
                lastViewedAt: now,
                replayCount: 0,
                completionFraction: clampedCompletion,
                reaction: nil,
                replyThreadID: nil,
                screenshotDetected: false,
                isNamedReceipt: privacySettings.shareNamedViewReceipts
            )
        }

        viewersByStoryID[storyID] = viewers
    }

    func recordScreenshot(of storyID: UUID) async throws {
        guard let story = story(with: storyID) else {
            throw StoryServiceError.storyNotFound
        }
        guard !story.isOwnedByCurrentUser else { return }

        var viewers = viewersByStoryID[storyID, default: [:]]
        let now = Date()
        var viewer = viewers[currentUserID] ?? StoryViewer(
            id: currentUserID,
            displayName: "You",
            handle: "@you",
            relationship: .friend,
            firstViewedAt: now,
            lastViewedAt: now,
            replayCount: 0,
            completionFraction: 0,
            reaction: nil,
            replyThreadID: nil,
            screenshotDetected: false,
            isNamedReceipt: privacySettings.shareNamedViewReceipts
        )
        viewer.lastViewedAt = now
        viewer.screenshotDetected = true
        viewers[currentUserID] = viewer
        viewersByStoryID[storyID] = viewers
    }

    func setReaction(_ reaction: StoryReaction?, for storyID: UUID) async throws {
        guard let story = story(with: storyID) else {
            throw StoryServiceError.storyNotFound
        }
        guard !story.isOwnedByCurrentUser else { return }

        var viewers = viewersByStoryID[storyID, default: [:]]
        let now = Date()
        var viewer = viewers[currentUserID] ?? StoryViewer(
            id: currentUserID,
            displayName: "You",
            handle: "@you",
            relationship: .friend,
            firstViewedAt: now,
            lastViewedAt: now,
            replayCount: 0,
            completionFraction: 0,
            reaction: nil,
            replyThreadID: nil,
            screenshotDetected: false,
            isNamedReceipt: privacySettings.shareNamedViewReceipts
        )
        viewer.lastViewedAt = now
        viewer.reaction = reaction
        viewers[currentUserID] = viewer
        viewersByStoryID[storyID] = viewers
    }

    func fetchViewers(for storyID: UUID) async throws -> [StoryViewer] {
        guard isOwnedStory(storyID) else {
            if story(with: storyID) == nil {
                throw StoryServiceError.storyNotFound
            }
            throw StoryServiceError.ownerOnly
        }

        let cutoff = Date().addingTimeInterval(-Double(privacySettings.namedViewerHistoryHours) * 60 * 60)
        return viewersByStoryID[storyID, default: [:]].values
            .filter { $0.isNamedReceipt && $0.lastViewedAt >= cutoff }
            .sorted { $0.lastViewedAt > $1.lastViewedAt }
    }

    func fetchInsights(for storyID: UUID) async throws -> StoryInsights {
        guard isOwnedStory(storyID) else {
            if story(with: storyID) == nil {
                throw StoryServiceError.storyNotFound
            }
            throw StoryServiceError.ownerOnly
        }

        let viewers = Array(viewersByStoryID[storyID, default: [:]].values)
        guard !viewers.isEmpty else { return .empty }

        let totalViews = viewers.reduce(0) { $0 + $1.totalViews }
        let replays = viewers.reduce(0) { $0 + $1.replayCount }
        let completionTotal = viewers.reduce(0.0) { $0 + $1.completionFraction }

        return StoryInsights(
            uniqueViewers: viewers.count,
            totalViews: totalViews,
            replays: replays,
            completionRate: completionTotal / Double(viewers.count),
            exits: viewers.filter { $0.completionFraction < 0.9 }.count,
            reactions: viewers.filter { $0.reaction != nil }.count,
            replies: viewers.filter { $0.replyThreadID != nil }.count,
            screenshots: viewers.filter { $0.screenshotDetected }.count,
            profileVisits: 0,
            actionTaps: 0
        )
    }

    func fetchStoryPrivacySettings() async throws -> StoryPrivacySettings {
        privacySettings
    }

    func updateStoryPrivacySettings(_ settings: StoryPrivacySettings) async throws {
        var sanitized = settings
        sanitized.namedViewerHistoryHours = min(max(settings.namedViewerHistoryHours, 24), 168)
        privacySettings = sanitized

        guard let story = myStory else { return }
        myStory = StoryItem(
            id: story.id,
            authorID: story.authorID,
            authorDisplayName: story.authorDisplayName,
            authorHandle: story.authorHandle,
            caption: story.caption,
            visibility: story.visibility,
            createdAt: story.createdAt,
            expiresAt: story.expiresAt,
            media: story.media,
            isOwnedByCurrentUser: true,
            allowsReplies: sanitized.allowReplies,
            allowsSharing: sanitized.allowSharing,
            allowsAnonymousViewers: sanitized.allowViewersWithoutReceipts
        )
    }

    func wipeAllData() async {
        myStory = nil
        myProfilePhotoData = nil
        friendStories.removeAll()
        viewersByStoryID.removeAll()
        privacySettings = .standard
    }

    private func story(with id: UUID) -> StoryItem? {
        if myStory?.id == id { return myStory }
        return friendStories.first { $0.id == id }
    }

    private func isOwnedStory(_ id: UUID) -> Bool {
        myStory?.id == id
    }

    private func removeExpiredStories() {
        let now = Date()

        if let story = myStory, story.expiresAt <= now {
            viewersByStoryID[story.id] = nil
            myStory = nil
        }

        let expiredIDs = friendStories
            .filter { $0.expiresAt <= now }
            .map(\.id)
        expiredIDs.forEach { viewersByStoryID[$0] = nil }
        friendStories.removeAll { $0.expiresAt <= now }
    }
}
