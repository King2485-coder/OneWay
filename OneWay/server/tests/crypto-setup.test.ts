import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { cryptoSetupRouter } from "../src/routes/cryptoSetup";

test("crypto readiness requires authentication and never inherits fiat signing or spending flags",async()=>{
  const before = { ...process.env };
  process.env.ONEWAY_BANK_ENABLED="true"; process.env.STRIPE_SHOP_CHECKOUT_ENABLED="true";
  const app=express(); app.use("/crypto",cryptoSetupRouter({authenticate:(req,res,next)=>req.get("x-fixture-owner") ? next() : void res.status(401).end()}));
  const server=app.listen(0,"127.0.0.1"); await new Promise<void>(resolve=>server.on("listening",resolve));
  const base=`http://127.0.0.1:${(server.address() as any).port}/crypto`;
  try {
    assert.equal((await fetch(base+"/status")).status,401);
    const response=await fetch(base+"/status",{headers:{"x-fixture-owner":"fictional-owner"}}); const value=await response.json() as any;
    assert.equal(response.headers.get("cache-control"),"private, no-store");
    assert.equal(value.setupAvailable,false); assert.equal(value.provider,null); assert.equal(value.transactionsEnabled,false); assert.equal(value.signingAvailable,false);
    assert.ok(value.requirements.length>0);
    for(const path of ["connect","create","send","withdraw"]) {
      const denied=await fetch(base+"/"+path,{method:"POST",headers:{"x-fixture-owner":"fictional-owner"}});
      assert.equal(denied.status,409); assert.equal((await denied.json() as any).transactionsEnabled,false);
    }
  } finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); process.env=before; }
});
