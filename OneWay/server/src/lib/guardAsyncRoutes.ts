import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { logger } from "./logger";

/** Express 4 does not forward rejected route promises to error middleware.
 * Apply only to the legacy message router; no process-wide rejection handler.
 */
export function guardAsyncRoutes(router: Router): Router {
  const wrap = (handler: unknown): unknown => {
    if (Array.isArray(handler)) return handler.map(wrap);
    if (typeof handler !== "function" || handler.length === 4) return handler;
    return (req: Request, res: Response, next: NextFunction) => {
      const fail = (error: unknown) => {
        if (res.headersSent) { next(error); return; }
        const code = (error as { code?: string })?.code;
        const busy = ["P1008", "P2024", "P2028", "P2034"].includes(code ?? "");
        // Do not log message bodies, credentials, or Prisma query parameters.
        logger.error({ code: code ?? "unknown" }, "[messages] request failed");
        if (busy) res.setHeader("Retry-After", "2");
        res.status(busy ? 503 : 500).json({ error: busy ? "database_busy" : "message_request_failed" });
      };
      try { Promise.resolve((handler as RequestHandler)(req, res, next)).catch(fail); }
      catch (error) { fail(error); }
    };
  };
  for (const method of ["get", "post", "put", "patch", "delete"] as const) {
    const register = router[method].bind(router) as (...args: any[]) => Router;
    (router as any)[method] = (path: unknown, ...handlers: unknown[]) => register(path, ...handlers.map(wrap));
  }
  return router;
}
