import type { Request, Response, RequestHandler } from "express";

type MultipartWork = { pending: number; completed: () => void };
const workByRequest = new WeakMap<Request, MultipartWork>();

/** Wrap the actual async upload function, INSIDE any route error adapter, so
 * awaited storage work remains accounted for after a client disconnect. */
export function trackMultipartWork<T>(work: (req: Request, res: Response) => Promise<T>) {
  return async (req: Request, res: Response) => {
    const state = workByRequest.get(req);
    if (!state) throw new Error("Multipart admission required before upload work");
    state.pending += 1;
    try { return await work(req, res); }
    finally { state.pending -= 1; state.completed(); }
  };
}

/** Unapplied review candidate. Capacity two is a proposed per-process policy,
 * not a measured memory guarantee or a cluster-wide quota. No queue is kept. */
export function createMultipartAdmission({ maxConcurrent = 2, retryAfterSeconds = 1 } = {}) {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 ||
      !Number.isSafeInteger(retryAfterSeconds) || retryAfterSeconds < 1 || retryAfterSeconds > 3600) {
    throw new RangeError("Invalid multipart admission policy");
  }
  let active = 0;
  return (parse: RequestHandler): RequestHandler => {
    if (typeof parse !== "function") throw new TypeError("Multipart parser required");
    return (req, res, next) => {
      if (req.aborted || req.destroyed || res.destroyed || res.writableEnded) return;
      if (active >= maxConcurrent) {
        res.setHeader("Retry-After", String(retryAfterSeconds));
        res.setHeader("Cache-Control", "no-store");
        res.status(503).json({ error: "upload_capacity_busy", message: "Upload capacity is busy. Please try again shortly." });
        return;
      }
      active += 1;
      let parsingSettled = false, responseTerminal = false, released = false;
      const state: MultipartWork = { pending: 0, completed: () => releaseIfComplete() };
      const releaseIfComplete = () => {
        if (released || !parsingSettled || !responseTerminal || state.pending !== 0) return;
        released = true;
        active -= 1;
        workByRequest.delete(req);
        req.removeListener("aborted", terminal);
        req.removeListener("error", terminal);
        res.removeListener("finish", terminal);
        res.removeListener("close", terminal);
      };
      workByRequest.set(req, state);
      const terminal = () => { responseTerminal = true; releaseIfComplete(); };
      req.once("aborted", terminal);
      req.once("error", terminal);
      res.once("finish", terminal);
      res.once("close", terminal);
      const parsed = (error?: unknown) => {
        if (parsingSettled) return;
        parsingSettled = true;
        releaseIfComplete();
        // A disconnected/finished response cannot start a storage handler.
        if (!responseTerminal) next(error);
      };
      try { parse(req, res, parsed); }
      catch (error) {
        // Do not swallow a synchronous downstream error thrown by next().
        if (parsingSettled) throw error;
        parsed(error);
      }
      // An aborted request or closed response does not release while parsing
      // remains active. A parser that never calls back holds its permit until
      // worker recycle; this intentionally favors a bounded, closed failure.
    };
  };
}

/** Shared by every importing upload route in this worker. */
export const admitMultipart = createMultipartAdmission();
