import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { cloudDriveRouter } from "../src/routes/cloudDrive";
import { workspaceRouter } from "../src/routes/workspace";

test("private productivity routes reject development identities before any data access even if legacy dev auth is allowed",async()=>{
 const before=process.env.JWT_AUTH_REQUIRED;process.env.JWT_AUTH_REQUIRED="false";
 const db:any={$executeRawUnsafe:async()=>assert.fail("Unauthenticated schema access"),$queryRawUnsafe:async()=>assert.fail("Unauthenticated private data access")};
 const app=express();app.use("/cloud",cloudDriveRouter({prisma:db,storage:null}));app.use("/work",workspaceRouter({prisma:db}));
 const server=app.listen(0,"127.0.0.1");await new Promise<void>(r=>server.once("listening",r));
 try {
  const base=`http://127.0.0.1:${(server.address() as any).port}`;
  const owner="11111111-1111-4111-8111-111111111111";
  for(const path of ["/cloud/items","/work/items","/work/spaces"])for(const headers of [{},{"x-dev-user-id":owner},{authorization:"Bearer dev:"+owner}]) {
   const response=await fetch(base+path,{headers});assert.equal(response.status,401);
  }
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));if(before===undefined)delete process.env.JWT_AUTH_REQUIRED;else process.env.JWT_AUTH_REQUIRED=before}
});
