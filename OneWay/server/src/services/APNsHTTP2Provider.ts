import { readFileSync } from "node:fs";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { createPrivateKey, sign } from "node:crypto";

export interface APNsNotification {
  topic: string;
  pushType: "voip" | "alert";
  priority: number;
  expiry: number;
  payload: Record<string, unknown>;
  rawPayload?: Record<string, unknown>;
}

export interface APNsProviderOptions {
  token?: { key: string; keyId: string; teamId: string };
  cert?: string;
  key?: string;
  production?: boolean;
}

export interface APNsSendResult {
  sent: Array<{ device: string }>;
  failed: Array<{ device: string; status?: string; response?: { reason?: string } }>;
}

/**
 * Minimal APNs HTTP/2 client built only on supported Node APIs. It replaces the
 * abandoned `apn` dependency and deliberately exposes the narrow surface used
 * by OneWay. Payload values and credentials are never logged here.
 */
export class APNsHTTP2Provider {
  private readonly authority: string;
  private readonly connectOptions: Record<string, unknown>;
  private readonly tokenAuth: APNsProviderOptions["token"];
  private cachedToken: { value: string; issuedAt: number } | null = null;
  private closed = false;
  private sessions = new Set<ClientHttp2Session>();
  private reusableSession: ClientHttp2Session | null = null;
  private connecting: Promise<ClientHttp2Session> | null = null;
  private readonly connectionTimeoutMs: number;
  private readonly requestTimeoutMs: number;

  constructor(options: APNsProviderOptions, private readonly transport: {
    open?: typeof connect; connectionTimeoutMs?: number; requestTimeoutMs?: number;
  } = {}) {
    this.connectionTimeoutMs = boundedTimeout(transport.connectionTimeoutMs);
    this.requestTimeoutMs = boundedTimeout(transport.requestTimeoutMs);
    this.authority = options.production
      ? "https://api.push.apple.com"
      : "https://api.sandbox.push.apple.com";
    this.tokenAuth = options.token;
    this.connectOptions = options.cert && options.key
      ? { cert: readCredential(options.cert), key: readCredential(options.key) }
      : {};
    if (!this.tokenAuth && !(options.cert && options.key)) {
      throw new Error("apns_credentials_required");
    }
  }

  async send(notification: APNsNotification, recipients: string | string[]): Promise<APNsSendResult> {
    if (this.closed) throw new Error("apns_provider_closed");
    const devices = Array.isArray(recipients) ? recipients : [recipients];
    const payload = Buffer.from(JSON.stringify(notification.rawPayload ?? notification.payload), "utf8");
    if (payload.byteLength > 4_096) {
      return { sent: [], failed: devices.map((device) => ({ device, status: "413", response: { reason: "PayloadTooLarge" } })) };
    }

    const session = await this.connection();
    const results = await Promise.all(devices.map((device) => this.sendOne(session, notification, device, payload)));
    return {
      sent: results.filter((result) => result.ok).map((result) => ({ device: result.device })),
      failed: results.filter((result) => !result.ok).map((result) => ({
        device: result.device, status: result.status, response: { reason: result.reason },
      })),
    };
  }

  shutdown(): void {
    this.closed = true;
    this.cachedToken = null;
    this.reusableSession = null;
    for (const session of this.sessions) session.destroy();
    this.sessions.clear();
  }

  private async connection(): Promise<ClientHttp2Session> {
    if (this.closed) throw new Error("apns_provider_closed");
    if (this.reusableSession && !this.reusableSession.destroyed && !this.reusableSession.closed) return this.reusableSession;
    if (this.connecting) return this.connecting;
    const session = (this.transport.open ?? connect)(this.authority, this.connectOptions);
    this.sessions.add(session);
    const discard = () => { if (this.reusableSession === session) this.reusableSession = null; };
    // Keep one HTTP/2 connection per environment; multiplex bounded workers on
    // it instead of repeating DNS/TLS for every ring. GOAWAY retires it for new
    // requests while existing streams finish or hit their individual deadline.
    session.on("error", discard);
    session.on("goaway", () => { discard(); session.close(); });
    session.on("close", () => { discard(); this.sessions.delete(session); });
    session.setTimeout(60_000, () => { discard(); session.destroy(); });
    const pending = waitForConnection(session, this.connectionTimeoutMs).then(() => {
      if (this.closed || session.destroyed || session.closed) throw new Error("apns_connection_closed");
      this.reusableSession = session; return session;
    }).catch((error) => { session.destroy(); throw error; }).finally(() => {
      if (this.connecting === pending) this.connecting = null;
    });
    this.connecting = pending;
    return pending;
  }

