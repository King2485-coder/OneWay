// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import {after,before,beforeEach,test} from 'node:test';
import {generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import express from 'express';
import jwt from 'jsonwebtoken';
import {PrismaClient} from '@prisma/client';
import {authMiddleware} from '../src/middleware/auth';
import {nativeAccountAuthentication} from '../src/middleware/nativeAccountAuth';
import {nativeE2EERouter} from '../src/routes/nativeE2EE';
import {nativeOwnerPairAdmission} from '../src/services/security/NativeOwnerPairAdmission';
import {NativeE2EERelay,nativeRequestSigningBytes} from '../src/services/security/NativeE2EERelay';
import {nativeDirectorySigningBytes} from '../src/services/security/NativeDeviceDirectory';
import {CborValue,encodeCanonicalCBOR} from '../src/services/security/DeterministicCBOR';

// Disposable accounts, keys, JWTs and database only. These are not production
// identities, review reports or real Olm message ciphertext.
const folder=mkdtempSync(join(tmpdir(),'oneway-owner-pair-router-'));
const database='file:'+join(folder,'test.db');
const db=new PrismaClient({datasources:{db:{url:database}}});
const secret=randomBytes(48).toString('hex');
const alice=randomUUID(),bob=randomUUID(),outsider=randomUUID();
const audience='urn:oneway:native:production:v1',commit='a'.repeat(40),start=Date.now(),expiry=start+60000;
let clock=start,configured=true,legacy=false,expireDuringAuth=false,base='';
let server:ReturnType<express.Express['listen']>;
const config={version:1,purpose:'owner-approved-onp-pair-test',audience,sourceCommit:commit,users:[alice,bob],startsAt:start-1,expiresAt:expiry};
const env={NODE_ENV:'production',DATABASE_URL:database,ONEWAY_NATIVE_E2EE_AUDIENCE:audience,RENDER_GIT_COMMIT:commit,
  ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG:JSON.stringify(config)};
const currentPair=()=>configured?nativeOwnerPairAdmission(env,clock):null;
const token=(owner:string)=>jwt.sign({},secret,{subject:owner,expiresIn:3600});
const bearer=(owner:string)=>'Bearer '+token(owner);
const raw=(key:ReturnType<typeof generateKeyPairSync>['publicKey'])=>key.export({type:'spki',format:'der'}).subarray(-32) as Buffer;
function directory(owner:string){
  const root=generateKeyPairSync('ed25519'),keys=generateKeyPairSync('ed25519'),id=randomUUID();
  const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,owner],[3,raw(root.publicKey)],[4,1],[5,Buffer.alloc(32)],
    [6,[new Map<number,CborValue>([[1,Buffer.from(id.replace(/-/g,''),'hex')],[2,raw(generateKeyPairSync('x25519').publicKey)],[3,raw(keys.publicKey)],[4,0]])]]]));
  const signature=sign(null,nativeDirectorySigningBytes(payload),root.privateKey);
  return {owner,id,keys,payload,signature};
}
const documents=new Map([alice,bob,outsider].map(owner=>[owner,directory(owner)]));
const request=(path:string,authorization?:string,headers:Record<string,string>={})=>fetch(base+path,{headers:{...headers,...(authorization?{Authorization:authorization}:{})}});
function proof(owner:string,path:string){
  const actor=documents.get(owner)!,value={deviceId:actor.id,nonce:randomBytes(16).toString('hex'),timestamp:clock};
  return {'x-oneway-device-id':actor.id,'x-oneway-request-nonce':value.nonce,'x-oneway-request-time':String(clock),
    'x-oneway-device-signature':sign(null,nativeRequestSigningBytes(audience,owner,value,'GET','/api/native-e2ee'+path,Buffer.alloc(0)),actor.keys.privateKey).toString('base64')};
}

before(async()=>{
  writeFileSync(join(folder,'test.db'),'');
  const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{
    env:{...process.env,DATABASE_URL:database,NODE_ENV:'test'},encoding:'utf8'});
  assert.equal(setup.status,0,setup.stderr);
  process.env.NODE_ENV='test';process.env.JWT_SECRET=secret;process.env.JWT_AUTH_REQUIRED='true';
  delete process.env.ONEWAY_DEV_AUTH_TOKEN;global.__prisma=db;
  for(const id of [alice,bob,outsider])await db.user.create({data:{id,displayName:'Fictional ONP pair fixture'}});
  // Pre-existing device directories are fixture setup, not new enrollment or
  // permission for the outsider in the HTTP profile being tested.
  const setupRelay=new NativeE2EERelay(db,audience,()=>clock);
  for(const [owner,document] of documents)await setupRelay.publishDirectory(owner,document.payload,document.signature);
  const authenticate=nativeAccountAuthentication(authMiddleware),app=express();app.use(express.json());
  app.use('/api/native-e2ee',nativeE2EERouter({db,audience,clock:()=>clock,enabled:()=>false,production:()=>false,
    ownerPairTest:currentPair,
    accountTest:()=>legacy?{version:1,purpose:'owner-two-account-development-test',sourceCommit:commit,users:[alice,outsider],startsAt:start-1,expiresAt:expiry}:null,
    authenticate:(req,res,next)=>authenticate(req,res,error=>{if(expireDuringAuth)clock=expiry;next(error);})}));
  server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/native-e2ee';
});
beforeEach(()=>{clock=start;configured=true;legacy=false;expireDuringAuth=false;});
after(async()=>{
  if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));
  await db.$disconnect();delete global.__prisma;rmSync(folder,{recursive:true,force:true});
});

