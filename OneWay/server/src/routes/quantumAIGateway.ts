import express, { type RequestHandler } from "express";
import { timingSafeEqual } from "node:crypto";
import type { AuthenticatedRequest } from "../middleware/auth";
import { writeAIChunk } from "../services/quantumAITransport";

export function gatewaySecretMatches(actual: string | undefined, expected: string): boolean {
  const supplied = Buffer.from((actual ?? "").replace(/^Bearer\s+/i, ""));
  const secret = Buffer.from(expected);
  return secret.length >= 32 && supplied.length === secret.length && timingSafeEqual(supplied, secret);
}

/** Fixed origins come exclusively from deployment configuration, never request input. */
export function validateAIServiceOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid AI service origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || !url.hostname)
    throw new Error("Invalid AI service origin");
  return url.origin;
}

/** Account checks remain on the API, for both hosted services and legacy Mac tunnels. */
export function quantumAIGatewayRouter(options: {
  secret: string; serviceOrigin?: string; authenticate?: RequestHandler; clock?: () => number; forward?: typeof fetch
}) {
  const router = express.Router();
  const now = options.clock ?? Date.now;
  const forward = options.forward ?? fetch;
  const configuredOrigin = options.serviceOrigin ?? process.env.ONEWAY_AI_SERVICE_ORIGIN;
  const fixedOrigin = configuredOrigin ? validateAIServiceOrigin(configuredOrigin) : undefined;
  let origin: { url: string; seen: number } | undefined;
  router.post("/gateway-register", (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!gatewaySecretMatches(req.header("authorization"), options.secret)) { res.status(401).json({ error: "unauthenticated" }); return; }
    if (fixedOrigin) { res.status(409).json({ error: "fixed_ai_service_configured" }); return; }
    const url = req.body?.origin;
    if (typeof url !== "string" || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url)) { res.status(400).json({ error: "invalid_gateway" }); return; }
    origin = { url, seen: now() }; res.status(204).end();
  });
  router.use(options.authenticate ?? require("../middleware/auth").authMiddleware);
  router.use(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const userId = (req as AuthenticatedRequest).userId;
    if (!/^[A-Za-z0-9_:.\-]{1,64}$/.test(userId ?? "")) { res.status(401).json({ error: "unauthenticated" }); return; }
    if (!["GET", "POST"].includes(req.method) || !/^\/(config|chat(?:\/stream)?|files|tools|exports|artifacts(?:\/[0-9a-f-]{36}\/content)?|jobs\/[0-9a-f-]{36})$/.test(req.path)) { res.status(404).end(); return; }
    // Keep the origin's exact artifact bytes intact on the final download hop too.
    if (/^\/artifacts\/[0-9a-f-]{36}\/content$/.test(req.path)) res.set("Cache-Control", "private, no-store, no-transform");
    const target = fixedOrigin ?? (origin && now() - origin.seen <= 120_000 ? origin.url : undefined);
    if (!target || options.secret.length < 32) { res.status(503).json({ error: "ai_unavailable" }); return; }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 185_000);
    const close = () => { if (!res.writableEnded) controller.abort(); };
    req.once("aborted", close); res.once("close", close);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancelReader = () => { void reader?.cancel().catch(() => {}); };
    controller.signal.addEventListener("abort", cancelReader, { once: true });
    try {
      const result = await forward(target + "/api/quantum-ai" + req.path, {
        method: req.method, redirect: "error", signal: controller.signal,
        headers: { Authorization: `Bearer ${options.secret}`, "x-oneway-gateway-user": userId, "Content-Type": "application/json" },
        ...(req.method === "POST" ? { body: JSON.stringify(req.body) } : {}),
      });
      const streaming = req.path === "/chat/stream" && result.ok;
      if (streaming && !/application\/(?:x-)?ndjson/.test(result.headers.get("content-type") ?? "")) throw new Error("invalid_stream");
      for (const key of ["content-type", "content-disposition", "content-security-policy", "x-content-type-options", "retry-after", "ratelimit-policy", "ratelimit"]) {
        const value = result.headers.get(key); if (value) res.set(key, value);
      }
      res.status(result.status);
      if (streaming) { res.set("X-Accel-Buffering", "no"); res.flushHeaders(); }
      if (!result.body && streaming) throw new Error("invalid_stream");
      if (result.body) {
        reader = result.body.getReader();
        if (controller.signal.aborted) cancelReader();
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let pending = "", terminal = false;
        for (;;) {
          const chunk = await reader.read();
          if (controller.signal.aborted) throw new Error("stream_closed");
          if (chunk.done) break;
          if (!streaming) { await writeAIChunk(res, chunk.value, controller.signal); continue; }
          pending += decoder.decode(chunk.value, { stream: true });
          let end: number;
          while ((end = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, end); pending = pending.slice(end + 1);
            if (line.length > 65536) throw new Error("invalid_stream");
            let event: any;
            try { event = JSON.parse(line); } catch { throw new Error("invalid_stream"); }
            if ((event.type === "delta" && typeof event.text === "string") ||
                (event.type === "done" && typeof event.response?.text === "string") ||
                (event.type === "error" && typeof event.error === "string" && /^[a-z_]{1,64}$/.test(event.error))) {
              terminal = event.type !== "delta";
              await writeAIChunk(res, line + "\n", controller.signal);
            } else throw new Error("invalid_stream");
            if (terminal) break;
          }
          if (pending.length > 65536) throw new Error("invalid_stream");
          if (terminal) break;
        }
        if (streaming && !terminal) throw new Error("incomplete_stream");
      }
      res.end();
    } catch {
      if (res.destroyed || (controller.signal.aborted && !timedOut)) return;
      if (!res.headersSent) res.status(503).json({ error: "ai_unavailable" });
      else if (req.path === "/chat/stream") {
        // A disconnected/truncated upstream is never converted into a successful done.
        res.end(JSON.stringify({ type: "error", error: timedOut ? "ai_timed_out" : "ai_stream_incomplete" }) + "\n");
      } else res.destroy();
    } finally {
      clearTimeout(timer); req.off("aborted", close); res.off("close", close); controller.abort();
      controller.signal.removeEventListener("abort", cancelReader);
      await reader?.cancel().catch(() => {}); reader?.releaseLock();
    }
  });
  return router;
}