  private sendOne(
    session: ClientHttp2Session,
    notification: APNsNotification,
    device: string,
    payload: Buffer,
  ): Promise<{ ok: boolean; device: string; status: string; reason: string }> {
    return new Promise((resolve) => {
      const headers: Record<string, string | number> = {
        [constants.HTTP2_HEADER_METHOD]: "POST",
        [constants.HTTP2_HEADER_PATH]: `/3/device/${encodeURIComponent(device)}`,
        "apns-topic": notification.topic,
        "apns-push-type": notification.pushType,
        "apns-priority": String(notification.priority),
        "apns-expiration": String(notification.expiry),
        "content-type": "application/json",
      };
      const authorization = this.authorizationHeader();
      if (authorization) headers.authorization = authorization;

      const request = session.request(headers);
      let status = "0";
      const response: Buffer[] = [];
      let finished = false;
      const finish = (reason: string) => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        resolve({ ok: status === "200" && reason === "Success", device, status, reason });
      };
      const timer = setTimeout(() => {
        finish("NetworkTimeout"); request.close(constants.NGHTTP2_CANCEL);
      }, this.requestTimeoutMs);
      timer.unref();
      request.setEncoding("utf8");
      request.on("response", (value) => { status = String(value[constants.HTTP2_HEADER_STATUS] ?? "0"); });
      request.on("data", (chunk: string) => response.push(Buffer.from(chunk, "utf8")));
      request.on("error", () => finish("NetworkError"));
      request.on("close", () => finish("NetworkError"));
      request.on("end", () => {
        const reason = parseReason(Buffer.concat(response).toString("utf8"));
        finish(reason ?? (status === "200" ? "Success" : "Unknown"));
      });
      request.end(payload);
    });
  }

  private authorizationHeader(): string | null {
    if (!this.tokenAuth) return null;
    const now = Math.floor(Date.now() / 1000);
    if (this.cachedToken && now - this.cachedToken.issuedAt < 50 * 60) {
      return `bearer ${this.cachedToken.value}`;
    }
    const header = base64URL(JSON.stringify({ alg: "ES256", kid: this.tokenAuth.keyId }));
    const claims = base64URL(JSON.stringify({ iss: this.tokenAuth.teamId, iat: now }));
    const signingInput = `${header}.${claims}`;
    const signature = sign("sha256", Buffer.from(signingInput), {
      key: createPrivateKey(readCredential(this.tokenAuth.key)),
      dsaEncoding: "ieee-p1363",
    });
    const value = `${signingInput}.${base64URL(signature)}`;
    this.cachedToken = { value, issuedAt: now };
    return `bearer ${value}`;
  }
}

function waitForConnection(session: ClientHttp2Session, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer); session.removeListener("connect", connected);
      session.removeListener("error", failed); session.removeListener("close", closed);
      if (error) reject(error); else resolve();
    };
    const connected = () => finish(), failed = (error: Error) => finish(error);
    const closed = () => finish(new Error("apns_connection_closed"));
    const timer = setTimeout(() => finish(new Error("apns_connection_timeout")), timeoutMs);
    timer.unref();
    session.once("connect", connected); session.once("error", failed); session.once("close", closed);
  });
}

function boundedTimeout(value: number = 5_000): number {
  if (!Number.isFinite(value) || value < 1 || value > 30_000) throw new Error("invalid_apns_timeout");
  return value;
}

function readCredential(value: string): string {
  return value.includes("-----BEGIN") ? value : readFileSync(value, "utf8");
}

function base64URL(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function parseReason(body: string): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    return typeof parsed.reason === "string" ? parsed.reason : null;
  } catch {
    return null;
  }
}
