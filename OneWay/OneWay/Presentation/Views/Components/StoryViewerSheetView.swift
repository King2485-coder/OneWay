import SwiftUI
import Combine
import AVKit
import UIKit

private enum StoryViewerFilter: String, CaseIterable, Identifiable {
    case all = "All"
    case friends = "Friends"
    case followers = "Followers"
    case nonFollowers = "Non-followers"
    case community = "Community"
    case reactions = "Reactions"
    case replies = "Replies"

    var id: String { rawValue }
}

@MainActor
private final class StoryViewerSheetViewModel: ObservableObject {
    let story: StoryItem

    @Published private(set) var viewers: [StoryViewer] = []
    @Published private(set) var insights: StoryInsights = .empty
    @Published private(set) var privacySettings: StoryPrivacySettings = .standard
    @Published private(set) var isLoading = false
    @Published private(set) var didDetectScreenshot = false
    @Published var selectedFilter: StoryViewerFilter = .all
    @Published var selectedReaction: StoryReaction?
    @Published var errorMessage: String?

    private let storyService: StoryService
    private var hasRecordedView = false

    init(story: StoryItem, storyService: StoryService) {
        self.story = story
        self.storyService = storyService
    }

    var filteredViewers: [StoryViewer] {
        switch selectedFilter {
        case .all:
            return viewers
        case .friends:
            return viewers.filter { $0.relationship == .friend }
        case .followers:
            return viewers.filter { $0.relationship == .follower }
        case .nonFollowers:
            return viewers.filter { $0.relationship == .nonFollower }
        case .community:
            return viewers.filter { $0.relationship == .communityMember }
        case .reactions:
            return viewers.filter { $0.reaction != nil }
        case .replies:
            return viewers.filter { $0.replyThreadID != nil }
        }
    }

    var anonymousViewerCount: Int {
        max(0, insights.uniqueViewers - viewers.count)
    }

    func load() async {
        privacySettings = (try? await storyService.fetchStoryPrivacySettings()) ?? .standard
        if story.isOwnedByCurrentUser {
            await refreshOwnerData()
        } else {
            await recordViewIfNeeded()
        }
    }

