/** Incoming calls use environment-matched APNs providers and an independent,
 * bounded queue. Call pushes expire from enqueue time, including retries. */
import type { PushTokenStore } from "./PushTokenStore";
import { logger } from "../lib/logger";
import { apnsTokenConfigFromEnv } from "./apnsCredentials";
import { APNsHTTP2Provider, type APNsNotification, type APNsSendResult } from "./APNsHTTP2Provider";

type Environment = "sandbox" | "production";
interface PushProvider {
  send(notification: APNsNotification, recipients: string | string[]): Promise<APNsSendResult>;
  shutdown(): void;
}
export interface VoIPPushArgs {
  userId: string; callId: string; callerId: string; hasVideo: boolean;
  displayName?: string; roomName?: string; callerName?: string; callerNumber?: string;
}
export interface CommunityMessagePushArgs {
  userId: string; communityId: string; communityName: string; messageId: string;
  senderHandle: string; senderDisplayName: string; body: string;
}
type QueueItem = ({ kind: "call" } & VoIPPushArgs | { kind: "communityMessage" } & CommunityMessagePushArgs) & {
  attempt: number; expiresAt: number;
};
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [1_000, 4_000];
const INVALID_TOKEN_REASONS = new Set(["BadDeviceToken", "Unregistered"]);
const NON_RETRYABLE_REASONS = new Set(["BadTopic", "BadCertificate", "BadCertificateEnvironment", "PayloadTooLarge"]);

