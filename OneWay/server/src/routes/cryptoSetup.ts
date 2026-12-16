import express from "express";
import { financialAccountAuth } from "../middleware/financialAccountAuth";

/** No signing/custody provider has been integrated. Fiat readiness, an API key,
 * or an environment flag cannot grant crypto spending authority. */
export function cryptoSetupRouter({ authenticate = financialAccountAuth }: { authenticate?: express.RequestHandler } = {}) {
  const router = express.Router();
  router.use(authenticate);
  router.use((_req,res,next) => { res.set("Cache-Control","private, no-store"); next(); });
  router.get("/status",(_req,res) => res.json({
    setupAvailable:false, provider:null, signingAvailable:false, custodyAvailable:false, transactionsEnabled:false,
    networks:[],
    requirements:["Choose and approve a crypto wallet connection.","Verify recovery and account protection.","Complete the provider and release checks before enabling any transactions."],
    message:"Crypto connection is awaiting a supported provider. No wallet was connected or created; transactions remain off."
  }));
  router.all(["/connect","/create","/send","/withdraw"],(_req,res) => res.status(409).json({error:"crypto_provider_required",transactionsEnabled:false}));
  return router;
}