    func refreshOwnerData() async {
        guard story.isOwnedByCurrentUser else { return }
        isLoading = true
        defer { isLoading = false }

        do {
            async let viewersRequest = storyService.fetchViewers(for: story.id)
            async let insightsRequest = storyService.fetchInsights(for: story.id)
            viewers = try await viewersRequest
            insights = try await insightsRequest
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func setReaction(_ reaction: StoryReaction) async {
        guard !story.isOwnedByCurrentUser else { return }
        let nextReaction: StoryReaction? = selectedReaction == reaction ? nil : reaction

        do {
            try await storyService.setReaction(nextReaction, for: story.id)
            selectedReaction = nextReaction
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func recordScreenshot() async {
        guard !story.isOwnedByCurrentUser else { return }

        do {
            try await storyService.recordScreenshot(of: story.id)
            didDetectScreenshot = true
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func reloadPrivacySettings() async {
        privacySettings = (try? await storyService.fetchStoryPrivacySettings()) ?? .standard
        if story.isOwnedByCurrentUser {
            await refreshOwnerData()
        }
    }

    private func recordViewIfNeeded() async {
        guard !hasRecordedView else { return }
        hasRecordedView = true

        do {
            try await Task.sleep(nanoseconds: 700_000_000)
            try Task.checkCancellation()
            try await storyService.recordView(of: story.id, completionFraction: 1)
            errorMessage = nil
        } catch is CancellationError {
            // Leaving before the story is meaningfully viewed should not create a receipt.
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct StoryViewerSheetView: View {
    let story: StoryItem

    @Environment(\.dismiss) private var dismiss
    @StateObject private var viewModel: StoryViewerSheetViewModel
    @State private var isShowingPrivacy = false
    private let storyService: StoryService

    init(
        story: StoryItem,
        storyService: StoryService = AppEnvironment.shared.storyService
    ) {
        self.story = story
        self.storyService = storyService
        _viewModel = StateObject(
            wrappedValue: StoryViewerSheetViewModel(
                story: story,
                storyService: storyService
            )
        )
    }

    var body: some View {
        NavigationStack {
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 18) {
                    mediaView
                    storyHeader

                    if story.isOwnedByCurrentUser {
                        ownerInsights
                    } else {
                        viewerActions
                    }
                }
                .padding(16)
            }
            .background { SideMenuBackground() }
            .navigationTitle(story.isOwnedByCurrentUser ? "Story Insights" : "Story")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }

                ToolbarItem(placement: .primaryAction) {
                    Button {
                        isShowingPrivacy = true
                    } label: {
                        Label("Story Privacy", systemImage: "lock.shield")
                    }
                }
            }
            .task {
                await viewModel.load()
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.userDidTakeScreenshotNotification)) { _ in
                guard !isShowingPrivacy, !story.isOwnedByCurrentUser else { return }
                Task { await viewModel.recordScreenshot() }
            }
            .sheet(isPresented: $isShowingPrivacy, onDismiss: {
                Task { await viewModel.reloadPrivacySettings() }
            }) {
                StoryPrivacySettingsSheetView(storyService: storyService)
            }
            .alert("Story", isPresented: errorAlertBinding) {
                Button("OK", role: .cancel) {
                    viewModel.errorMessage = nil
                }
            } message: {
                Text(viewModel.errorMessage ?? "")
            }
        }
    }

    private var storyHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(story.authorDisplayName)
                        .font(.title2.weight(.bold))
                        .foregroundStyle(Theme.textPrimary)

                    if let handle = story.authorHandle, !handle.isEmpty {
                        Text(handle)
                            .font(.subheadline)
                            .foregroundStyle(Theme.textSecondary)
                    }
                }

                Spacer()

                Text(RelativeDateTimeFormatter().localizedString(for: story.createdAt, relativeTo: .now))
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }

            if !story.caption.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(story.caption)
                    .font(.body)
                    .foregroundStyle(Theme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                Label(story.visibility.rawValue, systemImage: visibilityIcon)
                Text("Expires \(story.expiresAt, style: .relative)")
            }
            .font(.caption)
            .foregroundStyle(Theme.textSecondary)
        }
        .padding(16)
        .background(cardBackground)
    }

