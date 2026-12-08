import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import {PrismaClient} from '@prisma/client';
import type {Server} from 'node:http';
import {nativeAccountAuthentication} from '../src/middleware/nativeAccountAuth';
import {authMiddleware} from '../src/middleware/auth';
import {nativeE2EERouter} from '../src/routes/nativeE2EE';
import {encodeCanonicalCBOR,CborValue} from '../src/services/security/DeterministicCBOR';
import {nativeDirectorySigningBytes} from '../src/services/security/NativeDeviceDirectory';

// Only this freshly created database is ever handed to real JWT authentication.
const folder=mkdtempSync(join(tmpdir(),'oneway-account-auth-'));
const database='file:'+join(folder,'test.db');
const db=new PrismaClient({datasources:{db:{url:database}}});
const secret=randomBytes(48).toString('hex'),alice=randomUUID(),bob=randomUUID();
let server:Server,base='',enabled=true;
const token=(owner:string,extra:object={})=>jwt.sign(extra,secret,{subject:owner,expiresIn:3600});
function directory(owner:string){
  const root=generateKeyPairSync('ed25519'),device=generateKeyPairSync('ed25519');
  const raw=(key:typeof root.publicKey)=>key.export({type:'spki',format:'der'}).subarray(-32);
  const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,owner],[3,raw(root.publicKey)],[4,1],[5,Buffer.alloc(32)],
    [6,[new Map<number,CborValue>([[1,Buffer.from(randomUUID().replace(/-/g,''),'hex')],[2,randomBytes(32)],[3,raw(device.publicKey)],[4,0]])]]]));
  return{payload:payload.toString('base64'),signature:sign(null,nativeDirectorySigningBytes(payload),root.privateKey).toString('base64')};
}
const request=(method:string,path:string,authorization?:string,body?:unknown,headers:Record<string,string>={})=>fetch(base+path,{
  method,headers:{'Content-Type':'application/json',...(authorization?{Authorization:authorization}:{}),...headers},
  body:body===undefined?undefined:JSON.stringify(body)});
before(async()=>{
  writeFileSync(join(folder,'test.db'),'');
  const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{
    env:{...process.env,DATABASE_URL:database,NODE_ENV:'test'},encoding:'utf8'});
  assert.equal(setup.status,0,setup.stderr);
  process.env.NODE_ENV='test';process.env.JWT_SECRET=secret;process.env.JWT_AUTH_REQUIRED='false';
  delete process.env.ONEWAY_DEV_AUTH_TOKEN;
  global.__prisma=db;
  for(const id of [alice,bob])await db.user.create({data:{id,displayName:'Synthetic account enrollment'}});
  const app=express();app.use(express.json());
  app.use('/api/native-e2ee',nativeE2EERouter({db,authenticate:nativeAccountAuthentication(authMiddleware),audience:'urn:oneway:test:account-auth',enabled:()=>enabled}));
  server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/native-e2ee';
});
after(async()=>{
  if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));
  await db.$disconnect();delete global.__prisma;rmSync(folder,{recursive:true,force:true});
});
test('native enrollment refuses general development identities and missing credentials',async()=>{
  for(const headers of [{},{Authorization:'Bearer dev:'+alice},{'x-dev-user-id':alice}]){
    const response=await request('GET','/directory',undefined,undefined,headers);
    assert.equal(response.status,401);
  }
  assert.equal(await db.nativeE2EEDirectory.count(),0);
});
test('real JWT account owns its directory; token cannot enroll another account',async()=>{
  const auth='Bearer '+token(alice),document=directory(alice);
  const absent=await request('GET','/directory',auth);assert.equal(absent.status,404);
  assert.deepEqual(await absent.json(),{error:'directory_not_found'});
  assert.equal((await request('PUT','/directory',auth,directory(bob))).status,403);
  assert.equal((await request('PUT','/directory',auth,document)).status,200);
  assert.deepEqual(await (await request('GET','/directory',auth)).json(),document);
  assert.equal((await request('PUT','/directory',auth,document)).status,200);
  assert.equal(await db.nativeE2EEDirectory.count(),1);
});
test('a reinstalled client cannot reset an enrolled root with a fresh valid JWT',async()=>{
  const before=await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:alice}});
  assert.equal((await request('PUT','/directory','Bearer '+token(alice),directory(alice))).status,400);
  const after=await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:alice}});
  assert.deepEqual(after.digest,before.digest);assert.equal(after.revision,1);
});
test('expired, forged, deleted and password-revoked JWTs cannot access native state',async()=>{
  const expired=jwt.sign({},secret,{subject:alice,expiresIn:-1});
  const forged=jwt.sign({},'wrong-test-only-secret',{subject:alice,expiresIn:3600});
  for(const invalid of [expired,forged,token(randomUUID())])assert.equal((await request('GET','/directory','Bearer '+invalid)).status,401);
  const previous=token(bob);await db.user.update({where:{id:bob},data:{passwordChangedAt:new Date()}});
  assert.equal((await request('GET','/directory','Bearer '+previous)).status,401);
  await db.user.update({where:{id:bob},data:{passwordChangedAt:null,accountStatus:'deleted'}});
  assert.equal((await request('GET','/directory','Bearer '+token(bob))).status,401);
});
test('the login-disabled marker denies retained JWT enrollment and existing directory access',async()=>{
  const disabledOwner=randomUUID(),enrolledOwner=randomUUID(),document=directory(disabledOwner);
  await db.user.create({data:{id:disabledOwner,displayName:'Synthetic disabled login',loginDisabledAt:new Date()}});
  await db.user.create({data:{id:enrolledOwner,displayName:'Synthetic retained JWT'}});
  assert.equal((await request('PUT','/directory','Bearer '+token(enrolledOwner),directory(enrolledOwner))).status,200);
  const prior=await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:enrolledOwner}});
  await db.user.update({where:{id:enrolledOwner},data:{loginDisabledAt:new Date()}});
  try{
    const read=await request('GET','/directory','Bearer '+token(enrolledOwner));
    const enrollment=await request('PUT','/directory','Bearer '+token(disabledOwner),document);
    assert.deepEqual([read.status,enrollment.status],[403,403]);
    assert.equal(await db.nativeE2EEDirectory.count({where:{userId:disabledOwner}}),0);
    assert.deepEqual((await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:enrolledOwner}})).digest,prior.digest);
  }finally{
    await db.user.deleteMany({where:{id:{in:[disabledOwner,enrolledOwner]}}});
  }
});
test('valid JWT cannot override the closed native activation gate',async()=>{
  enabled=false;
  assert.equal((await request('GET','/directory','Bearer '+token(alice))).status,503);
  const response=await request('GET','/status');const status=await response.json();
  assert.equal(status.enabled,false);assert.equal(status.stage,'security_review_required');
  assert.equal(await db.nativeE2EEEnvelope.count(),0);
});
