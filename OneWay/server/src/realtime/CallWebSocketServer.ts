/**
 * Authenticated WebSocket signalling for OneWay calls.
 *
 * Messages are processed sequentially per socket so an asynchronous JWT and
 * session-version check always completes before any call event is accepted.
 */

import type { Server as HTTPServer, IncomingMessage } from "http";

import { parseAuthToken } from "../middleware/auth";
import type { ICallRegistry } from "../services/CallRegistry";
import type {
  AuthPayload,
  CallIdPayload,
  CallSession,
  CallSignalPayload,
  ClientMessage,
  InvitePayload,
  PresenceUpdatePayload,
  ServerEvent,
  ServerMessage,
} from "../types/calls";

interface WSLike {
  readyState: number;
  on(event: "message", cb: (data: Buffer | string) => void): void;
  on(event: "close", cb: () => void): void;
  on(event: "pong", cb: () => void): void;
  send(data: string): void;
  ping(): void;
  terminate(): void;
  close(code?: number, reason?: string): void;
}

interface WSServerLike {
  on(event: "connection", cb: (ws: WSLike, req: IncomingMessage) => void): void;
  clients: Set<WSLike>;
  close(): void;
}

const WS_OPEN = 1;

export interface CallWebSocketServerDeps {
  registry: ICallRegistry;
  path?: string;
  onCallInvited?: (callerId: string, calleeId: string, call: CallSession) => void;
}

interface SocketAuthState {
  userId: string | null;
}

export class CallWebSocketServer {
  private wss: WSServerLike | null = null;
  private socketsByUser = new Map<string, Set<WSLike>>();
  private userOfSocket = new WeakMap<WSLike, string>();
  private heartbeat: NodeJS.Timeout | null = null;
  private alive = new WeakSet<WSLike>();

  constructor(private readonly deps: CallWebSocketServerDeps) {}

  start(httpServer: HTTPServer): void {
    let WSConstructor: {
      new (opts: { server: HTTPServer; path?: string }): WSServerLike;
    };

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const wsModule = require("ws");
      WSConstructor = (wsModule.WebSocketServer ?? wsModule.Server) as typeof WSConstructor;
    } catch {
      console.warn(
        "[ws] `ws` package not installed. WebSocket signalling disabled."
      );
      return;
    }

    if (!WSConstructor) {
      console.warn("[ws] WebSocket server constructor unavailable.");
      return;
    }

    this.wss = new WSConstructor({
      server: httpServer,
      path: this.deps.path ?? "/ws/calls",
    });
    this.wss.on("connection", (socket, request) =>
      this.onConnection(socket, request)
    );

    this.deps.registry.on("call:changed", (call: CallSession) =>
      this.fanOutCallChange(call)
    );
    this.deps.registry.on("call:removed", (call: CallSession) =>
      this.fanOutCallEnded(call)
    );