    private var ownerInsights: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Seen by \(viewModel.insights.uniqueViewers)")
                        .font(.title2.weight(.bold))
                        .foregroundStyle(Theme.textPrimary)
                    Text("Unique viewers, including private receipts")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }

                Spacer()

                if viewModel.isLoading {
                    ProgressView()
                        .tint(Theme.textPrimary)
                        .accessibilityLabel("Loading story insights")
                } else {
                    Button {
                        Task { await viewModel.refreshOwnerData() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.headline)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.textPrimary)
                    .accessibilityLabel("Refresh story insights")
                }
            }

            LazyVGrid(columns: [GridItem(.adaptive(minimum: 105), spacing: 10)], spacing: 10) {
                insightCard(title: "Views", value: "\(viewModel.insights.totalViews)", icon: "eye")
                insightCard(title: "Replays", value: "\(viewModel.insights.replays)", icon: "arrow.counterclockwise")
                insightCard(
                    title: "Completion",
                    value: String(format: "%.0f%%", viewModel.insights.completionRate * 100),
                    icon: "chart.bar.fill"
                )
                insightCard(title: "Reactions", value: "\(viewModel.insights.reactions)", icon: "heart.fill")
                insightCard(title: "Replies", value: "\(viewModel.insights.replies)", icon: "bubble.left.fill")
                insightCard(title: "Screenshots", value: "\(viewModel.insights.screenshots)", icon: "camera.viewfinder")
            }

            if viewModel.anonymousViewerCount > 0 {
                Label(
                    "\(viewModel.anonymousViewerCount) viewer\(viewModel.anonymousViewerCount == 1 ? "" : "s") used a private receipt.",
                    systemImage: "eye.slash"
                )
                .font(.footnote)
                .foregroundStyle(Theme.textSecondary)
                .accessibilityLabel("Private receipt viewers: \(viewModel.anonymousViewerCount)")
            }

            viewerFilters
            viewerList
        }
        .padding(16)
        .background(cardBackground)
    }

    private var viewerFilters: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(StoryViewerFilter.allCases) { filter in
                    Button {
                        viewModel.selectedFilter = filter
                    } label: {
                        Text(filter.rawValue)
                            .font(.subheadline.weight(.semibold))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(viewModel.selectedFilter == filter ? Theme.primaryBlue : Theme.glassSurface)
                            )
                            .overlay {
                                Capsule(style: .continuous)
                                    .stroke(Theme.divider, lineWidth: viewModel.selectedFilter == filter ? 0 : 1)
                            }
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.textPrimary)
                    .accessibilityAddTraits(viewModel.selectedFilter == filter ? .isSelected : [])
                }
            }
        }
        .accessibilityLabel("Viewer filters")
    }

    @ViewBuilder
    private var viewerList: some View {
        if viewModel.filteredViewers.isEmpty {
            VStack(spacing: 10) {
                Image(systemName: viewModel.viewers.isEmpty ? "eye.slash" : "line.3.horizontal.decrease.circle")
                    .font(.system(size: 30, weight: .semibold))
                    .foregroundStyle(Theme.textSecondary)
                Text(viewModel.viewers.isEmpty ? "No named viewers yet" : "No viewers match this filter")
                    .font(.headline)
                    .foregroundStyle(Theme.textPrimary)
                Text(viewModel.viewers.isEmpty
                     ? "Views will appear here as people watch your story."
                     : "Choose another filter to see more viewers.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 28)
        } else {
            LazyVStack(spacing: 0) {
                ForEach(Array(viewModel.filteredViewers.enumerated()), id: \.element.id) { index, viewer in
                    viewerRow(viewer)

                    if index < viewModel.filteredViewers.count - 1 {
                        Divider()
                            .overlay(Theme.divider)
                            .padding(.leading, 54)
                    }
                }
            }
        }
    }

    private func viewerRow(_ viewer: StoryViewer) -> some View {
        HStack(spacing: 12) {
            Circle()
                .fill(Theme.primaryBlue.opacity(0.22))
                .frame(width: 44, height: 44)
                .overlay {
                    Text(initials(for: viewer.displayName))
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(Theme.textPrimary)
                }
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(viewer.displayName)
                        .font(.headline)
                        .foregroundStyle(Theme.textPrimary)

                    if let reaction = viewer.reaction {
                        Text(reaction.rawValue)
                            .accessibilityLabel("Reacted \(reaction.accessibilityLabel)")
                    }
                }

                HStack(spacing: 6) {
                    if let handle = viewer.handle, !handle.isEmpty {
                        Text(handle)
                    }
                    Text(viewer.relationship.rawValue)
                }
                .font(.caption)
                .foregroundStyle(Theme.textSecondary)
            }

            Spacer()

            VStack(alignment: .trailing, spacing: 4) {
                Text(viewer.lastViewedAt, style: .relative)
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)

                HStack(spacing: 7) {
                    if viewer.replayCount > 0 {
                        Label("\(viewer.replayCount)", systemImage: "arrow.counterclockwise")
                            .accessibilityLabel("Replayed \(viewer.replayCount) times")
                    }

                    if viewer.screenshotDetected {
                        Image(systemName: "camera.viewfinder")
                            .foregroundStyle(.orange)
                            .accessibilityLabel("Screenshot detected")
                    }
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Theme.textSecondary)
            }
        }
        .padding(.vertical, 11)
        .accessibilityElement(children: .combine)
    }

    private var viewerActions: some View {
        VStack(alignment: .leading, spacing: 16) {
            if story.allowsReplies {
                VStack(alignment: .leading, spacing: 10) {
                    Text("React")
                        .font(.headline)
                        .foregroundStyle(Theme.textPrimary)

                    HStack(spacing: 8) {
                        ForEach(StoryReaction.allCases) { reaction in
                            Button {
                                Task { await viewModel.setReaction(reaction) }
                            } label: {
                                Text(reaction.rawValue)
                                    .font(.title2)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .background(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .fill(viewModel.selectedReaction == reaction ? Theme.primaryBlue.opacity(0.5) : Theme.glassSurface)
                                    )
                                    .overlay {
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .stroke(viewModel.selectedReaction == reaction ? Theme.primaryBlue : Theme.divider, lineWidth: 1)
                                    }
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(reaction.accessibilityLabel)
                            .accessibilityAddTraits(viewModel.selectedReaction == reaction ? .isSelected : [])
                        }
                    }
                }
            } else {
                Label("The creator turned off replies and reactions.", systemImage: "bubble.left.and.exclamationmark.bubble.right")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }

            Divider().overlay(Theme.divider)
            viewReceiptExplanation

            if viewModel.didDetectScreenshot {
                Label("Screenshot event sent when the creator has alerts enabled.", systemImage: "camera.viewfinder")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.orange)
            }
        }
        .padding(16)
        .background(cardBackground)
    }

    private var viewReceiptExplanation: some View {
        Group {
            if viewModel.privacySettings.shareNamedViewReceipts {
                Label("Your name appears in this story's viewer list.", systemImage: "eye")
            } else if story.allowsAnonymousViewers {
                Label("Your view is counted without showing your name.", systemImage: "eye.slash")
            } else {
                Label("This story requires named view receipts.", systemImage: "person.crop.circle.badge.exclamationmark")
            }
        }
        .font(.footnote)
        .foregroundStyle(Theme.textSecondary)
    }

    private func insightCard(title: String, value: String, icon: String) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Image(systemName: icon)
                .font(.headline)
                .foregroundStyle(Theme.primaryBlue)
            Text(value)
                .font(.title2.weight(.bold))
                .foregroundStyle(Theme.textPrimary)
            Text(title)
                .font(.caption)
                .foregroundStyle(Theme.textSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(Color.black.opacity(0.14))
                .overlay {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(Theme.divider, lineWidth: 1)
                }
        )
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title): \(value)")
    }

    @ViewBuilder
    private var mediaView: some View {
        if let media = story.media {
            StoryMediaDisplayView(media: media, authorName: story.authorDisplayName)
                .frame(maxWidth: .infinity)
                .frame(minHeight: 220, maxHeight: 520)
                .background(Color.black.opacity(0.32))
                .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        } else {
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: [Theme.backgroundViolet, Theme.primaryBlue.opacity(0.72)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                .frame(minHeight: 220)
                .overlay {
                    Text(story.caption.isEmpty ? "Text story" : story.caption)
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(Theme.textPrimary)
                        .multilineTextAlignment(.center)
                        .padding(28)
                }
                .accessibilityLabel("Text story from \(story.authorDisplayName)")
        }
    }

    private var cardBackground: some View {
        RoundedRectangle(cornerRadius: 20, style: .continuous)
            .fill(Theme.glassSurface)
            .overlay {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(Theme.divider, lineWidth: 1)
            }
    }

    private var visibilityIcon: String {
        switch story.visibility {
        case .onlyMe:
            return "lock.fill"
        case .friends:
            return "person.2.fill"
        case .everyone:
            return "globe.americas.fill"
        }
    }

    private func initials(for name: String) -> String {
        let characters = name
            .split(separator: " ")
            .prefix(2)
            .compactMap(\.first)
        return characters.isEmpty ? "?" : String(characters)
    }

    private var errorAlertBinding: Binding<Bool> {
        Binding(
            get: { viewModel.errorMessage != nil },
            set: { newValue in
                if !newValue {
                    viewModel.errorMessage = nil
                }
            }
        )
    }
}

