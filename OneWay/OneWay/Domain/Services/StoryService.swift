import Foundation

protocol StoryService {
    func fetchFriendStories() async throws -> [StoryItem]
    func fetchMyStory() async throws -> StoryItem?
    func publishMyStory(caption: String, media: StoryMedia?, visibility: StoryVisibility) async throws
    func clearMyStory() async throws
    func saveMyProfilePhoto(_ data: Data?) async throws
    func loadMyProfilePhoto() async throws -> Data?

    func recordView(of storyID: UUID, completionFraction: Double) async throws
    func recordScreenshot(of storyID: UUID) async throws
    func setReaction(_ reaction: StoryReaction?, for storyID: UUID) async throws
    func fetchViewers(for storyID: UUID) async throws -> [StoryViewer]
    func fetchInsights(for storyID: UUID) async throws -> StoryInsights
    func fetchStoryPrivacySettings() async throws -> StoryPrivacySettings
    func updateStoryPrivacySettings(_ settings: StoryPrivacySettings) async throws
}