    this.heartbeat = setInterval(() => this.runHeartbeat(), 25_000);
    this.heartbeat.unref();
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.wss?.close();
    this.wss = null;
  }

  notifyCallChanged(call: CallSession | undefined): void {
    if (call) this.fanOutCallChange(call);
  }

  private onConnection(socket: WSLike, _request: IncomingMessage): void {
    this.alive.add(socket);
    const state: SocketAuthState = { userId: null };
    let messageQueue = Promise.resolve();

    socket.on("pong", () => this.alive.add(socket));

    socket.on("message", (raw) => {
      messageQueue = messageQueue
        .then(() => this.processMessage(socket, state, raw))
        .catch((error) => {
          console.error("[ws] message processing failed", error);
          this.send(socket, "error", {
            code: "internal_error",
            message: "message processing failed",
          });
        });
    });

    socket.on("close", () => {
      if (!state.userId) return;
      this.unindexSocket(state.userId, socket);
      if (!this.socketsByUser.get(state.userId)?.size) {
        this.broadcastPresence(state.userId, false);
      }
      state.userId = null;
    });
  }

  private async processMessage(
    socket: WSLike,
    state: SocketAuthState,
    raw: Buffer | string
  ): Promise<void> {
    let message: ClientMessage;
    try {
      message = JSON.parse(raw.toString()) as ClientMessage;
    } catch {
      this.send(socket, "error", {
        code: "bad_json",
        message: "could not parse message",
      });
      return;
    }

    if (!message || typeof message.type !== "string") {
      this.send(socket, "error", {
        code: "bad_message",
        message: "missing type",
      });
      return;
    }

    if (!state.userId) {
      if (message.type !== "auth") {
        this.send(socket, "error", {
          code: "not_authed",
          message: "send auth first",
        });
        return;
      }

      const userId = await parseAuthToken(
        (message.payload as AuthPayload | undefined)?.token
      );
      if (!userId) {
        this.send(socket, "error", {
          code: "bad_token",
          message: "auth rejected",
        });
        socket.close(4401, "auth_failed");
        return;
      }

      state.userId = userId;
      this.userOfSocket.set(socket, userId);
      this.indexSocket(userId, socket);
      this.broadcastPresence(userId, true);

      for (const call of this.deps.registry.activeForUser(userId)) {
        this.send(socket, "call:state", { call });
      }
      return;
    }

    this.handleAuthed(socket, state.userId, message);
  }

  private handleAuthed(socket: WSLike, userId: string, message: ClientMessage): void {
    switch (message.type) {
      case "call:invite": {
        const payload = message.payload as InvitePayload | undefined;
        if (!payload?.calleeId) {
          this.send(socket, "error", {
            code: "bad_payload",
            message: "calleeId required",
          });
          return;
        }
        if (payload.calleeId === userId) {
          this.send(socket, "error", {
            code: "self_invite_forbidden",
            message: "cannot call yourself",
          });
          return;
        }

        const call = this.deps.registry.createCall({
          callerId: userId,
          calleeId: payload.calleeId,
          hasVideo: !!payload.hasVideo,
          turnEnabled: true,
        });
        this.send(socket, "call:state", { call });
        this.deps.onCallInvited?.(userId, payload.calleeId, call);
        return;
      }

      case "call:accept":
      case "call:decline":
      case "call:hangup": {
        const payload = message.payload as CallIdPayload | undefined;
        if (!payload?.callId) {
          this.send(socket, "error", {
            code: "bad_payload",
            message: "callId required",
          });
          return;
        }
        this.applyLifecycleAction(socket, userId, message.type, payload.callId);
        return;
      }

      case "call:ice-ready": {
        const payload = message.payload as CallIdPayload | undefined;
        if (payload?.callId) {
          const call = this.deps.registry.get(payload.callId);
          if (call) this.send(socket, "call:state", { call });
        }
        return;
      }

      case "presence:update": {
        const payload = message.payload as PresenceUpdatePayload | undefined;
        if (typeof payload?.online === "boolean") {
          this.broadcastPresence(userId, payload.online);
        }
        return;
      }

      case "call:signal": {
        const payload = message.payload as CallSignalPayload | undefined;
        if (
          !payload?.callId ||
          !payload.toUserId ||
          !payload.kind ||
          !payload.ciphertext
        ) {
          this.send(socket, "error", {
            code: "bad_payload",
            message: "callId/toUserId/kind/ciphertext required",
          });
          return;
        }

        const call = this.deps.registry.get(payload.callId);
        if (!call) {
          this.send(socket, "error", {
            code: "not_found",
            message: "no such call",
          });
          return;
        }

        const isParticipant =
          call.callerId === userId ||
          call.calleeId === userId ||
          call.participants.includes(userId);
        if (!isParticipant) {
          this.send(socket, "error", {
            code: "not_participant",
            message: "not a call participant",
          });
          return;
        }

        const recipients = this.recipientsForCall(call);
        if (!recipients.has(payload.toUserId)) {
          this.send(socket, "error", {
            code: "bad_recipient",
            message: "recipient not in call",
          });
          return;
        }

        this.sendToUser(payload.toUserId, "call:signal", {
          signal: {
            callId: payload.callId,
            fromUserId: userId,
            kind: payload.kind,
            ciphertext: payload.ciphertext,
            senderEphemeralPub: payload.senderEphemeralPub,
            senderIdentityPub: payload.senderIdentityPub,
          },
        });
        return;
      }

      case "auth":
        return;

      default:
        this.send(socket, "error", {
          code: "unknown_event",
          message: message.type,
        });
    }
  }

  private applyLifecycleAction(
    socket: WSLike,
    userId: string,
    type: "call:accept" | "call:decline" | "call:hangup",
    callId: string
  ): void {
    const call = this.deps.registry.get(callId);
    if (!call) {
      this.send(socket, "error", {
        code: "not_found",
        message: "no such call",
      });
      return;
    }

    const isCallee = call.calleeId === userId;
    const isParticipant =
      isCallee ||
      call.callerId === userId ||
      call.participants.includes(userId);

    if (type === "call:accept" || type === "call:decline") {
      if (!isCallee) {
        this.send(socket, "error", {
          code: "not_callee",
          message: "only callee may accept/decline",
        });
        return;
      }
      if (call.status !== "ringing") {
        this.send(socket, "error", {
          code: "wrong_state",
          message: `call is ${call.status}`,
        });
        return;
      }
    }

    if (type === "call:hangup" && !isParticipant) {
      this.send(socket, "error", {
        code: "not_participant",
        message: "not a call participant",
      });
      return;
    }

    try {
      if (type === "call:accept") {
        this.deps.registry.updateStatus(callId, "accepted", (session) => {
          if (!session.participants.includes(userId)) {
            session.participants.push(userId);
          }
        });
      } else if (type === "call:decline") {
        this.deps.registry.updateStatus(callId, "declined");
      } else {
        this.deps.registry.updateStatus(callId, "ended");
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : "internal_error";
      this.send(socket, "error", {
        code: "registry_error",
        message: code,
      });
    }
  }

  private fanOutCallChange(call: CallSession): void {
    const event = mapStatusToEvent(call.status);
    for (const userId of this.recipientsForCall(call)) {
      this.sendToUser(userId, event, { call });
    }
  }

  private fanOutCallEnded(call: CallSession): void {
    for (const userId of this.recipientsForCall(call)) {
      this.sendToUser(userId, "call:ended", { call });
    }
  }

  private recipientsForCall(call: CallSession): Set<string> {
    const recipients = new Set<string>();
    recipients.add(call.callerId);
    recipients.add(call.calleeId);
    for (const participant of call.participants) recipients.add(participant);
    return recipients;
  }

  private broadcastPresence(userId: string, online: boolean): void {
    const recipients = new Set<string>();
    for (const call of this.deps.registry.activeForUser(userId)) {
      recipients.add(call.callerId);
      recipients.add(call.calleeId);
    }
    recipients.delete(userId);

    const event: ServerEvent = online ? "presence:online" : "presence:offline";
    for (const recipient of recipients) {
      this.sendToUser(recipient, event, { userId });
    }
  }

  private indexSocket(userId: string, socket: WSLike): void {
    let sockets = this.socketsByUser.get(userId);
    if (!sockets) {
      sockets = new Set();
      this.socketsByUser.set(userId, sockets);
    }
    sockets.add(socket);
  }

  private unindexSocket(userId: string, socket: WSLike): void {
    const sockets = this.socketsByUser.get(userId);
    if (!sockets) return;
    sockets.delete(socket);
    if (sockets.size === 0) this.socketsByUser.delete(userId);
  }

  private sendToUser(userId: string, type: ServerEvent, payload: unknown): void {
    const sockets = this.socketsByUser.get(userId);
    if (!sockets) return;
    for (const socket of sockets) this.send(socket, type, payload);
  }

  private send(socket: WSLike, type: ServerEvent, payload: unknown): void {
    if (socket.readyState !== WS_OPEN) return;
    const message: ServerMessage = { type, payload };
    try {
      socket.send(JSON.stringify(message));
    } catch (error) {
      console.error("[ws] send failed", error);
    }
  }

  private runHeartbeat(): void {
    if (!this.wss) return;
    for (const socket of this.wss.clients) {
      if (!this.alive.has(socket)) {
        socket.terminate();
        continue;
      }
      this.alive.delete(socket);
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }
  }
}

function mapStatusToEvent(status: CallSession["status"]): ServerEvent {
  switch (status) {
    case "ringing":
      return "call:ringing";
    case "accepted":
      return "call:accepted";
    case "declined":
      return "call:declined";
    case "ended":
    case "missed":
    case "failed":
      return "call:ended";
    default:
      return "call:state";
  }
}