private struct StoryMediaDisplayView: View {
    let media: StoryMedia
    let authorName: String

    var body: some View {
        switch media.mediaType {
        case .photo:
            photoView
        case .video:
            videoView
        }
    }

    @ViewBuilder
    private var photoView: some View {
        if media.hasLocalPayload, let image = UIImage(data: media.payload) {
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .accessibilityLabel("Story photo from \(authorName)")
        } else if let remoteURL = media.remoteURL {
            AsyncImage(url: remoteURL, transaction: Transaction(animation: .easeInOut(duration: 0.2))) { phase in
                switch phase {
                case .empty:
                    ProgressView()
                        .tint(.white)
                        .accessibilityLabel("Loading story photo")
                case .success(let image):
                    image
                        .resizable()
                        .scaledToFit()
                        .accessibilityLabel("Story photo from \(authorName)")
                case .failure:
                    unavailableMediaView
                @unknown default:
                    unavailableMediaView
                }
            }
        } else {
            unavailableMediaView
        }
    }

    @ViewBuilder
    private var videoView: some View {
        if media.hasLocalPayload {
            TransientVideoPlayerView(videoData: media.payload)
                .accessibilityLabel("Story video from \(authorName)")
        } else if let remoteURL = media.remoteURL {
            RemoteStoryVideoPlayerView(url: remoteURL)
                .accessibilityLabel("Story video from \(authorName)")
        } else {
            unavailableMediaView
        }
    }

