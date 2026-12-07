import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import type {Server} from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import {PrismaClient} from '@prisma/client';

// Real login and both real guards share only this fresh, disposable database.
// The Wallet handler is deliberately local: no payment provider is initialized.
const folder=mkdtempSync(join(tmpdir(),'oneway-wallet-login-'));
const database='file:'+join(folder,'test.db');
const db=new PrismaClient({datasources:{db:{url:database}}});
const secret=randomBytes(48).toString('hex');
const password=randomBytes(32).toString('hex');
const epoch=new Date('2026-11-01T12:00:00.123Z');
const savedEnvironment={...process.env};
const originalFetch=global.fetch;
let server:Server|undefined,base='',passwordHash='';

function signed(userId:string,pwd:number|null,options:jwt.SignOptions={expiresIn:3600}) {
  return jwt.sign({pwd},secret,{subject:userId,algorithm:'HS256',...options});
}
async function account(passwordChangedAt:Date|null=null) {
  return db.user.create({data:{id:randomUUID(),email:randomUUID()+'@example.invalid',displayName:'Synthetic Wallet regression',passwordHash,passwordChangedAt}});
}
function request(method:string,path:string,token?:string,body?:unknown) {
  return fetch(base+path,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
}
async function login(user:{email:string|null}) {
  const response=await request('POST','/auth/login',undefined,{email:user.email,password});
  assert.equal(response.status,200,'actual login must accept the synthetic account');
  const payload=await response.json() as {token?:unknown};
  assert.equal(typeof payload.token,'string','login must issue a session');
  return payload.token as string;
}
async function me(token:string,userId:string) {
  const response=await request('GET','/auth/me',token);
  assert.equal(response.status,200,'the issued session must reach actual /me');
  assert.equal((await response.json() as {userId:string}).userId,userId);
}
async function walletAllowed(token:string,userId:string) {
  const response=await request('GET','/wallet',token);
  assert.equal(response.status,200,'the actual login session must pass financialAccountAuth');
  assert.deepEqual(await response.json(),{ok:true,userId});
}
async function walletDenied(token?:string) {
  const response=await request('GET','/wallet',token);
  assert.equal(response.status,401,'invalid/revoked sessions must not reach Wallet');
}

before(async()=>{
  writeFileSync(join(folder,'test.db'),'');
  const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{
    env:{...process.env,DATABASE_URL:database,NODE_ENV:'test'},encoding:'utf8'});
  assert.equal(setup.status,0,setup.stderr);
  process.env.NODE_ENV='test';process.env.DATABASE_URL=database;
  process.env.JWT_SECRET=secret;process.env.JWT_AUTH_REQUIRED='true';
  process.env.JWT_TTL_SECONDS='3600';process.env.EMAIL_PROVIDER='stub';process.env.LOG_LEVEL='silent';
  delete process.env.ONEWAY_DEV_AUTH_TOKEN;
  global.__prisma=db;
  passwordHash=await bcrypt.hash(password,4);
  global.fetch=((input:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>{
    const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
    assert.equal(url.origin,base,'this regression may only call its own localhost server');
    return originalFetch(input,init);
  }) as typeof fetch;
  // Import only after pinning the shared DB and credentials to synthetic state.
  const [{authRouter},{financialAccountAuth}]=await Promise.all([
    import('../src/routes/auth'),import('../src/middleware/financialAccountAuth'),
  ]);
  const app=express();app.use(express.json());app.use('/auth',authRouter());
  app.get('/wallet',financialAccountAuth,(req,res)=>res.json({ok:true,userId:(req as typeof req & {userId:string}).userId}));
  server=app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server!.once('listening',resolve));
  base='http://127.0.0.1:'+(server.address() as {port:number}).port;
});
after(async()=>{
  if(server)await new Promise<void>(resolve=>server!.close(()=>resolve()));
  await db.$disconnect();delete global.__prisma;global.fetch=originalFetch;
  for(const key of Object.keys(process.env))if(!(key in savedEnvironment))delete process.env[key];
  Object.assign(process.env,savedEnvironment);rmSync(folder,{recursive:true,force:true});
});

test('actual login → /me → Wallet succeeds when passwordChangedAt is null',async()=>{
  const user=await account(),token=await login(user);
  await me(token,user.id);await walletAllowed(token,user.id);
  assert.equal((jwt.verify(token,secret) as jwt.JwtPayload).pwd,null,'issuer must preserve the null password epoch');
});

test('actual login → /me → Wallet succeeds for a positive password epoch',async()=>{
  const user=await account(epoch),token=await login(user);
  await me(token,user.id);await walletAllowed(token,user.id);
  assert.equal((jwt.verify(token,secret) as jwt.JwtPayload).pwd,epoch.getTime());
});

test('legacy zero epoch remains rejected by Wallet for a null-epoch account',async()=>{
  const user=await account(),legacy=signed(user.id,0);
  await me(legacy,user.id);await walletDenied(legacy);
});

test('changing a positive password epoch revokes the actual previous login session',async()=>{
  const user=await account(epoch),old=await login(user);
  await walletAllowed(old,user.id);
  await db.user.update({where:{id:user.id},data:{passwordChangedAt:new Date(epoch.getTime()+1000)}});
  assert.equal((await request('GET','/auth/me',old)).status,401);
  for(const invalid of [old,signed(user.id,null),signed(user.id,0)])await walletDenied(invalid);
  await walletAllowed(await login(user),user.id);
});