export class VoIPPushService {
  private providers = new Map<Environment, PushProvider>();
  private bundleId: string | null = null;
  private queues: Record<QueueItem["kind"], QueueItem[]> = { call: [], communityMessage: [] };
  private active: Record<QueueItem["kind"], number> = { call: 0, communityMessage: 0 };
  private retries = new Set<NodeJS.Timeout>();
  private closed = false;
  constructor(private readonly tokens: Pick<PushTokenStore, "get" | "remove">,
    configuration?: { bundleId: string; providers: Map<Environment, PushProvider> }) {
    if (configuration) { this.bundleId = configuration.bundleId; this.providers = configuration.providers; }
    else this.init();
  }
  async send(args: VoIPPushArgs): Promise<void> {
    if (this.closed || !this.providers.size) return;
    this.queues.call.push({ kind: "call", ...args, attempt: 0, expiresAt: Date.now() + 30_000 });
    this.kick("call");
  }
  async sendCommunityMessage(args: CommunityMessagePushArgs): Promise<void> {
    if (this.closed || !this.providers.size) return;
    this.queues.communityMessage.push({ kind: "communityMessage", ...args, attempt: 0, expiresAt: Date.now() + 3_600_000 });
    this.kick("communityMessage");
  }
  shutdown(): void {
    this.closed = true;
    for (const timer of this.retries) clearTimeout(timer);
    this.retries.clear(); this.queues = { call: [], communityMessage: [] };
    for (const provider of this.providers.values()) provider.shutdown();
    this.providers.clear();
  }
  private kick(kind: QueueItem["kind"]): void {
    const limit = kind === "call" ? 4 : 1;
    while (!this.closed && this.queues[kind].length && this.active[kind] < limit) {
      const item = this.queues[kind].shift()!;
      this.active[kind]++;
      void this.attempt(item).catch((error) => {
        // A transient token-store error follows the same bounded retry policy.
        logger.warn({ kind, errorType: error instanceof Error ? error.name : "unknown" }, "[apn] push worker failed");
        return false;
      }).then((ok) => {
        const delay = RETRY_DELAYS_MS[item.attempt];
        if (!ok && !this.closed && item.attempt + 1 < MAX_ATTEMPTS && Date.now() + delay < item.expiresAt) {
          const timer = setTimeout(() => {
            this.retries.delete(timer);
            if (this.closed || Date.now() >= item.expiresAt) return;
            this.queues[kind].push({ ...item, attempt: item.attempt + 1 }); this.kick(kind);
          }, delay);
          timer.unref(); this.retries.add(timer);
        }
      }).finally(() => { this.active[kind]--; this.kick(kind); });
    }
  }
  private async attempt(item: QueueItem): Promise<boolean> {
    if (this.closed || Date.now() >= item.expiresAt || !this.bundleId) return true;
    const record = await this.tokens.get(item.userId);
    if (!record || this.closed || Date.now() >= item.expiresAt) return true;
    const provider = this.providers.get(record.environment);
    // A certificate may support just one environment. Never guess another
    // endpoint or delete a token because credentials for it are unavailable.
    if (!provider) { logger.warn({ environment: record.environment }, "[apn] provider environment unavailable"); return true; }
    const payload = item.kind === "call" ? this.buildPayload(item) : this.buildCommunityPayload(item);
    const note: APNsNotification = {
      topic: item.kind === "call" ? `${this.bundleId}.voip` : this.bundleId,
      pushType: item.kind === "call" ? "voip" : "alert", priority: 10,
      expiry: Math.floor(item.expiresAt / 1_000), payload, rawPayload: payload,
    };
    try {
      const started = Date.now();
      const result = await provider.send(note, record.voipToken);
      if (result.sent.length) {
        logger.info({ kind: item.kind, environment: record.environment, attempt: item.attempt,
          deliveryMs: Date.now() - started }, "[apn] push accepted by Apple");
        return true;
      }
      const reason = result.failed[0]?.response?.reason ?? result.failed[0]?.status ?? "unknown";
      logger.warn({ reason, kind: item.kind, environment: record.environment }, "[apn] push failed");
      if (INVALID_TOKEN_REASONS.has(reason)) {
        // A community alert uses another APNs topic. Its rejection cannot
        // establish that a token registered for VoIP calls is invalid.
        if (item.kind === "call") await this.tokens.remove(record.voipToken);
        return true;
      }
      return NON_RETRYABLE_REASONS.has(reason);
    } catch (error) {
      logger.warn({ kind: item.kind, errorType: error instanceof Error ? error.name : "unknown" }, "[apn] push delivery failed");
      return false;
    }
  }
  private init(): void {
    const bundleId = process.env.APNS_BUNDLE_ID?.trim();
    if (!bundleId) return;
    this.bundleId = bundleId;
    const token = apnsTokenConfigFromEnv();
    if (token) {
      for (const environment of ["sandbox", "production"] as const) {
        this.providers.set(environment, new APNsHTTP2Provider({ token, production: environment === "production" }));
      }
    } else if (process.env.APNS_CERT_PATH && process.env.APNS_KEY_PEM_PATH) {
      const environment = process.env.APNS_ENVIRONMENT === "production" ? "production" : "sandbox";
      this.providers.set(environment, new APNsHTTP2Provider({ cert: process.env.APNS_CERT_PATH,
        key: process.env.APNS_KEY_PEM_PATH, production: environment === "production" }));
    }
  }
  private buildPayload(args: VoIPPushArgs): Record<string, unknown> {
    logger.info({
      eventType: "incoming_oneway_call",
      sound: null,
      usesCallKit: true,
      callId: args.callId,
      hasVideo: args.hasVideo,
      sourceFunction: "VoIPPushService.buildPayload",
    }, "CALL_PUSH_SOUND_POLICY");
    return {
      aps: { alert: "Incoming Call", "content-available": 1 },
      eventType: "incoming_oneway_call",
      callId: args.callId,
      callerId: args.callerId,
      hasVideo: args.hasVideo,
      displayName: args.displayName ?? args.callerId,
      callerName: args.callerName ?? args.callerId,
      callerNumber: args.callerNumber,
      roomName: args.roomName,
    };
  }

  private buildCommunityPayload(args: CommunityMessagePushArgs): Record<string, unknown> {
    const body = args.body.length > 140 ? `${args.body.slice(0, 137)}...` : args.body;
    logger.info({
      eventType: "community.message.created",
      sound: "default",
      usesCallKit: false,
      communityId: args.communityId,
      sourceFunction: "VoIPPushService.buildCommunityPayload",
    }, "CALL_PUSH_SOUND_POLICY");
    return {
      aps: {
        alert: {
          title: args.communityName,
          subtitle: args.senderDisplayName || args.senderHandle,
          body,
        },
        sound: "default",
        category: "COMMUNITY_MESSAGE",
        "thread-id": `community:${args.communityId}`,
      },
      type: "community.message.created",
      communityId: args.communityId,
      messageId: args.messageId,
      senderHandle: args.senderHandle,
      route: `oneway://community/${args.communityId}`,
    };
  }
}
