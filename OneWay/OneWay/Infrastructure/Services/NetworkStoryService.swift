import Foundation

actor NetworkStoryService: StoryService {
    private let apiClient: APIClient
    private var profilePhotoData: Data?

    private let fractionalDateFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private let standardDateFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    init(apiClient: APIClient = APIClient(baseURLString: APIConfig.baseURL)) {
        self.apiClient = apiClient
    }

    func fetchFriendStories() async throws -> [StoryItem] {
        let response: StoryFeedResponse = try await apiClient.get("api/stories/feed")
        var stories: [StoryItem] = []
        stories.reserveCapacity(response.stories.count)
        for dto in response.stories {
            stories.append(try await mapStory(dto))
        }
        return stories
    }

    func fetchMyStory() async throws -> StoryItem? {
        let response: MyStoryResponse = try await apiClient.get("api/stories/mine")
        guard let story = response.story else { return nil }
        return try await mapStory(story)
    }

    func publishMyStory(
        caption: String,
        media: StoryMedia?,
        visibility: StoryVisibility
    ) async throws {
        let uploadedMedia: StoryMediaUploadResponse?
        if let media, media.hasLocalPayload {
            uploadedMedia = try await apiClient.upload(
                "api/stories/media",
                fieldName: "media",
                fileName: media.fileName,
                mimeType: mimeType(for: media),
                data: media.payload
            )
        } else if let media, let remoteURL = media.remoteURL {
            uploadedMedia = StoryMediaUploadResponse(
                mediaType: media.mediaType.rawValue,
                mediaUrl: remoteURL,
                mediaFileName: media.fileName,
                mediaByteCount: media.byteCount
            )
        } else {
            uploadedMedia = nil
        }

        let body = CreateStoryRequest(
            caption: caption,
            visibility: visibility.apiValue,
            mediaType: uploadedMedia?.mediaType,
            mediaUrl: uploadedMedia?.mediaUrl,
            mediaFileName: uploadedMedia?.mediaFileName,
            mediaByteCount: uploadedMedia?.mediaByteCount
        )
        let _: StoryDTO = try await apiClient.post("api/stories", body: body)
    }

    func clearMyStory() async throws {
        let _: EmptyAPIResponse = try await apiClient.delete("api/stories/mine")
    }

    func saveMyProfilePhoto(_ data: Data?) async throws {
        profilePhotoData = data
    }

    func loadMyProfilePhoto() async throws -> Data? {
        profilePhotoData
    }

    func recordView(of storyID: UUID, completionFraction: Double) async throws {
        do {
            let body = StoryViewRequest(
                completionFraction: min(max(completionFraction, 0), 1)
            )
            let _: EmptyAPIResponse = try await apiClient.post(
                "api/stories/\(storyID.uuidString)/views",
                body: body
            )
        } catch {
            throw mapServiceError(error)
        }
    }

    func recordScreenshot(of storyID: UUID) async throws {
        let _: EmptyAPIResponse = try await apiClient.post(
            "api/stories/\(storyID.uuidString)/screenshot",
            body: EmptyRequest()
        )
    }

    func setReaction(_ reaction: StoryReaction?, for storyID: UUID) async throws {
        let _: EmptyAPIResponse = try await apiClient.patch(
            "api/stories/\(storyID.uuidString)/reaction",
            body: StoryReactionRequest(reaction: reaction?.rawValue)
        )
    }

    func fetchViewers(for storyID: UUID) async throws -> [StoryViewer] {
        do {
            let response: StoryViewersResponse = try await apiClient.get(
                "api/stories/\(storyID.uuidString)/viewers"
            )
            return try response.viewers.map { try mapViewer($0) }
        } catch {
            throw mapServiceError(error)
        }
    }

    func fetchInsights(for storyID: UUID) async throws -> StoryInsights {
        do {
            let response: StoryInsightsDTO = try await apiClient.get(
                "api/stories/\(storyID.uuidString)/insights"
            )
            return StoryInsights(
                uniqueViewers: response.uniqueViewers,
                totalViews: response.totalViews,
                replays: response.replays,
                completionRate: response.completionRate,
                exits: response.exits,
                reactions: response.reactions,
                replies: response.replies,
                screenshots: response.screenshots,
                profileVisits: response.profileVisits,
                actionTaps: response.actionTaps
            )
        } catch {
            throw mapServiceError(error)
        }
    }

    func fetchStoryPrivacySettings() async throws -> StoryPrivacySettings {
        let response: StoryPrivacyDTO = try await apiClient.get("api/stories/privacy")
        return response.model
    }

    func updateStoryPrivacySettings(_ settings: StoryPrivacySettings) async throws {
        let body = StoryPrivacyDTO(settings)
        let _: StoryPrivacyDTO = try await apiClient.patch("api/stories/privacy", body: body)
    }

    private func mapStory(_ dto: StoryDTO) async throws -> StoryItem {
        guard let id = UUID(uuidString: dto.id),
              let visibility = StoryVisibility(apiValue: dto.visibility),
              let createdAt = parseDate(dto.createdAt),
              let expiresAt = parseDate(dto.expiresAt) else {
            throw APIClientError.invalidResponse
        }

        let media: StoryMedia?
        if let mediaDTO = dto.media,
           let mediaType = StoryMediaType(rawValue: mediaDTO.mediaType) {
            let access: StoryMediaAccessResponse = try await apiClient.get(
                "api/story-media/\(dto.id)/token"
            )
            media = StoryMedia(
                mediaType: mediaType,
                fileName: mediaDTO.fileName,
                byteCount: mediaDTO.byteCount,
                payload: Data(),
                remoteURL: access.url
            )
        } else {
            media = nil
        }

        return StoryItem(
            id: id,
            authorID: dto.authorId,
            authorDisplayName: dto.authorDisplayName,
            authorHandle: dto.authorHandle,
            caption: dto.caption,
            visibility: visibility,
            createdAt: createdAt,
            expiresAt: expiresAt,
            media: media,
            isOwnedByCurrentUser: dto.isOwnedByCurrentUser,
            allowsReplies: dto.allowsReplies,
            allowsSharing: dto.allowsSharing,
            allowsAnonymousViewers: dto.allowsAnonymousViewers
        )
    }

    private func mapViewer(_ dto: StoryViewerDTO) throws -> StoryViewer {
        guard let firstViewedAt = parseDate(dto.firstViewedAt),
              let lastViewedAt = parseDate(dto.lastViewedAt) else {
            throw APIClientError.invalidResponse
        }

        return StoryViewer(
            id: dto.id,
            displayName: dto.displayName,
            handle: dto.handle,
            relationship: StoryViewerRelationship(apiValue: dto.relationship),
            firstViewedAt: firstViewedAt,
            lastViewedAt: lastViewedAt,
            replayCount: dto.replayCount,
            completionFraction: dto.completionFraction,
            reaction: dto.reaction.flatMap(StoryReaction.init(rawValue:)),
            replyThreadID: dto.replyThreadId,
            screenshotDetected: dto.screenshotDetected,
            isNamedReceipt: dto.isNamedReceipt
        )
    }

    private func parseDate(_ value: String) -> Date? {
        fractionalDateFormatter.date(from: value) ?? standardDateFormatter.date(from: value)
    }

    private func mimeType(for media: StoryMedia) -> String {
        let extensionName = URL(fileURLWithPath: media.fileName).pathExtension.lowercased()
        switch (media.mediaType, extensionName) {
        case (.photo, "png"):
            return "image/png"
        case (.photo, "webp"):
            return "image/webp"
        case (.photo, "heic"):
            return "image/heic"
        case (.photo, "heif"):
            return "image/heif"
        case (.video, "mp4"):
            return "video/mp4"
        case (.video, _):
            return "video/quicktime"
        default:
            return "image/jpeg"
        }
    }

    private func mapServiceError(_ error: Error) -> Error {
        guard let apiError = error as? APIClientError else {
            return error
        }
        guard case let .server(statusCode, message) = apiError else {
            return error
        }

        if statusCode == 404 || message.contains("story_not_found") {
            return StoryServiceError.storyNotFound
        }
        if statusCode == 403 && message.contains("named_receipts_required") {
            return StoryServiceError.namedReceiptsRequired
        }
        if statusCode == 403 || message.contains("owner") {
            return StoryServiceError.ownerOnly
        }
        return error
    }
}

