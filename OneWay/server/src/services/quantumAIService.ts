import express from "express";
import type { Server } from "node:http";
import fs from "node:fs/promises";
import { gatewaySecretMatches } from "../routes/quantumAIGateway";
import { quantumAIRouter } from "../routes/quantumAI";
import { quantumAISettings } from "./quantumAI";
import { quantumAIToolSettings } from "./quantumAIToolSettings";
import { purgeAIWorkspace } from "./quantumAITools";

/** A private, gateway-authenticated service; it never accepts end-user JWTs directly. */
export function createQuantumAIService(options: { secret: string; request?: typeof fetch }) {
  if (options.secret.length < 32) throw new Error("AI gateway authentication must be configured");
  const app = express();
  app.disable("x-powered-by");
  app.get("/health/live", (_req, res) => res.set("Cache-Control", "no-store").json({ status: "live" }));
  let readiness: { expires: number; ready: boolean } | undefined;
  let checking: Promise<boolean> | undefined;
  async function ready(): Promise<boolean> {
    const settings = quantumAISettings();
    if (!settings) return false;
    try {
      const root = quantumAIToolSettings().root;
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      await fs.access(root, fs.constants.R_OK | fs.constants.W_OK);
      const result = await (options.request ?? fetch)(settings.base + (settings.protocol === "ollama" ? "/api/tags" : "/models"), {
        redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}
      });
      if (!result.ok) return false;
      const data: any = await result.json();
      return settings.protocol === "ollama"
        ? Array.isArray(data.models) && data.models.some((m: any) => m.name === settings.model || m.model === settings.model)
        : Array.isArray(data.data) && data.data.some((m: any) => m.id === settings.model);
    } catch { return false; }
  }
  app.get("/health/ready", async (_req, res) => {
    if (!readiness || readiness.expires < Date.now()) {
      checking ??= ready();
      const result = await checking;
      readiness = { expires: Date.now() + 5_000, ready: result }; checking = undefined;
    }
    res.set("Cache-Control", "no-store").status(readiness.ready ? 200 : 503).json({ status: readiness.ready ? "ready" : "unavailable" });
  });
  app.use(express.json({ limit: "10mb" }));
  // This route is not on the public gateway allowlist. Only the server's due
  // account-deletion worker may call it with the existing private service key.
  app.post("/internal/ai-workspaces/purge", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (!gatewaySecretMatches(req.header("authorization"), options.secret)) { res.status(401).end(); return; }
    if (!req.body || Object.keys(req.body).length !== 1 || typeof req.body.userId !== "string" || !/^[A-Za-z0-9_:.\-]{1,64}$/.test(req.body.userId)) {
      res.status(400).json({ error: "invalid_cleanup_request" }); return;
    }
    try { await purgeAIWorkspace(req.body.userId); res.status(204).end(); }
    catch { if (!res.destroyed) res.status(503).json({ error: "ai_cleanup_unavailable" }); }
  });
  app.use("/api/quantum-ai", quantumAIRouter((req, res, next) => {
    const owner = req.header("x-oneway-gateway-user") ?? "";
    if (!gatewaySecretMatches(req.header("authorization"), options.secret) || !/^[A-Za-z0-9_:.\-]{1,64}$/.test(owner)) {
      res.status(401).json({ error: "unauthenticated" }); return;
    }
    (req as any).userId = owner; (req as any).authMode = "jwt"; next();
  }));
  // Avoid Express's default error page, which can include request-adjacent details.
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error?.type === "entity.too.large" ? 413 : 400).json({ error: "invalid_ai_request" });
  });
  return app;
}

export function startQuantumAIService(env: NodeJS.ProcessEnv = process.env): Server {
  const port = Number(env.PORT || env.ONEWAY_AI_SERVICE_PORT || "4319");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid AI service port");
  if (env.NODE_ENV === "production" && !env.ONEWAY_AI_WORKSPACE_DIR?.startsWith("/"))
    throw new Error("Production AI requires an explicit persistent workspace path");
  const app = createQuantumAIService({ secret: env.ONEWAY_AI_GATEWAY_SECRET ?? "" });
  const server = app.listen(port, env.ONEWAY_AI_SERVICE_HOST || "127.0.0.1");
  server.requestTimeout = 200_000;
  server.headersTimeout = 15_000;
  const shutdown = () => {
    server.close();
    const timer = setTimeout(() => server.closeAllConnections(), 10_000); timer.unref();
  };
  process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
  server.once("close", () => { process.off("SIGTERM", shutdown); process.off("SIGINT", shutdown); });
  return server;
}
