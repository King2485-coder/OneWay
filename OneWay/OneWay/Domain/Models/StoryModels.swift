import Foundation

enum StoryVisibility: String, CaseIterable, Identifiable, Sendable {
    case onlyMe = "Only Me"
    case friends = "Friends"
    case everyone = "Everyone"

    var id: String { rawValue }

    var apiValue: String {
        switch self {
        case .onlyMe:
            return "onlyMe"
        case .friends:
            return "friends"
        case .everyone:
            return "everyone"
        }
    }

    init?(apiValue: String) {
        switch apiValue {
        case "onlyMe":
            self = .onlyMe
        case "friends":
            self = .friends
        case "everyone":
            self = .everyone
        default:
            return nil
        }
    }
}

enum StoryAudienceScope: String, CaseIterable, Identifiable, Sendable {
    case friends = "Friends"
    case everyone = "Everyone"

    var id: String { rawValue }

    var storyVisibility: StoryVisibility {
        switch self {
        case .friends:
            return .friends
        case .everyone:
            return .everyone
        }
    }
}

enum StoryMediaType: String, Equatable, Sendable {
    case photo
    case video
}

struct StoryMedia: Equatable, Sendable {
    let mediaType: StoryMediaType
    let fileName: String
    let byteCount: Int
    let payload: Data
    let remoteURL: URL?

    init(
        mediaType: StoryMediaType,
        fileName: String,
        byteCount: Int,
        payload: Data,
        remoteURL: URL? = nil
    ) {
        self.mediaType = mediaType
        self.fileName = fileName
        self.byteCount = byteCount
        self.payload = payload
        self.remoteURL = remoteURL
    }

    var hasLocalPayload: Bool { !payload.isEmpty }
}

struct StoryItem: Identifiable, Equatable, Sendable {
    let id: UUID
    let authorID: String
    let authorDisplayName: String
    let authorHandle: String?
    let caption: String
    let visibility: StoryVisibility
    let createdAt: Date
    let expiresAt: Date
    let media: StoryMedia?
    let isOwnedByCurrentUser: Bool
    let allowsReplies: Bool
    let allowsSharing: Bool
    let allowsAnonymousViewers: Bool

    init(
        id: UUID,
        authorID: String = "",
        authorDisplayName: String,
        authorHandle: String? = nil,
        caption: String,
        visibility: StoryVisibility,
        createdAt: Date,
        expiresAt: Date,
        media: StoryMedia?,
        isOwnedByCurrentUser: Bool = false,
        allowsReplies: Bool = true,
        allowsSharing: Bool = false,
        allowsAnonymousViewers: Bool = true
    ) {
        self.id = id
        self.authorID = authorID
        self.authorDisplayName = authorDisplayName
        self.authorHandle = authorHandle
        self.caption = caption
        self.visibility = visibility
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.media = media
        self.isOwnedByCurrentUser = isOwnedByCurrentUser
        self.allowsReplies = allowsReplies
        self.allowsSharing = allowsSharing
        self.allowsAnonymousViewers = allowsAnonymousViewers
    }
}

enum StoryViewerRelationship: String, CaseIterable, Identifiable, Sendable {
    case friend = "Friend"
    case follower = "Follower"
    case contact = "Contact"
    case communityMember = "Community"
    case nonFollower = "Non-follower"

    var id: String { rawValue }

    init(apiValue: String) {
        switch apiValue {
        case "friend":
            self = .friend
        case "follower":
            self = .follower
        case "contact":
            self = .contact
        case "communityMember":
            self = .communityMember
        default:
            self = .nonFollower
        }
    }
}

enum StoryReaction: String, CaseIterable, Identifiable, Sendable {
    case heart = "❤️"
    case fire = "🔥"
    case laugh = "😂"
    case applause = "👏"
    case wow = "😮"

    var id: String { rawValue }

    var accessibilityLabel: String {
        switch self {
        case .heart:
            return "Love"
        case .fire:
            return "Fire"
        case .laugh:
            return "Laugh"
        case .applause:
            return "Applause"
        case .wow:
            return "Wow"
        }
    }
}

struct StoryViewer: Identifiable, Equatable, Sendable {
    let id: String
    let displayName: String
    let handle: String?
    let relationship: StoryViewerRelationship
    let firstViewedAt: Date
    var lastViewedAt: Date
    var replayCount: Int
    var completionFraction: Double
    var reaction: StoryReaction?
    var replyThreadID: String?
    var screenshotDetected: Bool
    var isNamedReceipt: Bool = true

    var totalViews: Int { replayCount + 1 }
}

struct StoryInsights: Equatable, Sendable {
    var uniqueViewers: Int
    var totalViews: Int
    var replays: Int
    var completionRate: Double
    var exits: Int
    var reactions: Int
    var replies: Int
    var screenshots: Int
    var profileVisits: Int
    var actionTaps: Int

    static let empty = StoryInsights(
        uniqueViewers: 0,
        totalViews: 0,
        replays: 0,
        completionRate: 0,
        exits: 0,
        reactions: 0,
        replies: 0,
        screenshots: 0,
        profileVisits: 0,
        actionTaps: 0
    )
}

struct StoryPrivacySettings: Equatable, Sendable {
    var shareNamedViewReceipts: Bool
    var allowViewersWithoutReceipts: Bool
    var allowReplies: Bool
    var allowSharing: Bool
    var screenshotAlerts: Bool
    var namedViewerHistoryHours: Int

    static let standard = StoryPrivacySettings(
        shareNamedViewReceipts: true,
        allowViewersWithoutReceipts: true,
        allowReplies: true,
        allowSharing: false,
        screenshotAlerts: true,
        namedViewerHistoryHours: 48
    )
}

enum StoryServiceError: LocalizedError, Equatable, Sendable {
    case storyNotFound
    case ownerOnly
    case namedReceiptsRequired

    var errorDescription: String? {
        switch self {
        case .storyNotFound:
            return "This story is no longer available."
        case .ownerOnly:
            return "Only the story owner can view these insights."
        case .namedReceiptsRequired:
            return "This story requires named view receipts."
        }
    }
}
