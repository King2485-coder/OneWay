import express from "express";

/**
 * Friends-only Stories are fail-closed until the production relationship graph
 * is the single source of truth across iOS and the server. This middleware
 * prevents older or modified clients from publishing an audience the current
 * live product cannot resolve reliably.
 */
export function storyAudiencePolicyRouter(): express.Router {
  const router = express.Router();

  router.post("/", (req, res, next) => {
    if (req.body?.visibility !== "friends") {
      next();
      return;
    }

    res.status(409).json({
      error: "friends_audience_not_ready",
      message: "Friends-only Stories require the production relationship graph.",
    });
  });

  return router;
}