test('both selected JWT owners receive scoped production-transport readiness; anonymous global status stays held',async()=>{
  for(const owner of [alice,bob]){
    const response=await request('/status',bearer(owner));assert.equal(response.status,200);
    const value=await response.json();assert.equal(value.enabled,true);assert.equal(value.stage,'production');
    assert.deepEqual(value.activation,{kind:'owner-approved-pair-test',expiresAt:expiry,independentReviewClaimed:false});
    assert.equal(value.suite,'OW-NATIVE-OLM-1');assert.equal(value.postQuantum,false);
    assert(!JSON.stringify(value).includes(alice));assert(!JSON.stringify(value).includes(bob));
    assert.match(response.headers.get('cache-control')||'',/no-store/);
  }
  const anonymous=await(await request('/status')).json();assert.equal(anonymous.enabled,false);
  assert.equal(anonymous.stage,'security_review_required');assert.equal(anonymous.activation,undefined);
});
test('outsider, query/header spoofing, expired/forged JWTs and general development identities cannot obtain scoped readiness',async()=>{
  const outside=await(await request('/status',bearer(outsider))).json();assert.equal(outside.enabled,false);assert.equal(outside.activation,undefined);
  const spoof=await(await request('/status?userId='+alice,undefined,{'x-dev-user-id':alice})).json();assert.equal(spoof.enabled,false);
  const expired=jwt.sign({},secret,{subject:alice,expiresIn:-1});
  const forged=jwt.sign({},'not-the-test-secret',{subject:alice,expiresIn:3600});
  for(const invalid of ['Bearer dev:'+alice,'Bearer '+expired,'Bearer '+forged])assert.equal((await request('/status',invalid)).status,401);
});
test('a missing pair does not change ordinary global admission and a selected pair never unions with an older test pair',async()=>{
  configured=false;assert.equal((await(await request('/status',bearer(alice))).json()).enabled,false);
  assert.equal((await request('/directory',bearer(alice))).status,503);
  configured=true;legacy=true;
  for(const owner of [alice,bob])assert.equal((await request('/directory',bearer(owner))).status,200);
  for(const owner of [alice,outsider])assert.equal((await request('/account-test/status',bearer(owner))).status,503);
  const denied=await request('/directory',bearer(outsider));assert.equal(denied.status,503);
  assert.equal((await(await request('/status',bearer(outsider))).json()).enabled,false);
  assert.equal(await db.nativeE2EEDirectory.count(),3);
});
test('JWT access never replaces signed device proof or allows a third peer directory',async()=>{
  const path='/directory/'+outsider;
  assert.equal((await request(path,bearer(alice))).status,400);
  const invalid=proof(alice,path);invalid['x-oneway-device-signature']=Buffer.alloc(64).toString('base64');
  assert.equal((await request(path,bearer(alice),invalid)).status,401);
  const denied=await request(path,bearer(alice),proof(alice,path));assert.equal(denied.status,503);
  assert.deepEqual(await denied.json(),{error:'native_account_test_not_admitted'});
});
test('the selected pair still requires reciprocal accepted contacts and honors a later block or removal',async()=>{
  const path='/directory/'+bob;
  const get=()=>request(path,bearer(alice),proof(alice,path));
  assert.equal((await get()).status,404);
  await db.oneWayContact.create({data:{userId:alice,contactUserId:bob,status:'connected'}});
  await db.oneWayContact.create({data:{userId:bob,contactUserId:alice,status:'connected'}});
  try{
    assert.equal((await get()).status,200);
    await db.oneWayContact.updateMany({where:{userId:bob,contactUserId:alice},data:{status:'blocked'}});
    assert.equal((await get()).status,404);
    await db.oneWayContact.updateMany({where:{userId:bob,contactUserId:alice},data:{status:'removed'}});
    assert.equal((await get()).status,404);
  }finally{await db.oneWayContact.deleteMany({where:{OR:[{userId:alice,contactUserId:bob},{userId:bob,contactUserId:alice}]}});}
});
test('a disabled login is denied at the status authenticator even when its UUID is selected',async()=>{
  await db.user.update({where:{id:bob},data:{loginDisabledAt:new Date()}});
  try{assert.equal((await request('/status',bearer(bob))).status,403);}
  finally{await db.user.update({where:{id:bob},data:{loginDisabledAt:null}});}
});
test('expiry is rechecked after awaited authentication and on subsequent directory requests without erasing keys',async()=>{
  expireDuringAuth=true;
  const afterAuth=await(await request('/status',bearer(alice))).json();assert.equal(afterAuth.enabled,false);assert.equal(afterAuth.activation,undefined);
  expireDuringAuth=false;assert.equal((await request('/directory',bearer(alice))).status,503);
  assert.equal(await db.nativeE2EEDirectory.count(),3);assert.equal(await db.nativeE2EEDevice.count(),3);
});
