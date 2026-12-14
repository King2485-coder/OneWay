import express from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import type { AuthenticatedRequest } from "../middleware/auth";
import { quantumAIStreamReply } from "../services/quantumAIStream";
import { acquireAIWorkspace } from "../services/quantumAIWorkspace";
import { writeAIChunk } from "../services/quantumAITransport";
import { resolveImageRequest } from "../services/quantumAIImageIntent";
import { QuantumAIError, quantumAIConfiguration, quantumAIReply } from "../services/quantumAI";

import { importAIFile, exportAIDocument, exportAIWebsite, startAITool, getAIToolJob, readAIArtifact, listAIArtifacts } from "../services/quantumAITools";

const chatSchema = z.object({
  consentRevision: z.string().length(64),
  imageSourceId: z.string().uuid().optional(),
  personalization: z.object({
    name: z.string().trim().min(1).max(40),
    style: z.enum(["balanced", "friendly", "concise"]),
    voiceConversation: z.boolean()
  }).strict().optional(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) }).strict()).min(1).max(19)
}).strict().refine(x => x.messages.reduce((n, m) => n + m.content.length, 0) <= 24000 &&
  x.messages.every((m, i) => m.role === (i % 2 === 0 ? "user" : "assistant")) &&
  x.messages.at(-1)?.role === "user");

