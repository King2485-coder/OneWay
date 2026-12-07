import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import jwt from 'jsonwebtoken';
import express from 'express';

const directory=mkdtempSync(join(tmpdir(),'oneway-payment-auth-'));
const secret=randomBytes(48).toString('hex'),owner=randomUUID(),now=Math.floor(Date.now()/1000);
process.env.DATABASE_URL='file:'+join(directory,'auth.db');process.env.JWT_SECRET=secret;process.env.JWT_AUTH_REQUIRED='true';
let db:typeof import('../src/lib/db')['prisma'];
let verify:typeof import('../src/middleware/financialAccountAuth')['verifyFinancialCredential'];
let server:ReturnType<express.Express['listen']>,base:string;
const token=(claims:Record<string,unknown>={},algorithm:jwt.Algorithm='HS256')=>{
 const payload:Record<string,unknown>={sub:owner,exp:now+300,...claims};
 for(const key of Object.keys(payload))if(payload[key]===undefined)delete payload[key];
 return jwt.sign(payload,secret,{algorithm,noTimestamp:true});
};
before(async()=>{
 ({prisma:db}=await import('../src/lib/db'));
 await db.$executeRawUnsafe('CREATE TABLE "User" ("id" TEXT PRIMARY KEY,"accountStatus" TEXT NOT NULL,"passwordChangedAt" DATETIME,"loginDisabledAt" DATETIME,"publicProfileHiddenAt" DATETIME)');
 await db.$executeRawUnsafe('INSERT INTO "User" ("id","accountStatus") VALUES (?,?)',owner,'active');
 const middleware=await import('../src/middleware/financialAccountAuth');verify=middleware.verifyFinancialCredential;
 const app=express();app.use(middleware.financialAccountAuth);app.get('/',(req,res)=>res.json({userId:(req as any).userId}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));base='http://127.0.0.1:'+(server.address() as any).port;
});
after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await db.$disconnect();rmSync(directory,{recursive:true,force:true});});

test('payment credentials require an expiring HS256 session and exact safe claims',()=>{
 assert.deepEqual(verify('Bearer '+token()),{userId:owner,passwordVersion:null});
 assert.deepEqual(verify('Bearer '+token({pwd:123})),{userId:owner,passwordVersion:123});
 for(const algorithm of ['HS384','HS512','none'] as const)assert.equal(verify('Bearer '+token({},algorithm)),null);
 for(const claims of [{exp:undefined},{exp:now},{exp:now-1},{exp:now+0.5},{exp:Number.MAX_SAFE_INTEGER+1},
  {pwd:0.5},{pwd:-1},{pwd:Number.MAX_SAFE_INTEGER+1},{pwd:'123'},{sub:'dev-user'},{sub:owner+' '}, {nbf:now+1000}])
  assert.equal(verify('Bearer '+token(claims)),null);
 for(const header of [undefined,'','Bearer dev:'+owner,'Bearer '+token()+' ',['Bearer '+token()]])assert.equal(verify(header),null);
 assert.equal(verify('Bearer '+token(),'wrong-secret'),null);
});
test('actual financial middleware rechecks disabled accounts and exact password epochs',async()=>{
 const get=(signed=token())=>fetch(base,{headers:{authorization:'Bearer '+signed}});
 assert.equal((await get()).status,200);
 assert.equal((await get(token({exp:undefined}))).status,401);
 const epoch=Date.now()-1000;
 await db.$executeRawUnsafe('UPDATE "User" SET "passwordChangedAt"=? WHERE "id"=?',epoch,owner);
 assert.equal((await get()).status,401);
 assert.equal((await get(token({pwd:epoch}))).status,200);
 await db.$executeRawUnsafe('UPDATE "User" SET "passwordChangedAt"=NULL WHERE "id"=?',owner);
 assert.equal((await get(token({pwd:epoch}))).status,401);
 for(const column of ['loginDisabledAt','publicProfileHiddenAt']){
  await db.$executeRawUnsafe('UPDATE "User" SET "'+column+'"=? WHERE "id"=?',Date.now(),owner);
  assert.equal((await get()).status,401);
  await db.$executeRawUnsafe('UPDATE "User" SET "'+column+'"=NULL WHERE "id"=?',owner);
 }
 await db.$executeRawUnsafe('UPDATE "User" SET "accountStatus"=? WHERE "id"=?','suspended',owner);
 assert.equal((await get()).status,401);
 await db.$executeRawUnsafe('UPDATE "User" SET "accountStatus"=? WHERE "id"=?','active',owner);
 assert.equal((await get()).status,200);
});