private struct StoryFeedResponse: Decodable {
    let stories: [StoryDTO]
}

private struct MyStoryResponse: Decodable {
    let story: StoryDTO?
}

private struct StoryDTO: Decodable {
    let id: String
    let authorId: String
    let authorDisplayName: String
    let authorHandle: String?
    let caption: String
    let visibility: String
    let createdAt: String
    let expiresAt: String
    let media: StoryMediaDTO?
    let isOwnedByCurrentUser: Bool
    let allowsReplies: Bool
    let allowsSharing: Bool
    let allowsAnonymousViewers: Bool
}

private struct StoryMediaDTO: Decodable {
    let mediaType: String
    let fileName: String
    let byteCount: Int
    let remoteUrl: URL
}

private struct StoryMediaAccessResponse: Decodable {
    let url: URL
    let expiresAt: String
}

private struct StoryMediaUploadResponse: Decodable {
    let mediaType: String
    let mediaUrl: URL
    let mediaFileName: String
    let mediaByteCount: Int
}

private struct CreateStoryRequest: Encodable {
    let caption: String
    let visibility: String
    let mediaType: String?
    let mediaUrl: URL?
    let mediaFileName: String?
    let mediaByteCount: Int?
}

private struct StoryViewRequest: Encodable {
    let completionFraction: Double
}