    private var unavailableMediaView: some View {
        ZStack {
            Color.black.opacity(0.28)
            Label("Media unavailable", systemImage: "photo.badge.exclamationmark")
                .foregroundStyle(Theme.textSecondary)
        }
    }
}

private struct RemoteStoryVideoPlayerView: View {
    @State private var player: AVPlayer

    init(url: URL) {
        _player = State(initialValue: AVPlayer(url: url))
    }

    var body: some View {
        VideoPlayer(player: player)
            .onAppear { player.play() }
            .onDisappear {
                player.pause()
                player.seek(to: .zero)
            }
    }
}

private struct StoryPrivacySettingsSheetView: View {
    @Environment(\.dismiss) private var dismiss

    let storyService: StoryService

    @State private var settings: StoryPrivacySettings = .standard
    @State private var isLoading = true
    @State private var isSaving = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle("Show when I view stories", isOn: $settings.shareNamedViewReceipts)
                    Toggle("Allow viewers without receipts", isOn: $settings.allowViewersWithoutReceipts)
                } header: {
                    Text("View receipts")
                } footer: {
                    Text("Turning off your named receipt means your own story insights show aggregate counts instead of private viewers who also hide receipts.")
                }

                Section("Story interactions") {
                    Toggle("Allow replies and reactions", isOn: $settings.allowReplies)
                    Toggle("Allow sharing", isOn: $settings.allowSharing)
                    Toggle("Screenshot alerts", isOn: $settings.screenshotAlerts)
                }

                Section {
                    Picker("Keep named viewer history", selection: $settings.namedViewerHistoryHours) {
                        Text("24 hours").tag(24)
                        Text("48 hours").tag(48)
                        Text("72 hours").tag(72)
                        Text("7 days").tag(168)
                    }
                } header: {
                    Text("Viewer history")
                } footer: {
                    Text("Aggregate story metrics can remain in your archive after named viewer history expires.")
                }

                Section("Screenshot limits") {
                    Text("OneWay can report screenshots only when iOS sends an in-app screenshot event. It cannot detect a separate camera pointed at the screen.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .scrollContentBackground(.hidden)
            .background { SideMenuBackground() }
            .navigationTitle("Story Privacy")
            .navigationBarTitleDisplayMode(.inline)
            .disabled(isLoading || isSaving)
            .overlay {
                if isLoading {
                    ProgressView("Loading privacy settings")
                        .padding(18)
                        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16))
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "Saving…" : "Save") {
                        Task { await save() }
                    }
                    .disabled(isLoading || isSaving)
                }
            }
            .task {
                await load()
            }
            .alert("Story Privacy", isPresented: Binding(
                get: { errorMessage != nil },
                set: { if !$0 { errorMessage = nil } }
            )) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(errorMessage ?? "")
            }
        }
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }

        do {
            settings = try await storyService.fetchStoryPrivacySettings()
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func save() async {
        isSaving = true
        defer { isSaving = false }

        do {
            try await storyService.updateStoryPrivacySettings(settings)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