export function quantumAIRouter(authenticate?: express.RequestHandler, startTool: typeof startAITool = startAITool) {
  const router = express.Router();
  const inFlight = new Set<string>();
  // The private service supplies gateway authentication and needs no application
  // database client. Public callers retain the existing account middleware.
  router.use(authenticate ?? require("../middleware/auth").authMiddleware);
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.get("/config", (_req, res) => { res.json(quantumAIConfiguration()); });
  router.use(async (req, res, next) => {
    try {
      const lease = await acquireAIWorkspace((req as unknown as AuthenticatedRequest).userId);
      if (req.aborted || res.destroyed) { lease.release(); return; }
      const abort = () => { res.destroy(); };
      const release = () => { lease.signal.removeEventListener("abort", abort); lease.release(); };
      lease.signal.addEventListener("abort", abort, { once: true });
      res.once("finish", release); res.once("close", release);
      if (lease.signal.aborted) { abort(); release(); return; }
      next();
    } catch (error) {
      const e = error instanceof QuantumAIError ? error : new QuantumAIError(503, "ai_unavailable");
      if (!res.destroyed) res.status(e.status).json({ error: e.code });
    }
  });
  // Both transports share quotas and in-flight ownership; switching transport cannot bypass either.
  const chatLimit = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: "draft-7", legacyHeaders: false,
    keyGenerator: req => (req as unknown as AuthenticatedRequest).userId,
    message: { error: "ai_rate_limited" } });
  router.post(["/chat", "/chat/stream"], chatLimit, async (req, res) => {
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid_ai_request" });
    const userId = (req as unknown as AuthenticatedRequest).userId;
    const streaming = req.path === "/chat/stream";
    const config = quantumAIConfiguration();
    if (!config.available) return res.status(503).json({ error: "ai_unavailable" });
    if (config.revision !== parsed.data.consentRevision) return res.status(409).json({ error: "ai_consent_required" });
    if (inFlight.has(userId) || inFlight.size >= 2) return res.status(429).json({ error: "ai_busy" });
    inFlight.add(userId);
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); res.destroy(); }, 100_000);
    const close = () => { if (!res.writableEnded) controller.abort(); };
    req.once("aborted", close); res.once("close", close);
    const send = (value: unknown) => writeAIChunk(res, JSON.stringify(value) + "\n", controller.signal);
    try {
      if (streaming) {
        res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" });
        res.flushHeaders();
      }
      const request = resolveImageRequest(parsed.data.messages, Boolean(parsed.data.imageSourceId));
      const intent = request.intent;
      let response;
      if (intent.action !== "chat") {
        if (!config.capabilities?.images) throw new QuantumAIError(503, "image_tools_unavailable");
        if (intent.needsDescription) response = { text: "Yes—describe the image you want, and I’ll create it here.", suggestedTool: "image" };
        else {
          const toolJob = await startTool(userId, { kind: "image", prompt: request.prompt, consentRevision: parsed.data.consentRevision,
            ...(intent.action === "edit" ? { sourceId: parsed.data.imageSourceId } : {}) });
          response = { text: intent.action === "edit" ? "Editing a new copy of your image…" : /\b(?:animated|animation|gif|moving|video)\b/i.test(request.prompt) ? "Creating a still image of your scene. Moving animation isn’t available in this image tool yet." : "Creating your image…", toolJob, tool: "image" };
        }
      } else if (streaming) {
        response = await quantumAIStreamReply(parsed.data.messages, parsed.data.consentRevision,
          text => send({ type: "delta", text }), controller.signal, fetch, parsed.data.personalization);
      } else {
        const request: typeof fetch = (url, options) => fetch(url, { ...options, signal: AbortSignal.any([controller.signal, ...(options?.signal ? [options.signal] : [])]) });
        response = await quantumAIReply(parsed.data.messages, parsed.data.consentRevision, request, "chat", parsed.data.personalization);
      }
      if (streaming) { await send({ type: "done", response }); res.end(); }
      else return res.json(response);
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      const e = error instanceof QuantumAIError ? error : new QuantumAIError(503, "ai_unavailable");
      if (streaming && res.headersSent) {
        try { await send({ type: "error", error: e.code }); res.end(); } catch { res.destroy(); }
      } else return res.status(e.status).json({ error: e.code });
    } finally {
      clearTimeout(timer); controller.abort(); req.off("aborted", close); res.off("close", close); inFlight.delete(userId);
    }
  });
  const workspaceLimit=rateLimit({windowMs:60_000,limit:20,standardHeaders:"draft-7",legacyHeaders:false,keyGenerator:req=>(req as unknown as AuthenticatedRequest).userId,message:{error:"ai_rate_limited"}});
  const revision=z.string().length(64);
  const upload=z.object({filename:z.string().min(1).max(150),data:z.string().min(1).max(7_000_000),consentRevision:revision}).strict();
  const task=z.object({kind:z.enum(["document","image","website"]),prompt:z.string().trim().min(1).max(4000),sourceId:z.string().uuid().optional(),format:z.enum(["docx","pdf","txt"]).optional(),consentRevision:revision}).strict();
  const output=z.object({kind:z.enum(["document","website"]),title:z.string().trim().min(1).max(100),text:z.string().min(1).max(20000),format:z.enum(["docx","pdf","txt"]).default("docx"),consentRevision:revision}).strict();
  function fail(res:express.Response,error:unknown) {const e=error instanceof QuantumAIError?error:new QuantumAIError(503,"tool_unavailable");return res.status(e.status).json({error:e.code});}
  router.post("/files",workspaceLimit,async(req,res)=>{
    const p=upload.safeParse(req.body);if(!p.success)return res.status(400).json({error:"invalid_file"});
    try{return res.status(201).json(await importAIFile((req as unknown as AuthenticatedRequest).userId,p.data));}catch(error){return fail(res,error);}
  });
  router.post("/tools",workspaceLimit,async(req,res)=>{
    const p=task.safeParse(req.body);if(!p.success)return res.status(400).json({error:"invalid_tool_request"});
    try{return res.status(202).json(await startAITool((req as unknown as AuthenticatedRequest).userId,p.data));}catch(error){return fail(res,error);}
  });
  router.get("/jobs/:id",async(req,res)=>{try{return res.json(await getAIToolJob((req as unknown as AuthenticatedRequest).userId,String(req.params.id)));}catch(error){return fail(res,error);}});
  router.post("/exports",workspaceLimit,async(req,res)=>{
    const p=output.safeParse(req.body);if(!p.success)return res.status(400).json({error:"invalid_export"});
    try{return res.status(201).json(await (p.data.kind==="website"?exportAIWebsite((req as unknown as AuthenticatedRequest).userId,p.data):exportAIDocument((req as unknown as AuthenticatedRequest).userId,p.data)));}catch(error){return fail(res,error);}
  });
  router.get("/artifacts",async(req,res)=>{try{return res.json(await listAIArtifacts((req as unknown as AuthenticatedRequest).userId));}catch(error){return fail(res,error);}});
  router.get("/artifacts/:id/content",async(req,res)=>{
    try {const result=await readAIArtifact((req as unknown as AuthenticatedRequest).userId,String(req.params.id));
      // Artifact metadata describes exact bytes. HTML rewriting by an intermediary
      // (including email obfuscation) breaks native draft import and saved files.
      res.setHeader("Cache-Control","private, no-store, no-transform");
      res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("Content-Security-Policy","sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      return res.download(result.file,result.artifact.filename,error=>{if(error&&!res.headersSent)res.status(404).end();});
    }catch(error){return fail(res,error);}
  });
  return router;
}