private struct StoryReactionRequest: Encodable {
    let reaction: String?
}

private struct EmptyRequest: Encodable {}

private struct StoryViewersResponse: Decodable {
    let viewers: [StoryViewerDTO]
}

private struct StoryViewerDTO: Decodable {
    let id: String
    let displayName: String
    let handle: String?
    let relationship: String
    let firstViewedAt: String
    let lastViewedAt: String
    let replayCount: Int
    let completionFraction: Double
    let reaction: String?
    let replyThreadId: String?
    let screenshotDetected: Bool
    let isNamedReceipt: Bool
}

private struct StoryInsightsDTO: Decodable {
    let uniqueViewers: Int
    let totalViews: Int
    let replays: Int
    let completionRate: Double
    let exits: Int
    let reactions: Int
    let replies: Int
    let screenshots: Int
    let profileVisits: Int
    let actionTaps: Int
}

private struct StoryPrivacyDTO: Codable {
    let shareNamedViewReceipts: Bool
    let allowViewersWithoutReceipts: Bool
    let allowReplies: Bool
    let allowSharing: Bool
    let screenshotAlerts: Bool
    let namedViewerHistoryHours: Int

    init(_ settings: StoryPrivacySettings) {
        shareNamedViewReceipts = settings.shareNamedViewReceipts
        allowViewersWithoutReceipts = settings.allowViewersWithoutReceipts
        allowReplies = settings.allowReplies
        allowSharing = settings.allowSharing
        screenshotAlerts = settings.screenshotAlerts
        namedViewerHistoryHours = settings.namedViewerHistoryHours
    }

    var model: StoryPrivacySettings {
        StoryPrivacySettings(
            shareNamedViewReceipts: shareNamedViewReceipts,
            allowViewersWithoutReceipts: allowViewersWithoutReceipts,
            allowReplies: allowReplies,
            allowSharing: allowSharing,
            screenshotAlerts: screenshotAlerts,
            namedViewerHistoryHours: namedViewerHistoryHours
        )
    }
}
