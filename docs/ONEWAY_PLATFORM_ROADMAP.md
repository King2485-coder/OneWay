# OneWay Platform Leadership Roadmap

OneWay should not become a smaller copy of every social platform. It should become the most coherent place to move from **person → conversation → community → content → action** while preserving user control and truthful privacy.

## Product promise

**One identity. One people graph. One inbox. One creator. One search. One Wallet.**

Every new feature must pass three gates:

1. It reduces user effort or app switching.
2. It reuses OneWay's shared identity, relationship, discovery, Community, or Wallet systems.
3. It does not weaken privacy, accessibility, reliability, or navigation clarity.

## Non-negotiable platform rules

- Private messages and calls are never used to target public-feed recommendations.
- Encryption labels describe the protection actually active in production.
- Story viewers are told when their name is visible before a receipt is recorded.
- Private Story media is delivered through expiring, visibility-checked capabilities.
- Anonymous receipt users appear only in aggregate metrics.
- A creator's screenshot-alert setting controls whether screenshot events are retained.
- Every algorithmic feed has a user-controlled alternative.
- Users can understand and change why content is recommended.
- AI access to private content requires explicit, revocable permission.
- Dynamic Type, VoiceOver, reduced motion, high contrast, and keyboard navigation are release gates.
- No demo viewers, engagement, balances, or live data may appear as real production activity.

## Phase 1: Story trust foundation

**Status: implementation branch active**

### Product scope

- Named Story viewer list for creators
- Aggregate counts for anonymous receipt viewers
- Viewer filters: friends, followers, non-followers, Community members, reactions, replies
- Reactions and replay counts
- Completion, exits, replies, reactions, screenshot, and total-view insights
- Story receipt reciprocity and anonymous-view controls
- Reply, sharing, screenshot-alert, and viewer-history controls
- Honest screenshot limitations
- Hosted photo and video playback
- Expiring, viewer-scoped media delivery
- Persistent Story, view, privacy, and relationship data models
- Database migration, persistent deployment storage, server validation, and iOS build gates

### Release gates

- Server schema validation and TypeScript build pass
- iOS simulator build passes
- Story media cannot be fetched from its raw storage path
- Expired, private, and friends-only Stories fail closed
- Owner-only viewer and insight endpoints reject non-owners
- Disabled screenshot alerts retain no screenshot event
- Two physical-device test covers publish, view, anonymous receipt, reaction, replay, screenshot, expiry, and deletion

## Phase 2: Relationship graph and Moments 2.0

### Relationship graph

- Replace the remaining local Friend stub with the production relationship service
- Friend requests, follows, blocks, restrictions, and Community membership share one relationship policy layer
- Close Friends and reusable audience templates
- Hide Story from selected people
- Parent/teen and private-account safety defaults

### Moments 2.0

- Story archive and Highlights
- Collaborative Moments with per-contributor ownership and removal controls
- Community Stories with contributor approval and moderation queue
- Shop and product Stories
- Polls, questions, links, captions, drafts, and scheduling
- Reply threads routed into the unified inbox
- Licensed music only, with region and rights enforcement

### Release gates

- Audience-policy tests cover every relationship state
- Blocks override follows, friendships, invitations, and Community membership
- Deleting a contribution removes only that contributor's media unless the whole Moment is deleted
- Moderator actions are auditable and reversible where appropriate

## Phase 3: User-controlled discovery

- Feed selector: For You, Following, Friends, Communities, Nearby, Live, Chronological
- Custom feeds users can create, pin, share, mute, or delete
- "Why am I seeing this?" on every recommended item
- More like this, less like this, hide topic, mute account, never use this signal
- Recommendation-history reset and topic controls
- Transparent ad labels and separation from organic ranking
- Search across people, posts, Communities, Shops, Sites, and the web through Quantum

### Release gates

- Chronological feeds contain no hidden ranking
- Private-message content is excluded from recommendation features
- Every recommendation exposes its major reason codes
- Resetting recommendations removes historical ranking features within the documented window

## Phase 4: Creator, business, and commerce system

- One identity with Personal, Creator, Business, and Community Admin modes
- Creator Studio inside the universal `+` Hub
- Drafts, scheduling, content calendar, asset library, and reusable publishing templates
- Unified analytics with reach, retention, conversion, revenue, and audience-quality metrics
- Watch, talk, shop, and buy without leaving the live social context
- Subscriptions, tips, paid Communities, affiliate attribution, and transparent payout status
- Collections, wish lists, shared boards, recurring purchases, and "order my usual"
- Shop messages remain clearly labeled and separated from personal conversations

### Release gates

- Financial totals reconcile to source transactions
- Merchant, creator, and customer permissions are isolated
- Refund, dispute, tax, payout, and affiliate states are explicit
- Commerce failures never block access to personal communication

## Phase 5: Quantum actions and permissioned AI

- Search results expose the next useful action, not only a destination
- Person: Message, Chirp, Call, Video, Follow
- Community: Preview, Join, Ask, View rules
- Shop: Buy, Message, Follow, Save, Reorder
- Site: Open, Save, Share, Contact
- AI-assisted drafting, organization, moderation support, shopping comparison, and selected-content summaries
- Per-surface AI permissions with clear data boundaries and deletion controls

### Release gates

- AI never silently reads protected conversations
- Generated actions require the same authorization as manual actions
- Purchases, sends, posts, account changes, and other consequential actions show a final review state
- AI output is labeled and auditable where it affects moderation, money, reach, or safety

## Phase 6: Safety, portability, and platform durability

- Unified block, mute, restrict, report, appeal, and safety-center flows
- Moderator tooling, evidence preservation, rate limits, and abuse detection
- Data export for posts, media, saved content, Communities, purchases, and account history
- Account deletion with transparent retention exceptions
- Service health, delivery-state transparency, retry queues, and incident messaging
- Cross-platform parity plan for iOS, web, and Android
- Public privacy and security documentation tied to production behavior

### Release gates

- Safety reports cannot be silently discarded
- Exported data is complete, structured, and understandable
- Deletion removes data from active systems and documents lawful backup-retention windows
- Reliability dashboards distinguish queued, delivered, failed, and retried activity

## Delivery model

Each phase ships through a focused branch and pull request with:

- written acceptance criteria
- database and rollback plan
- unit and integration tests
- iOS and server build gates
- privacy and abuse review
- accessibility review
- two-device validation where communication or presence is involved
- production observability before rollout

Large bundles should not be merged merely because every screen looks finished. OneWay leads by making the invisible plumbing trustworthy, then making that trust feel effortless on the surface.
