import type { Request, RequestHandler, Response } from "express";

/** Express 4 does not forward async rejections. Keep this adapter outside the
 * admission tracker so parsing, real handler work and spool cleanup are all
 * awaited before forwarding an error to the route's existing error handler. */
export function forwardMultipartErrors<T>(work: (req: Request, res: Response) => Promise<T>): RequestHandler {
  return (req, res, next) => { void work(req, res).catch(next); };
}
